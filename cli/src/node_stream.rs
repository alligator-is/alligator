//! How `node call` runs a method by its kind: call, notify, and the streams (sink, source,
//! duplex) with `--in` and `--out`.

use alligator::api::source;
use alligator::cbor::Value;
use alligator::rpc::{RpcConn, remote_manifest, stream_recv, stream_result};

use crate::Io;
use crate::args::{Args, one};
use crate::i18n::{Fail, R, fail, msg};
use crate::node::{call_failed, invoke, parse_value, show};
use crate::p;

/// Runs a call of `node call` until it ends or Ctrl+C comes (PLANUNG BA6). Ctrl+C drops the
/// call, which sends CANCEL (ERROR 499, SPEC 6.1); closing the connection afterwards sends it
/// out. A second Ctrl+C ends the command at once.
pub(crate) async fn until_ctrl_c<T>(m: &str, call: impl Future<Output = R<T>>) -> R<T> {
    interruptible(m, call, async { tokio::signal::ctrl_c().await.is_ok() }).await
}

/// `until_ctrl_c` with the interruption as a parameter: it counts once it yields `true`.
async fn interruptible<T>(
    m: &str,
    call: impl Future<Output = R<T>>,
    interrupt: impl Future<Output = bool>,
) -> R<T> {
    tokio::select! {
        r = call => r,
        true = interrupt => {
            tokio::spawn(async {
                if tokio::signal::ctrl_c().await.is_ok() {
                    std::process::exit(130);
                }
            });
            Err(fail("callCancelled", p!("method" => m)))
        }
    }
}

// ---------- streams in `node call` (kinds 1–4, SPEC 7.1) ----------

/// Input of a sink or duplex: a file in pieces of bytes, or lines of standard input
/// (each line one item: JSON, `hex:…` for bytes, otherwise text).
#[derive(Clone)]
enum Input {
    File(std::path::PathBuf, String),
    Stdin,
}

/// How a method is reached: over one connection or distributed (SPEC 12.5).
pub(crate) enum Via<'a> {
    Conn(&'a RpcConn),
    Balance(
        &'a alligator::distribute::Balancer,
        &'a alligator::distribute::BalanceOptions,
    ),
}

/// Pieces of a file as items (like the app, PLANUNG 5.7).
const CHUNK: usize = 32 * 1024;

pub(crate) fn stream_input(a: &Args) -> R<Option<String>> {
    one(a, "in")
}

/// The kind of `m` from the first manifest that has it; a call if none has it (the call then
/// reports 404 or 503).
pub(crate) async fn kind_of(conns: &[RpcConn], m: &str) -> u8 {
    use alligator::manifest::{KIND_CALL, find_method};
    for c in conns {
        if let Ok(ms) = remote_manifest(c).await
            && let Some(x) = find_method(&ms, m)
        {
            return x.kind;
        }
    }
    KIND_CALL
}

fn file_failed(name: &str, e: std::io::Error) -> Fail {
    fail("fileFailed", p!("file" => name, "text" => e.to_string()))
}

/// Calls `m` by its kind: a call prints the result; notify prints nothing; a source prints
/// its items one per line (bytes into `--out`); a sink sends `--in` or standard input and
/// prints the result; a duplex does both at once. After a stream its result, unless null.
pub(crate) async fn run_method(
    io: &mut Io,
    via: Via<'_>,
    m: &str,
    kind: u8,
    args: Vec<Value>,
    input: Option<String>,
    out: Option<String>,
) -> R<()> {
    use alligator::manifest::{KIND_CALL, KIND_DUPLEX, KIND_INPUT, KIND_NOTIFY, KIND_OUTPUT};
    let reads = kind == KIND_INPUT || kind == KIND_DUPLEX;
    let writes = kind == KIND_OUTPUT || kind == KIND_DUPLEX;
    if input.is_some() && !reads {
        return Err(fail("inOnlyInput", p!()));
    }
    if out.is_some() && !writes {
        return Err(fail("outOnlyOutput", p!()));
    }
    let input = match &input {
        Some(f) if f != "-" => Some(Input::File(io.path(f), f.clone())),
        _ if reads => Some(Input::Stdin),
        _ => None,
    };
    // the files before the call: a missing input file is no call at all
    let file = match &input {
        Some(Input::File(p, name)) => {
            Some(std::fs::File::open(p).map_err(|e| file_failed(name, e))?)
        }
        _ => None,
    };
    let mut out = match &out {
        Some(name) => Some((
            name.clone(),
            std::fs::File::create(io.path(name)).map_err(|e| file_failed(name, e))?,
        )),
        None => None,
    };
    match kind {
        KIND_CALL => {
            let shown = match via {
                Via::Conn(c) => {
                    let v = invoke(c, m, args).await?;
                    readable(c, m, v).await
                }
                Via::Balance(b, o) => show(
                    &alligator::distribute::balanced_call(b, m, args, o)
                        .await
                        .map_err(|e| call_failed(m, e))?,
                ),
            };
            io.out(&shown);
            return Ok(());
        }
        KIND_NOTIFY => {
            // no answer: closing gracefully at the end sends it out (SPEC 6.6)
            return match via {
                Via::Conn(c) => alligator::api::notify(c, m, args).await,
                Via::Balance(b, o) => alligator::distribute::balanced_notify(b, m, args, o).await,
            }
            .map_err(|e| call_failed(m, e));
        }
        _ => {}
    }
    // a sink over the balancer takes its input as items up front (it may start again elsewhere)
    if let (KIND_INPUT, Via::Balance(b, o)) = (kind, &via) {
        let items = input_items(input.expect("sink input"), file).await?;
        let v = alligator::distribute::balanced_sink(b, m, args, items, o)
            .await
            .map_err(|e| call_failed(m, e))?;
        io.out(&show(&v));
        return Ok(());
    }
    let opened = match (kind, &via) {
        (KIND_INPUT, Via::Conn(c)) => alligator::api::sink_open(c, m, args).await,
        (KIND_OUTPUT, Via::Conn(c)) => source(c, m, args).await,
        (KIND_DUPLEX, Via::Conn(c)) => alligator::api::duplex(c, m, args).await,
        (KIND_OUTPUT, Via::Balance(b, o)) => {
            alligator::distribute::balanced_source(b, m, args, o).await
        }
        (_, Via::Balance(b, o)) => alligator::distribute::balanced_duplex(b, m, args, o).await,
        _ => unreachable!("kinds 0 and 4 above"),
    }
    .map_err(|e| call_failed(m, e))?;
    let (sent, read) = match kind {
        KIND_INPUT => (
            send_input(&opened, m, input.expect("input"), file).await,
            Ok(()),
        ),
        KIND_OUTPUT => (Ok(()), read_items(&opened, m, io, &mut out).await),
        _ => tokio::join!(
            send_input(&opened, m, input.expect("input"), file),
            read_items(&opened, m, io, &mut out)
        ),
    };
    // reading failed on this side (file, not bytes): reported; dropping the stream cancels
    // the call if it still runs (499)
    read?;
    // sending failed while the call still runs: the same; if it has ended, it may still have
    // a result (the callee ended early, SPEC 6.2)
    if sent.is_err() && !alligator::rpc::stream_ended(&opened) {
        return sent.map(|_| ());
    }
    let v = match (sent, stream_result(&opened).await) {
        (_, Ok(v)) => v,
        (Err(e), Err(_)) => return Err(e),
        (Ok(()), Err(e)) => return Err(call_failed(m, e)),
    };
    if let Some((name, f)) = &mut out {
        use std::io::Write;
        f.flush().map_err(|e| file_failed(name, e))?;
        let n = f.metadata().map(|x| x.len()).unwrap_or(0);
        io.err(&msg(
            io.lang,
            "streamWritten",
            &p!("n" => n, "file" => name.clone()),
        ));
    }
    if kind == KIND_INPUT || v != Value::Null {
        io.out(&show(&v));
    }
    Ok(())
}

/// A result as a line; bytes that `$describe` calls a multiaddr as its text, e.g. from
/// `node.nat.observed` (PLANUNG BA4).
async fn readable(c: &RpcConn, m: &str, v: Value) -> String {
    use alligator::admin_client::map_get;
    if let Value::Bytes(b) = &v
        && let Ok(d) = alligator::rpc::describe(c).await
        && let Some(Value::Text(t)) = map_get(&d, m)
            .and_then(|x| map_get(x, "result"))
            .and_then(|r| map_get(r, "desc"))
        && t.starts_with("multiaddr")
        && let Ok(s) = alligator::multiaddr::multiaddr_text(b)
    {
        return s;
    }
    show(&v)
}

/// Sends the input as items, then closes the input; stops when the call has ended.
async fn send_input(
    s: &alligator::rpc::Stream,
    m: &str,
    input: Input,
    file: Option<std::fs::File>,
) -> R<()> {
    use alligator::rpc::{stream_close_send, stream_ended, stream_send};
    match (input, file) {
        (Input::File(_, name), Some(mut f)) => {
            use std::io::Read;
            let mut buf = vec![0u8; CHUNK];
            loop {
                let n = f.read(&mut buf).map_err(|e| file_failed(&name, e))?;
                if n == 0 || stream_ended(s) {
                    break;
                }
                stream_send(s, Value::Bytes(buf[..n].to_vec()))
                    .await
                    .map_err(|e| call_failed(m, e))?;
            }
        }
        _ => {
            // standard input is read by its own thread, so the connection keeps running; not a
            // blocking task of the runtime, which would wait for it at the end (the node may end
            // the duplex while the terminal still waits for a line)
            let (tx, mut rx) = tokio::sync::mpsc::channel::<String>(16);
            std::thread::spawn(move || {
                for line in std::io::stdin().lines() {
                    let Ok(line) = line else { break };
                    if tx.blocking_send(line).is_err() {
                        break;
                    }
                }
            });
            while let Some(line) = rx.recv().await {
                let line = line.trim_end_matches('\r');
                if line.is_empty() {
                    continue;
                }
                if stream_ended(s) {
                    break;
                }
                stream_send(s, parse_value(line)?)
                    .await
                    .map_err(|e| call_failed(m, e))?;
            }
        }
    }
    if !stream_ended(s) {
        stream_close_send(s).map_err(|e| call_failed(m, e))?;
    }
    Ok(())
}

/// The input as a list of items, for a distributed sink (file pieces or input lines).
async fn input_items(input: Input, file: Option<std::fs::File>) -> R<Vec<Value>> {
    match (input, file) {
        (Input::File(_, name), Some(mut f)) => {
            use std::io::Read;
            let mut items = Vec::new();
            let mut buf = vec![0u8; CHUNK];
            loop {
                let n = f.read(&mut buf).map_err(|e| file_failed(&name, e))?;
                if n == 0 {
                    return Ok(items);
                }
                items.push(Value::Bytes(buf[..n].to_vec()));
            }
        }
        _ => {
            let lines = tokio::task::spawn_blocking(|| {
                std::io::stdin()
                    .lines()
                    .map_while(Result::ok)
                    .collect::<Vec<_>>()
            })
            .await
            .unwrap_or_default();
            lines
                .iter()
                .map(|l| l.trim_end_matches('\r'))
                .filter(|l| !l.is_empty())
                .map(parse_value)
                .collect()
        }
    }
}

/// Items of the output as lines, or bytes into the `--out` file.
async fn read_items(
    s: &alligator::rpc::Stream,
    m: &str,
    io: &mut Io,
    out: &mut Option<(String, std::fs::File)>,
) -> R<()> {
    while let Some(v) = stream_recv(s).await.map_err(|e| call_failed(m, e))? {
        match (out.as_mut(), v) {
            (Some((name, f)), Value::Bytes(b)) => {
                use std::io::Write;
                f.write_all(&b).map_err(|e| file_failed(name, e))?;
            }
            (Some(_), _) => return Err(fail("itemNotBytes", p!())),
            (None, v) => io.out(&show(&v)),
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, Ordering};

    /// Sets its flag when dropped, like the guard of an own call that sends CANCEL.
    struct Dropped(Arc<AtomicBool>);

    impl Drop for Dropped {
        fn drop(&mut self) {
            self.0.store(true, Ordering::SeqCst);
        }
    }

    #[tokio::test]
    async fn ctrl_c_drops_the_call() {
        let flag = Arc::new(AtomicBool::new(false));
        let guard = Dropped(flag.clone());
        let call = async move {
            let _g = guard;
            std::future::pending::<R<()>>().await
        };
        let r = interruptible("slow", call, async { true }).await;
        assert!(flag.load(Ordering::SeqCst), "the call was dropped (CANCEL)");
        assert_eq!(
            crate::i18n::error_text(crate::i18n::Lang::En, &r.unwrap_err()),
            "slow: canceled with Ctrl+C (CANCEL 499 sent)"
        );
        // no interruption: the call ends as usual
        let r = interruptible("x", async { Ok(5) }, std::future::pending()).await;
        assert_eq!(r.ok(), Some(5));
        // an interruption that does not count (no signal handler) leaves the call running
        let r = interruptible("x", async { Ok(6) }, async { false }).await;
        assert_eq!(r.ok(), Some(6));
    }
}

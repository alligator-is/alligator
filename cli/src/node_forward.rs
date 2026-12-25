//! `alligator node forward <name>` (SPEC 12.6, PLANUNG PW2, PW7): passes programs of this computer
//! on to a target that a node names under `forward` in its `node.json`, from an own port
//! (`--listen`) or over standard input and output (`--stdio`, for `ProxyCommand` of SSH).

use std::net::SocketAddr;

use alligator::forward::{FORWARD_OPEN, forward_tcp, forward_to};
use alligator::manifest::find_method;
use alligator::rpc::{CODE_NOT_FOUND, CallError, RpcConn, going_away, remote_manifest, rpc_closed};
use tokio::io::AsyncWriteExt;
use tokio::net::TcpListener;
use tokio::task::JoinSet;

use crate::args::{Args, flag, one};
use crate::i18n::{Fail, R, fail, msg, text};
use crate::node::{Target, block_on, call_failed, open, target, with_target};
use crate::{Io, p};

/// The address of `--listen`: a port alone means this computer only.
fn listen_addr(s: &str) -> String {
    if s.parse::<u16>().is_ok() {
        return format!("127.0.0.1:{s}");
    }
    s.into()
}

pub(crate) fn forward(a: &Args, io: &mut Io) -> R<()> {
    let [name] = a.positional.as_slice() else {
        return Err(fail("forwardName", p!()));
    };
    // SSH starts its command wherever the user is: `--dir` names the folder with the remembered target
    if let Some(dir) = one(a, "dir")? {
        io.cwd = io.path(&dir);
    }
    let t = target(a, io)?;
    match (one(a, "listen")?, flag(a, "stdio")) {
        (Some(at), false) => block_on(listen(name, &listen_addr(&at), &t, a, io)),
        (None, true) => with_target(t, a, io, async |c, _, _| {
            let (stdin, stdout) = (stdin(), stdio::Stdout::new());
            let r = forward_to(c, name, stdin, stdout).await;
            r.map_err(|e| failed(name, e))
        }),
        _ => Err(fail("forwardWhere", p!())),
    }
}

/// An error of one forwarding; the node says 404 for the method and for the name.
fn failed(name: &str, e: CallError) -> Fail {
    match e.message.as_deref() {
        Some("no such target") if e.code == CODE_NOT_FOUND => {
            fail("forwardUnknown", p!("name" => name))
        }
        _ => call_failed(FORWARD_OPEN, e),
    }
}

/// Listens until Ctrl+C or SIGTERM. One Alligator connection carries all; when it has ended, e.g. because
/// the node was started again, the next program gets a new one.
async fn listen(name: &str, at: &str, t: &Target, a: &Args, io: &mut Io) -> R<()> {
    let mut conn = open(t, a, io).await?;
    let methods = remote_manifest(&conn)
        .await
        .map_err(|e| call_failed(FORWARD_OPEN, e))?;
    if find_method(&methods, FORWARD_OPEN).is_none() {
        return Err(fail("forwardNone", p!()));
    }
    let taken = |e: std::io::Error| fail("forwardListen", p!("at" => at, "text" => e));
    let ln = TcpListener::bind(at).await.map_err(taken)?;
    let here: SocketAddr = ln.local_addr().map_err(text)?;
    if !here.ip().is_loopback() {
        io.err(&msg(io.lang, "forwardOpen", &p!("at" => here)));
    }
    io.out(&msg(
        io.lang,
        "forwardRunning",
        &p!("at" => here, "name" => name),
    ));
    let mut running = JoinSet::new();
    let mut stop = std::pin::pin!(crate::dev::stop_signal());
    loop {
        tokio::select! {
            r = ln.accept() => {
                // a program that is gone already is no reason to stop
                let Ok((tcp, _)) = r else { continue };
                if going_away(&conn) || rpc_closed(&conn) {
                    match open(t, a, io).await {
                        Ok(c) => conn = c,
                        Err(e) => {
                            io.err(&crate::i18n::error_text(io.lang, &e));
                            continue;
                        }
                    }
                }
                let (conn, name) = (conn.clone(), name.to_string());
                running.spawn(async move { forward_tcp(&conn, &name, tcp).await });
            }
            Some(ended) = running.join_next() => {
                if let Ok(Err(e)) = ended {
                    io.err(&crate::i18n::error_text(io.lang, &failed(name, e)));
                }
            }
            _ = &mut stop => break,
        }
    }
    end(&conn, running).await;
    Ok(())
}

/// Ends what still runs: the programs see a broken connection, not a normal end.
async fn end(conn: &RpcConn, mut running: JoinSet<Result<(), CallError>>) {
    running.shutdown().await;
    alligator::rpc::close_rpc_gracefully(conn, crate::node::CLOSE_WAIT).await;
}

/// Standard input, read by its own thread: a blocking task of the runtime would hold up the end
/// of the command while the program does not close its side.
fn stdin() -> tokio::io::DuplexStream {
    let (mut to, from) = tokio::io::duplex(alligator::forward::FORWARD_CHUNK);
    let (tx, mut rx) = tokio::sync::mpsc::channel::<Vec<u8>>(4);
    std::thread::spawn(move || {
        use std::io::Read;
        let mut buf = vec![0u8; alligator::forward::FORWARD_CHUNK];
        while let Ok(n @ 1..) = std::io::stdin().read(&mut buf) {
            if tx.blocking_send(buf[..n].to_vec()).is_err() {
                break;
            }
        }
    });
    tokio::spawn(async move {
        while let Some(b) = rx.recv().await {
            if to.write_all(&b).await.is_err() {
                break;
            }
        }
    });
    from
}

/// Standard output that really closes when the target has ended its direction: the program waits
/// for that end while it keeps its own side open.
mod stdio {
    use std::fs::File;
    use std::io::{Result, Write};
    use std::pin::Pin;
    use std::task::{Context, Poll};
    use tokio::io::AsyncWrite;

    /// `None` once it is closed.
    pub struct Stdout(Option<tokio::fs::File>);

    impl Stdout {
        pub fn new() -> Stdout {
            let _ = std::io::stdout().flush();
            Stdout(Some(tokio::fs::File::from_std(own())))
        }
    }

    /// The standard output of this process as a file that closes it.
    #[cfg(unix)]
    fn own() -> File {
        use std::os::fd::{AsRawFd, FromRawFd};
        // SAFETY: the command writes nothing else to it from here on, and nobody else closes it.
        unsafe { File::from_raw_fd(std::io::stdout().as_raw_fd()) }
    }

    #[cfg(windows)]
    fn own() -> File {
        use std::os::windows::io::{AsRawHandle, FromRawHandle};
        // SAFETY: the command writes nothing else to it from here on, and nobody else closes it.
        unsafe { File::from_raw_handle(std::io::stdout().as_raw_handle()) }
    }

    impl AsyncWrite for Stdout {
        fn poll_write(
            mut self: Pin<&mut Self>,
            cx: &mut Context<'_>,
            b: &[u8],
        ) -> Poll<Result<usize>> {
            match &mut self.0 {
                Some(f) => Pin::new(f).poll_write(cx, b),
                None => Poll::Ready(Err(std::io::ErrorKind::BrokenPipe.into())),
            }
        }
        fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Result<()>> {
            match &mut self.0 {
                Some(f) => Pin::new(f).poll_flush(cx),
                None => Poll::Ready(Ok(())),
            }
        }
        fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Result<()>> {
            std::task::ready!(self.as_mut().poll_flush(cx))?;
            self.0 = None;
            Poll::Ready(Ok(()))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::listen_addr;

    #[test]
    fn a_port_alone_stays_on_this_computer() {
        assert_eq!(listen_addr("2222"), "127.0.0.1:2222");
        assert_eq!(listen_addr("0"), "127.0.0.1:0");
        assert_eq!(listen_addr("0.0.0.0:2222"), "0.0.0.0:2222");
        assert_eq!(listen_addr("[::1]:22"), "[::1]:22");
    }
}

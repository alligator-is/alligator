//! Aufruf-API für Anwendungen (SPEC 6, Form der Bibliotheken; Phase 2, Schritt 2.5r):
//! eine Funktion pro kind der Methode.
//!
//! ```ignore
//! let n = call(&conn, "add", vec![1.into(), 2.into()]).await?;          // kind 0
//! notify(&conn, "log", vec!["hi".into()]).await?;                      // kind 4
//! let s = source(&conn, "count", vec![10.into()]).await?;              // kind 2
//! while let Some(v) = stream_recv(&s).await? { … }
//! let r = stream_result(&s).await?;
//! let sum = sink(&conn, "sum", vec![], items).await?;                  // kind 1
//! let d = duplex(&conn, "pipe", vec![]).await?;                        // kind 3:
//! // stream_send, stream_close_send, stream_recv, stream_result
//! ```
//!
//! Die Methode ist ihr Name (aus dem Manifest der Gegenseite) oder ihre ID. Über den Namen
//! prüft die Bibliothek das kind und lehnt einen falschen Aufruf lokal mit 400 ab, ohne zu
//! senden. Abbruch durch `drop`: ein verworfener Aufruf oder Stream sendet ERROR 499.

use crate::cbor::Value;
use crate::frames::MAX_FRAME_UINT;
use crate::manifest::{KIND_CALL, KIND_DUPLEX, KIND_INPUT, KIND_NOTIFY, KIND_OUTPUT, find_method};
use crate::rpc::{
    CODE_BAD_REQUEST, CODE_NOT_FOUND, CallError, RpcConn, Stream, call_error, invoke, notify_id,
    open_stream, remote_manifest, stream_close_send, stream_ended, stream_result, stream_send,
};

/// Eine Methode: ihr Name oder ihre ID.
#[derive(Clone, Debug, PartialEq)]
pub enum MethodRef {
    Name(String),
    Id(u64),
}

impl From<&str> for MethodRef {
    fn from(s: &str) -> Self {
        MethodRef::Name(s.into())
    }
}

impl From<String> for MethodRef {
    fn from(s: String) -> Self {
        MethodRef::Name(s)
    }
}

impl From<u64> for MethodRef {
    fn from(id: u64) -> Self {
        MethodRef::Id(id)
    }
}

/// Für Zahlen ohne Typangabe (`call(&conn, 10, …)`); negative IDs gibt es nicht.
impl From<i32> for MethodRef {
    fn from(id: i32) -> Self {
        MethodRef::Id(u64::try_from(id).unwrap_or(u64::MAX))
    }
}

fn kind_name(kind: u8) -> &'static str {
    match kind {
        KIND_CALL => "call",
        KIND_INPUT => "sink",
        KIND_OUTPUT => "source",
        KIND_DUPLEX => "duplex",
        KIND_NOTIFY => "notify",
        _ => "?",
    }
}

/// Löst Name oder ID auf und prüft über den Namen das kind (SPEC 6.2).
async fn method_id(c: &RpcConn, m: MethodRef, kind: u8) -> Result<u64, CallError> {
    let name = match m {
        MethodRef::Id(id) if id <= MAX_FRAME_UINT => return Ok(id),
        MethodRef::Id(_) => return Err(call_error(CODE_BAD_REQUEST, Some("ungültige ID"))),
        MethodRef::Name(n) => n,
    };
    let ms = remote_manifest(c).await?;
    let found = find_method(&ms, &name).ok_or_else(|| call_error(CODE_NOT_FOUND, Some(&name)))?;
    if found.kind != kind {
        let text = format!(
            "{name} ist {}, nicht {}",
            kind_name(found.kind),
            kind_name(kind)
        );
        return Err(call_error(CODE_BAD_REQUEST, Some(&text)));
    }
    Ok(found.id)
}

/// Ruft eine Methode mit kind 0 auf und wartet auf das Ergebnis.
pub async fn call(
    c: &RpcConn,
    m: impl Into<MethodRef>,
    args: Vec<Value>,
) -> Result<Value, CallError> {
    let id = method_id(c, m.into(), KIND_CALL).await?;
    invoke(c, id, args).await
}

/// Sendet ein NOTIFY (kind 4): keine Antwort; ob es ankommt, erfährt der Sender nicht.
pub async fn notify(
    c: &RpcConn,
    m: impl Into<MethodRef>,
    args: Vec<Value>,
) -> Result<(), CallError> {
    let id = method_id(c, m.into(), KIND_NOTIFY).await?;
    notify_id(c, id, args).await
}

async fn open(c: &RpcConn, m: MethodRef, kind: u8, args: Vec<Value>) -> Result<Stream, CallError> {
    let id = method_id(c, m, kind).await?;
    open_stream(c, id, kind, args).await
}

/// Ruft eine Methode mit kind 2 auf: Items mit `stream_recv`, Ergebnis mit
/// `stream_result`. `drop` des Streams bricht ab (ERROR 499).
pub async fn source(
    c: &RpcConn,
    m: impl Into<MethodRef>,
    args: Vec<Value>,
) -> Result<Stream, CallError> {
    open(c, m.into(), KIND_OUTPUT, args).await
}

/// Ruft eine Methode mit kind 3 auf: `stream_send` und `stream_close_send` für die
/// Eingabe, `stream_recv` für die Ausgabe, `stream_result` für das Ergebnis. Senden und
/// Lesen gehen gleichzeitig (beide nehmen `&Stream`).
pub async fn duplex(
    c: &RpcConn,
    m: impl Into<MethodRef>,
    args: Vec<Value>,
) -> Result<Stream, CallError> {
    open(c, m.into(), KIND_DUPLEX, args).await
}

/// Ruft eine Methode mit kind 1 auf: sendet alle Items aus `input`, schließt die Eingabe
/// und liefert das Ergebnis. Endet der Aufgerufene vorher (SPEC 6.2), hört das Senden auf
/// und sein Ergebnis zählt. Für eine Eingabe, die erst nach und nach entsteht: `sink_open`
/// … `stream_send` … `stream_close_send`.
pub async fn sink(
    c: &RpcConn,
    m: impl Into<MethodRef>,
    args: Vec<Value>,
    input: impl IntoIterator<Item = Value>,
) -> Result<Value, CallError> {
    let s = sink_open(c, m, args).await?;
    for v in input {
        if stream_ended(&s) {
            break;
        }
        if let Err(err) = stream_send(&s, v).await {
            if stream_ended(&s) {
                break; // der Aufgerufene hat schon geantwortet
            }
            return Err(err); // drop des Streams bricht ab
        }
    }
    if !stream_ended(&s) {
        stream_close_send(&s)?;
    }
    stream_result(&s).await
}

/// Öffnet eine Methode mit kind 1, ohne schon Items zu senden.
pub async fn sink_open(
    c: &RpcConn,
    m: impl Into<MethodRef>,
    args: Vec<Value>,
) -> Result<Stream, CallError> {
    open(c, m.into(), KIND_INPUT, args).await
}

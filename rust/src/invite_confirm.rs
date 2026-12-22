//! Confirmation of a redemption by a human (EL14, step 4c.5): the waiting list and
//! `admin.invites.pending/confirm`.

use crate::admin::{Feed, Unwatch, follow, push as feed_push};
use crate::audit::now_ms;
use crate::cbor::Value;
use crate::identity::PeerId;
use crate::invite::invite_sas_text;
use crate::invite_create::t;
use crate::invite_records::{is_invite_id, text_or_null};
use crate::invites::{bad, hex};
use crate::manifest::KIND_OUTPUT;
use crate::rpc::{CODE_NOT_FOUND, Call, ServiceMethod, call_error, handler};
use crate::rpc::{Input, Output, output_send, stream_handler};
use std::collections::HashMap;
use std::sync::Arc;
use std::sync::Mutex;

// ---------------------------------------------------------------------------
// Confirmation (EL14, step 4c.5)

/// How long `$invite` waits for a human (PLANUNG IC2): it ends before the rest of 120 s.
pub const INVITE_CONFIRM_WAIT: std::time::Duration = std::time::Duration::from_secs(110);

/// A redemption waiting for confirmation (`admin.invites.pending`, `on_invite`).
#[derive(Clone, Debug)]
pub struct InvitePending {
    pub id: String,
    pub peer: PeerId,
    pub label: Option<String>,
    pub groups: Vec<String>,
    pub sas: u32,
    /// Time in ms.
    pub since: i64,
}

/// Item of `admin.invites.pending`; `end` (ms) only in the live stream, when it is decided
/// or over.
pub fn invite_pending_value(p: &InvitePending, end: Option<i64>) -> Value {
    let mut m = vec![
        (t("id"), t(&p.id)),
        (t("peer"), Value::Bytes(p.peer.0.clone())),
        (t("label"), text_or_null(&p.label)),
        (
            t("groups"),
            Value::Array(p.groups.iter().map(|g| t(g)).collect()),
        ),
        (t("sas"), t(&invite_sas_text(p.sas))),
        (t("since"), Value::Int(i128::from(p.since))),
    ];
    if let Some(e) = end {
        m.push((t("end"), Value::Int(i128::from(e))));
    }
    Value::Map(m)
}

type PendingWatcher = Arc<dyn Fn(&InvitePending, Option<i64>) + Send + Sync>;

#[derive(Default)]
struct WaitingInner {
    waiting: HashMap<String, (u64, InvitePending, tokio::sync::oneshot::Sender<bool>)>,
    watchers: Vec<(u64, PendingWatcher)>,
    next: u64,
}

/// The waiting redemptions of a node and who watches them (hook, live streams, `on_invite`).
#[derive(Default)]
pub struct InviteWaiting {
    inner: Mutex<WaitingInner>,
}

fn pending_key(id: &str, peer: &[u8]) -> String {
    format!("{id}/{}", hex(peer))
}

impl InviteWaiting {
    fn notify(&self, p: &InvitePending, end: Option<i64>) {
        let fs: Vec<PendingWatcher> = self
            .inner
            .lock()
            .unwrap()
            .watchers
            .iter()
            .map(|w| w.1.clone())
            .collect();
        for f in fs {
            f(p, end);
        }
    }

    /// Ends a wait; with `token` only that one. False if none waits.
    fn decide(&self, key: &str, token: Option<u64>, ok: bool) -> bool {
        let e = {
            let mut g = self.inner.lock().unwrap();
            match g.waiting.get(key) {
                Some(e) if token.is_none_or(|k| k == e.0) => g.waiting.remove(key),
                _ => None,
            }
        };
        let Some((_, p, tx)) = e else { return false };
        let _ = tx.send(ok);
        self.notify(&p, Some(now_ms()));
        true
    }

    /// Waits for a decision on `p`, at most `d`; without one it is a refusal.
    pub(crate) async fn wait(&self, p: InvitePending, d: std::time::Duration) -> bool {
        struct Gone<'a>(&'a InviteWaiting, String, u64);
        impl Drop for Gone<'_> {
            fn drop(&mut self) {
                self.0.decide(&self.1, Some(self.2), false);
            }
        }
        let key = pending_key(&p.id, &p.peer.0);
        // a second redemption of the same peer replaces the first
        self.decide(&key, None, false);
        let (tx, mut rx) = tokio::sync::oneshot::channel();
        let token = {
            let mut g = self.inner.lock().unwrap();
            let k = g.next;
            g.next += 1;
            g.waiting.insert(key.clone(), (k, p.clone(), tx));
            k
        };
        let _gone = Gone(self, key.clone(), token);
        self.notify(&p, None);
        match tokio::time::timeout(d, &mut rx).await {
            Ok(r) => r.unwrap_or(false),
            Err(_) => {
                self.decide(&key, Some(token), false);
                rx.await.unwrap_or(false)
            }
        }
    }

    /// The waiting redemptions, oldest first.
    pub fn list(&self) -> Vec<InvitePending> {
        let mut out: Vec<InvitePending> = self
            .inner
            .lock()
            .unwrap()
            .waiting
            .values()
            .map(|e| e.1.clone())
            .collect();
        out.sort_by_key(|p| p.since);
        out
    }

    /// Calls `f` for every redemption that starts waiting (`None`) and when it is decided or
    /// over (time in ms); returns the waiting ones and the ID for `unwatch`.
    pub fn watch(&self, f: PendingWatcher) -> (Vec<InvitePending>, u64) {
        let list = self.list();
        let mut g = self.inner.lock().unwrap();
        let id = g.next;
        g.next += 1;
        g.watchers.push((id, f));
        (list, id)
    }

    /// Removes the watcher registered by [`InviteWaiting::watch`] under `id`.
    pub fn unwatch(&self, id: u64) {
        self.inner.lock().unwrap().watchers.retain(|w| w.0 != id);
    }
}

/// Decides a waiting redemption (`admin.invites.confirm`, `on_invite`); false if none waits.
pub fn confirm_invite(w: &InviteWaiting, id: &str, peer: &[u8], ok: bool) -> bool {
    w.decide(&pending_key(id, peer), None, ok)
}

/// `admin.invites.pending [live]` (EL21): waiting redemptions; with live, new and ended ones
/// follow.
pub(crate) fn pending_method(w: Arc<InviteWaiting>, id: u64) -> ServiceMethod {
    ServiceMethod {
        name: "admin.invites.pending".into(),
        id,
        handler: stream_handler(KIND_OUTPUT, move |c: Call, _i: Input, o: Output| {
            let w = w.clone();
            async move {
                if c.args.len() != 1 {
                    return Err(bad("[live]"));
                }
                let Value::Bool(live) = c.args[0] else {
                    return Err(bad("live must be bool"));
                };
                let f = Arc::new(Feed::default());
                let (now, wid) = if live {
                    let f = f.clone();
                    let (now, wid) = w.watch(Arc::new(move |p, end| {
                        feed_push(&f, invite_pending_value(p, end))
                    }));
                    (now, Some(wid))
                } else {
                    (w.list(), None)
                };
                let w2 = w.clone();
                let _guard = Unwatch(move || {
                    if let Some(id) = wid {
                        w2.unwatch(id);
                    }
                });
                for p in &now {
                    output_send(&o, invite_pending_value(p, None)).await?;
                }
                if !live {
                    return Ok(Value::Int(now.len() as i128));
                }
                follow(&f, &o).await
            }
        }),
        describe: crate::schema::admin_describe("admin.invites.pending"),
    }
}

/// `admin.invites.confirm [id, peer-id, ok]` (EL21).
pub(crate) fn confirm_method(w: Arc<InviteWaiting>, id: u64) -> ServiceMethod {
    ServiceMethod {
        name: "admin.invites.confirm".into(),
        id,
        handler: handler(move |c: Call| {
            let w = w.clone();
            async move {
                if c.args.len() != 3 {
                    return Err(bad("[id, peer-id, ok]"));
                }
                let id = match &c.args[0] {
                    Value::Text(s) if is_invite_id(s) => s.clone(),
                    _ => return Err(bad("id must be 16 lowercase hex characters")),
                };
                let Value::Bytes(peer) = &c.args[1] else {
                    return Err(bad("peer-id must be bstr"));
                };
                let Value::Bool(ok) = c.args[2] else {
                    return Err(bad("ok must be bool"));
                };
                if !confirm_invite(&w, &id, peer, ok) {
                    return Err(call_error(CODE_NOT_FOUND, Some("no waiting redemption")));
                }
                Ok(Value::Null)
            }
        }),
        describe: crate::schema::admin_describe("admin.invites.confirm"),
    }
}

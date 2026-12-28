//! A node that does not run, and calls of others to its methods, for the tests about own devices and
//! invitations.
#![allow(dead_code)]

#[path = "../key_bench/mod.rs"]
pub mod key_bench;

use std::sync::Arc;
use std::time::Duration;

use alligator::issue::{Root, create_root};
use alligator::*;
use key_bench::{Dir, folder};
use serde_json::json;

pub const DAY_S: u64 = 86_400;
/// How old a token for an hour is when it is due: in its last third.
pub const DUE: u64 = 2_700;
pub const NONE: &str = "403 no redemption";

pub fn now_s() -> u64 {
    now_ms() as u64 / 1000
}

pub fn text(s: &str) -> Value {
    Value::Text(s.into())
}

pub fn names(g: &[&str]) -> Vec<String> {
    g.iter().map(|x| x.to_string()).collect()
}

pub fn peer_of(b: u8, profile: Profile) -> PeerId {
    create_identity(&[b; 32], profile).unwrap().peer_id
}

pub fn peer(b: u8) -> PeerId {
    peer_of(b, Profile::Classic)
}

/// `ok` or the error of a call as text.
pub fn said<T>(r: &Result<T, CallError>) -> String {
    match r {
        Ok(_) => "ok".into(),
        Err(CallError { code, message }) => match message {
            Some(m) => format!("{code} {m}"),
            None => code.to_string(),
        },
    }
}

/// A node from node.json with its folder.
pub struct Host {
    pub n: Arc<NodeSetup>,
    pub dir: Dir,
}

pub fn host_with(b: u8, profile: Profile, groups: &[&str]) -> Host {
    let name = match profile {
        Profile::Classic => "classic",
        Profile::Pq => "pq",
    };
    let dir = folder(
        b,
        json!({"appKey": "test", "profile": name, "listen": [], "invite": {"groups": groups}}),
    );
    let n = load(&dir);
    Host { n, dir }
}

pub fn host(b: u8) -> Host {
    host_with(b, Profile::Classic, &["chat", "files"])
}

pub fn load(dir: &Dir) -> Arc<NodeSetup> {
    key_bench::setup_of(&dir.0, Arc::new(|| now_ms() as u64))
}

impl Host {
    /// Another `invite.groups` in node.json, as after a restart.
    pub fn set_groups(&mut self, groups: &[&str]) {
        update_node_json(&self.dir.0.join("node.json"), |raw| {
            raw.insert("invite".into(), json!({"groups": groups}));
        })
        .unwrap();
        self.n = load(&self.dir);
    }

    pub fn records(&self) -> Vec<InviteRecord> {
        load_invite_records(&self.dir.0)
    }

    /// An invitation of this node for `chat`, if `c` names no groups.
    pub fn invite(&self, c: InviteCreate) -> Result<(InviteRecord, String), CallError> {
        let c = InviteCreate {
            confirm: Some(false),
            groups: match c.groups.is_empty() {
                true => names(&["chat"]),
                false => c.groups,
            },
            ..c
        };
        let h = InviteHost {
            dir: &self.dir.0,
            config: self.n.invite.as_ref(),
            peer_id: &self.n.identity.peer_id.0,
            app_key: "test",
        };
        let at = parse_multiaddr("/ip4/127.0.0.1/tcp/1").unwrap();
        create_invite(&h, &[at], &c, now_s(), None)
    }

    /// `who` shows a token here; returns its ref.
    pub fn show(&self, who: &PeerId, b: &TokenBundle) -> Vec<u8> {
        assert_eq!(self.add(who, b), "ok");
        store_put(&mut self.n.access.store.lock().unwrap(), b).unwrap();
        token_ref(&b.token)
    }

    pub fn add(&self, who: &PeerId, b: &TokenBundle) -> &'static str {
        add_token(&mut self.n.access.authorizer.lock().unwrap(), &who.0, b).code()
    }

    /// Not the limit of 8 tokens per peer.
    pub fn forget(&self, who: &PeerId) {
        remove_peer(&mut self.n.access.authorizer.lock().unwrap(), &who.0);
    }

    pub async fn redeem(
        &self,
        text: &str,
        who: &PeerId,
        back: Option<(&Root, &TokenBundle)>,
    ) -> Result<TokenBundle, CallError> {
        let mut args = vec![Value::Bytes(parse_invite(text).unwrap().code)];
        args.extend(back.map(|(root, b)| {
            Value::Array(vec![Value::Bytes(root.root_id.clone()), bundle_value(b)])
        }));
        let q = InviteQuery {
            peer: who.clone(),
            from: "192.0.2.1".into(),
            args,
        };
        create_invite_hook(&self.n)(q).await.map(|(_, b)| b)
    }

    /// Calls a method of the admin API or between nodes, as the peer with the seed `who`; its clock
    /// for renewing shows `at`.
    pub async fn call_at(
        &self,
        at: u64,
        who: u8,
        name: &str,
        args: Vec<Value>,
        dial: Option<InviteDial>,
    ) -> Result<Value, CallError> {
        let n = &self.n;
        let profile = n.handshake.profile;
        let admin = create_admin(n.identity.peer_id.clone(), profile, 0, None);
        let mut ms = admin_invite_methods(n, &admin, ADMIN_INVITE_IDS, dial);
        // the one there goes by the clock of this computer
        ms.retain(|m| m.name != INVITE_RENEW);
        ms.push(invite_renew_method_with(
            n,
            METHOD_INVITE_RENEW,
            Arc::new(move || at),
        ));
        let service = create_service(ms).unwrap();
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = l.local_addr().unwrap().to_string();
        let hs = n.handshake;
        let server = tokio::spawn(async move {
            let o = AcceptOptions {
                failure_delay: Duration::ZERO,
                ..Default::default()
            };
            let hello = Hello {
                manifest_hash: service.manifest_hash.clone(),
                ..Default::default()
            };
            let mut open = vec![];
            loop {
                let (s, _) = l.accept().await.unwrap();
                if let Ok(c) = accept_hello(s, &hs, &o, &hello, |_| Ok(())).await {
                    open.push(serve_rpc(c, Some(service.clone()), RpcConfig::default()));
                }
            }
        });
        let (seed, to) = ([who; 32], n.identity.peer_id.clone());
        let hs = HandshakeConfig {
            profile,
            app_key: "test",
            seed: &seed,
            remote: Some(&to),
            ephemeral: None,
            keys: None,
            kem_random: None,
            net: None,
        };
        let c = connect_hello(&addr, &hs, &Hello::default()).await.unwrap();
        let c = serve_rpc(c, None, RpcConfig::default());
        let r = invoke_name(&c, name, args).await;
        close_rpc(&c);
        server.abort();
        r
    }

    pub async fn call(&self, who: u8, name: &str, args: Vec<Value>) -> Result<Value, CallError> {
        self.call_at(now_s(), who, name, args, None).await
    }

    pub async fn renew_at(&self, who: u8, r: &[u8], at: u64) -> Result<TokenBundle, CallError> {
        let args = vec![Value::Bytes(r.to_vec())];
        let v = self.call_at(at, who, INVITE_RENEW, args, None).await?;
        let Value::Array(a) = v else { panic!("{v:?}") };
        Ok(bundle_from_value(&a[1]).unwrap())
    }

    pub async fn renew(&self, who: u8, r: &[u8]) -> Result<TokenBundle, CallError> {
        self.renew_at(who, r, now_s()).await
    }

    /// The device is reported lost here; returns the number of tokens revoked.
    pub async fn lose(&self, device: &PeerId) -> u64 {
        let args = vec![Value::Bytes(device.0.clone())];
        let v = self.call(1, "admin.invites.lost", args).await.unwrap();
        let Value::Map(m) = v else { panic!("{v:?}") };
        let (_, n) = m.iter().find(|(k, _)| *k == text("revoked")).unwrap();
        let Value::Int(n) = n else { panic!("{n:?}") };
        *n as u64
    }
}

pub struct Device {
    pub peer: PeerId,
    pub root: Root,
}

/// Own devices of `h`, each with an invitation root of its own that `h` trusts for its groups.
pub fn devices(h: &Host, bs: &[u8]) -> Vec<Device> {
    let n = &h.n;
    let profile = n.handshake.profile;
    let mut out = vec![];
    for b in bs {
        let root = create_root(&[100 + b; 32], profile).unwrap();
        let scope = RootScope {
            prefixes: vec![],
            groups: n.invite.as_ref().unwrap().groups.clone(),
            max_days: None,
        };
        let pq = root.mldsa.as_ref().map(|m| m.public_key.clone());
        let mut node = n.admin.lock().unwrap();
        let (access, revocations) = (&n.access, &n.revocations);
        let id = &root.root_id;
        assert!(
            add_node_root(&n.path, access, revocations, &mut node, id, pq, Some(scope)).unwrap()
        );
        out.push(Device {
            peer: peer_of(*b, profile),
            root,
        });
    }
    let devices = out.iter().map(|d| OwnDevice {
        peer: d.peer.0.clone(),
        root_id: d.root.root_id.clone(),
        lost: false,
        todo: vec![],
    });
    key_bench::put_devices(&h.dir.0, devices.collect());
    out
}

/// What a token of these tests says: `chat` for an hour, given just now.
pub struct Given<'a> {
    pub groups: &'a [&'a str],
    pub valid_s: u64,
    pub ago: u64,
    pub node: Option<&'a PeerId>,
    pub via: &'a [&'a PeerId],
}

impl Default for Given<'_> {
    fn default() -> Self {
        Given {
            groups: &["chat"],
            valid_s: 3600,
            ago: 0,
            node: None,
            via: &[],
        }
    }
}

/// One that is due.
pub fn due<'a>() -> Given<'a> {
    Given {
        ago: DUE,
        ..Default::default()
    }
}

pub fn invite_grant(who: &PeerId, g: &Given) -> InviteGrant {
    InviteGrant {
        holder: who.0.clone(),
        groups: names(g.groups),
        node: g.node.map(|p| p.0.clone()),
        valid_s: g.valid_s,
        via: g.via.iter().map(|p| p.0.clone()).collect(),
    }
}

pub fn grant(root: &Root, who: &PeerId, g: Given) -> TokenBundle {
    issue_invite_token(root, &invite_grant(who, &g), now_s() - g.ago).unwrap()
}

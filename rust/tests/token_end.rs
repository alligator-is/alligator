//! Rights that end while a connection is open (SPEC 8.5, 8.8, 8.10, PLANUNG RE). Same cases as
//! js/src/token-end.test.ts and go/token_end_test.go.

#[macro_use]
mod over;

use alligator::issue::{create_root, inspect_token, token_expiry};
use alligator::*;
use biscuit_auth::builder::BlockBuilder;
use biscuit_auth::{Algorithm, Biscuit, PrivateKey};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

over_quic![
    a_revocation_ends_a_running_stream,
    a_check_without_a_decision_ends_a_stream,
    a_stream_ends_with_its_token,
    admission_ends_with_the_last_token,
    a_token_that_holds_again_admits,
    a_call_without_a_limit_ends_with_its_right,
];

static S1: [u8; 32] = [1; 32];
static S2: [u8; 32] = [2; 32];
static ROOT: [u8; 32] = [7; 32];
const HOUR: Duration = Duration::from_secs(3600);
const DAY: i64 = 86_400;

fn id(seed: &[u8; 32]) -> PeerId {
    create_identity(seed, Profile::Classic).unwrap().peer_id
}

fn now() -> i64 {
    let d = SystemTime::now().duration_since(UNIX_EPOCH).unwrap();
    d.as_secs() as i64
}

fn token(rights: &[&str], end: i64) -> TokenBundle {
    let hex: String = id(&S1).0.iter().map(|b| format!("{b:02x}")).collect();
    let mut code = format!("holder(hex:{hex});");
    for r in rights {
        code += &format!(" right({r:?});");
    }
    code += &format!(" check if time($t), $t < {};", datalog_time(end));
    let kp = PrivateKey::from_bytes(&ROOT, Algorithm::Ed25519).unwrap();
    let b = Biscuit::builder().code(code.as_str()).unwrap();
    TokenBundle {
        token: b.build(&kp).unwrap().to_vec().unwrap(),
        seal: None,
        root_pq_key: None,
        mandates: Vec::new(),
    }
}

/// Token of the client (seed 1) whose check never comes to an end.
fn slow_token() -> TokenBundle {
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../spec/vectors/authorizer.json"
    );
    let v: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    let token = v["tokens"]["slow"]["token"].as_str().unwrap();
    TokenBundle {
        token: hex::decode(token).unwrap(),
        ..TokenBundle::default()
    }
}

/// Notes the name when it is dropped, thus when the handler has ended.
struct Ended(Arc<Mutex<Vec<String>>>, &'static str);

impl Drop for Ended {
    fn drop(&mut self) {
        self.0.lock().unwrap().push(self.1.into());
    }
}

struct Setup {
    access: Arc<Access>,
    audit: Arc<Mutex<AuditLog>>,
    ended: Arc<Mutex<Vec<String>>>,
    service: Arc<Service>,
    addr: String,
}

fn access(time_ms: u64, open: bool, admission: Duration, ask: Duration) -> Arc<Access> {
    let limits = AuthorizerLimits {
        time_ms,
        ..DEFAULT_AUTHORIZER_LIMITS
    };
    let mut az = new_authorizer(Profile::Classic, &id(&S2).0, &[], &[], limits, &[]).unwrap();
    add_own_root(&mut az, &ROOT).unwrap();
    let store = create_token_store(None, DEFAULT_TOKEN_STORE_SIZE).unwrap();
    let mut a = create_access(az, open, store, admission);
    let own = Arc::get_mut(&mut a).unwrap();
    (own.look, own.ask) = (Duration::from_millis(20), ask);
    a
}

/// A node whose streams send one item and then run until somebody ends them.
async fn setup(open: bool, admission: Duration, ask: Duration) -> Setup {
    setup_limited(1000, open, admission, ask).await
}

/// [`setup`] with a limit of its own for how long the check of a token may take, in ms.
async fn setup_limited(time_ms: u64, open: bool, admission: Duration, ask: Duration) -> Setup {
    let access = access(time_ms, open, admission, ask);
    let ended = Arc::new(Mutex::new(Vec::new()));
    let run = |name: &'static str, id: u64| {
        let ended = ended.clone();
        ServiceMethod {
            name: name.into(),
            id,
            handler: stream_handler(KIND_OUTPUT, move |_: Call, _: Input, out: Output| {
                let guard = Ended(ended.clone(), name);
                async move {
                    let _guard = guard;
                    output_send(&out, Value::Text("on".into())).await?;
                    std::future::pending().await
                }
            }),
            describe: None,
        }
    };
    let echo = ServiceMethod {
        name: "echo".into(),
        id: 8,
        handler: handler(|c: Call| async move { Ok(c.args.into_iter().next().unwrap()) }),
        describe: None,
    };
    let slow = |name: &'static str, id: u64, timeout_s: Option<i128>| {
        let ended = ended.clone();
        let describe = timeout_s.map(|s| vec![(Value::Text("timeoutS".into()), Value::Int(s))]);
        ServiceMethod {
            name: name.into(),
            id,
            handler: handler(move |_: Call| {
                let guard = Ended(ended.clone(), name);
                async move {
                    tokio::time::sleep(Duration::from_millis(400)).await;
                    std::mem::forget(guard); // it has come to its end by itself
                    Ok(Value::Null)
                }
            }),
            describe: describe.map(Value::Map),
        }
    };
    let service = create_service(vec![
        slow("endless", 12, Some(0)),
        slow("short", 13, None),
        echo,
        run("watch", 9),
        run("other", 10),
        run("node.conn.hold", 11),
    ])
    .unwrap();
    let audit = create_audit_log(AuditOptions::default(), now() * 1000).unwrap();
    let audit = Arc::new(Mutex::new(audit));
    let (a, l) = (access.clone(), audit.clone());
    let config = RevocationRootConfig {
        root_id: create_root(&ROOT, Profile::Classic).unwrap().root_id,
        root_pq_key: None,
    };
    let list = create_revocation_store(vec![config], None, HOUR, now()).unwrap();
    let list = Arc::new(Mutex::new(list));
    let cfg = NodeConfig {
        handshake: handshake(&S2, None),
        accept: AcceptOptions {
            timeout: Duration::from_secs(10),
            failure_delay: Duration::ZERO,
        },
        hello: Hello::default(),
        limits: DEFAULT_LIMITS,
        rpc: Arc::new(move || RpcConfig {
            access: Some(a.clone()),
            audit: Some(l.clone()),
            revocations: Some(list.clone()),
            ..RpcConfig::default()
        }),
        on_conn: None,
    };
    let addr = over::serve(service.clone(), cfg).await;
    Setup {
        access,
        audit,
        ended,
        service,
        addr,
    }
}

fn handshake<'a>(seed: &'a [u8; 32], remote: Option<&'a PeerId>) -> HandshakeConfig<'a> {
    HandshakeConfig {
        profile: Profile::Classic,
        app_key: "test",
        seed,
        remote,
        ephemeral: None,
        keys: None,
        kem_random: None,
        net: None,
    }
}

impl Setup {
    async fn dial(&self, tokens: &[TokenBundle]) -> RpcConn {
        let hello = Hello {
            manifest_hash: self.service.manifest_hash.clone(),
            token_refs: token_refs_of(tokens),
            ..Hello::default()
        };
        let own = RpcConfig {
            tokens: tokens.to_vec(),
            ..RpcConfig::default()
        };
        let sc = over::connect(&self.addr, &handshake(&S1, Some(&id(&S2))), &hello).await;
        serve_rpc(sc.unwrap(), Some(self.service.clone()), own)
    }

    fn drop_token(&self, t: &TokenBundle) {
        let key = PrivateKey::from_bytes(&ROOT, Algorithm::Ed25519).unwrap();
        let b = Biscuit::from(&t.token, key.public()).unwrap();
        let ids = &b.revocation_identifiers()[..1];
        revoke(&mut self.access.authorizer.lock().unwrap(), ids);
    }

    fn logged(&self, kind: &str) -> Vec<String> {
        let entries = audit_entries(&self.audit.lock().unwrap(), 0);
        let of_kind = entries.into_iter().filter(|e| e.kind == kind);
        of_kind.map(|e| e.detail).collect()
    }

    fn stopped(&self) -> Vec<String> {
        self.ended.lock().unwrap().clone()
    }
}

/// Opens a stream and takes its first item.
async fn running(c: &RpcConn, name: &str) -> Stream {
    let s = open_stream_name(c, name, vec![]).await.unwrap();
    assert_eq!(stream_recv(&s).await, Ok(Some(Value::Text("on".into()))));
    s
}

async fn end_of(s: &Stream) -> u64 {
    let r = tokio::time::timeout(Duration::from_secs(20), stream_recv(s)).await;
    r.expect("the stream goes on").unwrap_err().code
}

fn code(r: Result<Value, CallError>) -> u64 {
    r.err().map_or(0, |e| e.code)
}

async fn echo(c: &RpcConn, text: &str) -> Result<Value, CallError> {
    invoke_name(c, "echo", vec![Value::Text(text.into())]).await
}

/// It keeps a stream running only for a short time (8.8, RE8).
#[tokio::test]
async fn a_check_without_a_decision_ends_a_stream() {
    // a check without a decision takes twice as long as the limit
    let x = setup_limited(200, false, Duration::from_secs(2), HOUR).await;
    let one = token(&["watch"], now() + 30 * DAY);
    // the second token of this holder still counts, but its check never comes to an end
    let c = x.dial(&[one.clone(), slow_token()]).await;
    let s = running(&c, "watch").await;
    x.drop_token(&one);
    assert_eq!(end_of(&s).await, CODE_FORBIDDEN);
    assert_eq!(x.stopped(), ["watch"]);
    assert_eq!(x.logged("busy"), ["watch"]);
    assert!(x.logged("forbidden").is_empty());
}

#[test]
fn token_end_vectors() {
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../spec/vectors/token-end.json"
    );
    let v: serde_json::Value = serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
    let tokens = v["tokens"].as_array().unwrap();
    assert!(tokens.len() >= 12);
    let root_id = create_root(&ROOT, Profile::Classic).unwrap().root_id;
    for c in tokens {
        let hex = c["token"].as_str().unwrap();
        let bytes = (0..hex.len()).step_by(2);
        let token: Vec<u8> = bytes
            .map(|i| u8::from_str_radix(&hex[i..i + 2], 16).unwrap())
            .collect();
        assert_eq!(token_end_of(&token), c["end"].as_i64(), "{}", c["name"]);
        // what a revocation of it is given as `until` (8.8)
        let info = inspect_token(&token, &root_id).unwrap();
        assert_eq!(token_expiry(&info), c["until"].as_i64(), "{}", c["name"]);
    }
}

#[tokio::test]
async fn a_revocation_ends_a_running_stream() {
    let x = setup(false, Duration::from_secs(2), HOUR).await;
    let (one, two) = (
        token(&["watch"], now() + DAY),
        token(&["other"], now() + DAY),
    );
    let c = x.dial(&[one.clone(), two]).await;
    let (s, other) = (running(&c, "watch").await, running(&c, "other").await);
    x.drop_token(&one);
    assert_eq!(end_of(&s).await, CODE_FORBIDDEN);
    assert_eq!(x.stopped(), ["watch"], "its handler has stopped");
    assert_eq!(x.logged("forbidden"), ["watch"]);
    // the stream with the other token goes on
    let more = tokio::time::timeout(Duration::from_millis(150), stream_recv(&other)).await;
    assert!(more.is_err());
}

#[tokio::test]
async fn a_stream_ends_with_its_token() {
    let x = setup(false, Duration::from_secs(2), Duration::from_millis(50)).await;
    let end = now() + 2;
    let c = x.dial(&[token(&["watch"], end)]).await;
    let s = running(&c, "watch").await;
    assert_eq!(end_of(&s).await, CODE_FORBIDDEN);
    assert!((end..end + 2).contains(&now()), "at its end");
    // nothing is kept beyond the end (8.5, RE3)
    let facts = CallFacts {
        peer: &id(&S1).0,
        method: "watch",
        kind: KIND_OUTPUT as i64,
        args: &[],
        now: now(),
    };
    assert!(!authorize(&mut x.access.authorizer.lock().unwrap(), &facts).allow);
}

#[tokio::test]
async fn admission_ends_with_the_last_token() {
    let x = setup(false, Duration::from_secs(2), HOUR).await;
    let old = token(&["echo"], now() + DAY);
    let c = x.dial(std::slice::from_ref(&old)).await;
    describe(&c).await.unwrap();
    let hold = running(&c, "node.conn.hold").await;
    x.drop_token(&old);
    assert_eq!(code(describe(&c).await), CODE_FORBIDDEN);
    assert_eq!(code(echo(&c, "x").await), CODE_FORBIDDEN);
    assert_eq!(end_of(&hold).await, CODE_FORBIDDEN, "also without a right");
    assert_eq!(x.logged("rejected"), ["admission"], "written down once");
    let fresh = token(&["echo"], now() + 2 * DAY);
    present_tokens(&c, &[fresh]).await.unwrap();
    assert_eq!(echo(&c, "again").await, Ok(Value::Text("again".into())));
    describe(&c).await.unwrap();
}

/// RE10
#[tokio::test]
async fn a_token_that_holds_again_admits() {
    let x = setup(false, Duration::from_secs(2), HOUR).await;
    let c = x.dial(&[token(&["echo"], now() + 30 * DAY)]).await;
    assert_eq!(echo(&c, "a").await, Ok(Value::Text("a".into())));
    let root = create_root(&ROOT, Profile::Classic).unwrap().root_id;
    let scope = |max_days: Option<u16>| {
        let scope = RootScope {
            prefixes: vec!["".into()],
            groups: vec![],
            max_days,
        };
        set_root_scope(
            &mut x.access.authorizer.lock().unwrap(),
            &root,
            Some(&scope),
        );
    };
    scope(Some(7)); // as with a clock that is wrong: the token itself stays as it is
    // the first call after that is already the one that everybody may make (8.8)
    let args = vec![Value::Bytes(root.clone()), Value::Int(0)];
    let s = open_stream(&c, METHOD_REVOCATIONS, KIND_OUTPUT, args).await;
    assert_eq!(stream_result(&s.unwrap()).await, Ok(Value::Int(0)));
    assert_eq!(x.logged("rejected"), ["admission"]);
    assert_eq!(code(echo(&c, "b").await), CODE_FORBIDDEN);
    scope(None);
    assert_eq!(echo(&c, "c").await, Ok(Value::Text("c".into())));
    describe(&c).await.unwrap();
    scope(Some(7)); // and it can be lost again
    assert_eq!(code(echo(&c, "d").await), CODE_FORBIDDEN);
}

/// RE11
#[tokio::test]
async fn a_call_without_a_limit_ends_with_its_right() {
    let x = setup(false, Duration::from_secs(2), HOUR).await;
    let t = token(&["endless", "short"], now() + DAY);
    let c = x.dial(std::slice::from_ref(&t)).await;
    let drop_soon = async {
        tokio::time::sleep(Duration::from_millis(50)).await;
        x.drop_token(&t);
    };
    let (endless, short, _) = tokio::join!(
        invoke_name(&c, "endless", vec![]),
        invoke_name(&c, "short", vec![]),
        drop_soon
    );
    assert_eq!(code(endless), CODE_FORBIDDEN);
    assert_eq!(short, Ok(Value::Null), "with one it runs to its end");
    assert_eq!(x.stopped(), ["endless"]);
}

#[tokio::test]
async fn an_expired_token_admits_nobody() {
    let x = setup(false, Duration::from_millis(200), HOUR).await;
    let c = x.dial(&[token(&["echo"], now() - 5)]).await;
    assert_eq!(code(describe(&c).await), CODE_CONNECTION_LOST);
    // open: `$describe` as before, and a stream that needs no right goes on
    let y = setup(true, Duration::from_secs(2), Duration::from_millis(20)).await;
    let o = y.dial(&[]).await;
    describe(&o).await.unwrap();
    let _hold = running(&o, "node.conn.hold").await;
    tokio::time::sleep(Duration::from_millis(150)).await;
    assert!(y.stopped().is_empty());
}

#[test]
fn a_root_with_max_days_admits_only_with_a_token_that_ends_in_time() {
    let of = |days: i64| token(&["echo"], now() + days * DAY);
    // the holder shortens it itself: tomorrow it could do so again
    let mut short = of(20);
    let key = PrivateKey::from_bytes(&ROOT, Algorithm::Ed25519).unwrap();
    let check = format!("check if time($t), $t < {};", datalog_time(now() + 5 * DAY));
    let copy = Biscuit::from(&short.token, key.public()).unwrap();
    let copy = copy.append(BlockBuilder::new().code(check).unwrap());
    short.token = copy.unwrap().to_vec().unwrap();
    for (what, t, ok) in [
        ("5 days", of(5), true),
        ("20 days", of(20), false),
        ("20 days, a copy with 5", short, false),
    ] {
        let a = access(1000, false, HOUR, HOUR);
        let mut az = a.authorizer.lock().unwrap();
        let scope = RootScope {
            prefixes: vec![String::new()],
            groups: vec![],
            max_days: Some(7),
        };
        let root = root_id_from_seed(&ROOT, Profile::Classic);
        assert!(set_root_scope(&mut az, &root, Some(&scope)));
        assert_eq!(add_token(&mut az, &id(&S1).0, &t).code(), "ok");
        assert_eq!(token_admits(&az, &id(&S1).0, now()), ok, "{what}");
        let call = CallFacts {
            peer: &id(&S1).0,
            method: "echo",
            kind: 0,
            args: &[],
            now: now(),
        };
        assert_eq!(authorize(&mut az, &call).allow, ok, "{what}");
    }
}

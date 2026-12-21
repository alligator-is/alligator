//! Grenzen für Verbindungen (SPEC 9.2) und ein lauschender Knoten.

use crate::audit::{audit, now_ms};
use crate::hello::Hello;
use crate::identity::PeerId;
use crate::noise::HandshakeConfig;
use crate::rpc::{RpcConfig, RpcConn, Service, rpc_done, serve_rpc};
use crate::transport::{AcceptOptions, BoxStream, accept_hello_stream};
use std::collections::HashMap;
use std::net::{IpAddr, Ipv6Addr, SocketAddr};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::net::TcpListener;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Limits {
    /// Verbindungen insgesamt
    pub total: usize,
    /// Verbindungen pro Peer-ID
    pub per_peer: usize,
    /// Verbindungen pro IPv4-Adresse bzw. IPv6-/64
    pub per_ip: usize,
    /// gleichzeitig laufende Handshakes
    pub handshakes: usize,
    /// neue Handshakes pro IP und Sekunde
    pub handshake_rate: usize,
}

/// Empfehlungen aus SPEC 9.2.
pub const DEFAULT_LIMITS: Limits = Limits {
    total: 1024,
    per_peer: 4,
    per_ip: 16,
    handshakes: 64,
    handshake_rate: 10,
};

pub struct GateState {
    total: usize,
    handshakes: usize,
    per_ip: HashMap<Vec<u8>, usize>,
    per_peer: HashMap<PeerId, usize>,
    rate: HashMap<Vec<u8>, (Instant, usize)>,
}

pub struct Gate {
    pub limits: Limits,
    state: Mutex<GateState>,
}

#[derive(Debug)]
pub struct Admission {
    ip: Vec<u8>,
    peer: Option<PeerId>,
    handshake: bool,
    released: bool,
}

pub fn create_gate(limits: Limits) -> Gate {
    Gate {
        limits,
        state: Mutex::new(GateState {
            total: 0,
            handshakes: 0,
            per_ip: HashMap::new(),
            per_peer: HashMap::new(),
            rate: HashMap::new(),
        }),
    }
}

/// IPv4-Adresse bzw. /64-Präfix einer IPv6-Adresse.
pub fn ip_key(ip: IpAddr) -> Vec<u8> {
    match ip {
        IpAddr::V4(v4) => v4.octets().to_vec(),
        IpAddr::V6(v6) => match v6.to_ipv4_mapped() {
            Some(v4) => v4.octets().to_vec(),
            None => v6.octets()[..8].to_vec(),
        },
    }
}

/// Vor dem Handshake: insgesamt, pro IP, laufende Handshakes, Rate pro IP. `None` = sofort
/// schließen. Der lokale Transport (11.1) kommt mit der Adresse `::`: Für ihn gelten nur
/// `total` und `handshakes`, nicht die Grenzen pro IP (9.2).
pub fn admit_conn(g: &Gate, ip: IpAddr, now: Instant) -> Option<Admission> {
    let mut st = g.state.lock().unwrap();
    if ip.is_unspecified() {
        if st.total >= g.limits.total || st.handshakes >= g.limits.handshakes {
            return None;
        }
        st.total += 1;
        st.handshakes += 1;
        return Some(Admission {
            ip: Vec::new(),
            peer: None,
            handshake: true,
            released: false,
        });
    }
    let key = ip_key(ip);
    let second = Duration::from_secs(1);
    if st.rate.len() > 10_000 {
        st.rate
            .retain(|_, (start, _)| now.duration_since(*start) < second);
    }
    let w = st.rate.entry(key.clone()).or_insert((now, 0));
    if now.duration_since(w.0) >= second {
        *w = (now, 0);
    }
    let rate_full = w.1 >= g.limits.handshake_rate;
    let l = g.limits;
    if st.total >= l.total
        || st.per_ip.get(&key).copied().unwrap_or(0) >= l.per_ip
        || st.handshakes >= l.handshakes
        || rate_full
    {
        return None;
    }
    st.rate.get_mut(&key).unwrap().1 += 1;
    st.total += 1;
    st.handshakes += 1;
    *st.per_ip.entry(key.clone()).or_insert(0) += 1;
    Some(Admission {
        ip: key,
        peer: None,
        handshake: true,
        released: false,
    })
}

/// Welche Grenze `admit_conn` greifen ließ (für das Audit-Log, 9.3): total, handshakes,
/// ip oder rate.
pub fn reject_reason(g: &Gate, ip: IpAddr) -> &'static str {
    let st = g.state.lock().unwrap();
    let l = g.limits;
    if st.total >= l.total {
        "total"
    } else if st.handshakes >= l.handshakes {
        "handshakes"
    } else if st.per_ip.get(&ip_key(ip)).copied().unwrap_or(0) >= l.per_ip {
        "ip"
    } else {
        "rate"
    }
}

/// Nach dem HELLO: Grenze pro Peer-ID. false = Handshake still scheitern lassen.
pub fn admit_peer(g: &Gate, a: &mut Admission, peer: &PeerId) -> bool {
    let mut st = g.state.lock().unwrap();
    let n = st.per_peer.entry(peer.clone()).or_insert(0);
    if *n >= g.limits.per_peer {
        return false;
    }
    *n += 1;
    a.peer = Some(peer.clone());
    true
}

pub fn handshake_done(g: &Gate, a: &mut Admission) {
    if a.handshake {
        a.handshake = false;
        g.state.lock().unwrap().handshakes -= 1;
    }
}

/// Gibt eine Verbindung frei (auch nach gescheitertem Handshake).
pub fn release_conn(g: &Gate, a: &mut Admission) {
    if a.released {
        return;
    }
    handshake_done(g, a);
    a.released = true;
    let mut st = g.state.lock().unwrap();
    st.total -= 1;
    if let Some(n) = st.per_ip.get_mut(&a.ip) {
        *n -= 1;
        if *n == 0 {
            st.per_ip.remove(&a.ip);
        }
    }
    if let Some(p) = &a.peer
        && let Some(n) = st.per_peer.get_mut(p)
    {
        *n -= 1;
        if *n == 0 {
            st.per_peer.remove(p);
        }
    }
}

pub struct NodeConfig {
    pub handshake: HandshakeConfig<'static>,
    pub accept: AcceptOptions,
    /// features und token-refs; manifest-hash kommt aus dem Dienst.
    pub hello: Hello,
    pub limits: Limits,
    /// Erzeugt die Einstellungen jeder Verbindung.
    pub rpc: Arc<dyn Fn() -> RpcConfig + Send + Sync>,
    /// Wird für jede fertige Verbindung aufgerufen (optional).
    pub on_conn: Option<Arc<dyn Fn(RpcConn) + Send + Sync>>,
}

/// Nimmt Verbindungen an, wendet die Grenzen aus 9.2 an, tauscht HELLOs aus und startet
/// die Aufrufschicht. Läuft, bis der Task abgebrochen wird.
pub async fn serve_listener(ln: TcpListener, service: Arc<Service>, cfg: NodeConfig) {
    let node = start_node(service, cfg);
    loop {
        let Ok((stream, addr)) = ln.accept().await else {
            tokio::time::sleep(Duration::from_millis(10)).await;
            continue;
        };
        stream.set_nodelay(true).ok();
        serve_conn(&node, Box::new(stream), Some(addr));
    }
}

/// Was alle Verbindungen eines Listeners teilen: Grenzen, Einstellungen, eigenes HELLO.
#[derive(Clone)]
pub struct NodeShared {
    gate: Arc<Gate>,
    cfg: Arc<NodeConfig>,
    local: Arc<Hello>,
    service: Arc<Service>,
}

/// Bereitet einen Listener vor (für `serve_conn`).
pub fn start_node(service: Arc<Service>, cfg: NodeConfig) -> NodeShared {
    let mut local = cfg.hello.clone();
    local.manifest_hash = service.manifest_hash.clone();
    NodeShared {
        gate: Arc::new(create_gate(cfg.limits)),
        cfg: Arc::new(cfg),
        local: Arc::new(local),
        service,
    }
}

/// Schlüssel der Grenzen pro IP für den lokalen Transport: `::` kommt über TCP nie vor.
const LOCAL_IP: IpAddr = IpAddr::V6(Ipv6Addr::UNSPECIFIED);

/// Eine angenommene Verbindung: Grenzen aus 9.2, HELLOs, Aufrufschicht. `addr` ist `None`
/// beim lokalen Transport (keine IP im Audit-Log).
pub fn serve_conn(node: &NodeShared, stream: BoxStream, addr: Option<SocketAddr>) {
    let NodeShared {
        gate: g,
        cfg,
        local,
        service,
    } = node.clone();
    let ip = addr.map_or(LOCAL_IP, |a| a.ip());
    let ip_text = addr.map(|a| a.ip().to_string());
    let log = (cfg.rpc)().audit;
    let Some(mut a) = admit_conn(&g, ip, Instant::now()) else {
        if let Some(l) = &log {
            audit(
                &mut l.lock().unwrap(),
                "rejected",
                None,
                ip_text.as_deref(),
                reject_reason(&g, ip),
                now_ms(),
            );
        }
        drop(stream);
        return;
    };
    tokio::spawn(async move {
        let adm = Arc::new(Mutex::new(Admission {
            ip: a.ip.clone(),
            peer: None,
            handshake: true,
            released: true, // nur Träger für die Peer-ID; gezählt wird über `a`
        }));
        let adm2 = adm.clone();
        let g2 = g.clone();
        let r = accept_hello_stream(
            stream,
            addr,
            &cfg.handshake,
            &cfg.accept,
            &local,
            move |h| {
                let peer = h.peer_id.as_ref().ok_or(())?;
                let mut x = adm2.lock().unwrap();
                if admit_peer(&g2, &mut x, peer) {
                    Ok(())
                } else {
                    if let Some(l) = &log {
                        audit(
                            &mut l.lock().unwrap(),
                            "rejected",
                            Some(&peer.0),
                            ip_text.as_deref(),
                            "peer",
                            now_ms(),
                        );
                    }
                    Err(())
                }
            },
        )
        .await;
        a.peer = adm.lock().unwrap().peer.clone();
        handshake_done(&g, &mut a);
        let Ok(sc) = r else {
            release_conn(&g, &mut a);
            return;
        };
        let c = serve_rpc(sc, Some(service), (cfg.rpc)());
        if let Some(f) = &cfg.on_conn {
            f(c.clone());
        }
        rpc_done(&c).await;
        release_conn(&g, &mut a);
    });
}

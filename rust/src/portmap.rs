//! Port mapping (SPEC 12.2, PLANUNG 67 step 4b.6, D7): with `"portMapping": true` the node asks
//! the router per UPnP-IGD for a TCP forwarding of its own port (external port = own port,
//! 1 h, renewed after 30 min, deleted at the end), with QUIC or the own DHT also for one of the UDP
//! port (PLANUNG QU4i, DU11). The external addresses for TCP and QUIC become candidates for the
//! reachability check (E2); they are published only after the dialbacks.

use igd_next::aio::Gateway;
use igd_next::aio::tokio::{Tokio, search_gateway};
use igd_next::{AddPortError, PortMappingProtocol, RequestError, SearchError, SearchOptions};
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::task::JoinSet;
use tokio::time::{Instant, sleep_until, timeout, timeout_at};

use crate::lookup::{SCOPE_LAN, SCOPE_PUBLIC, addr_scope};
use crate::multiaddr::parse_multiaddr;
use crate::nat::socket_multiaddr;
use crate::quic_dial::quic_multiaddr;

/// Lifetime of a forwarding (D7).
pub const PORT_MAP_LEASE: Duration = Duration::from_secs(3600);
/// Renew after this long.
pub const PORT_MAP_RENEW: Duration = Duration::from_secs(1800);
/// After a failure (no gateway, refused) try again after this long.
pub const PORT_MAP_RETRY: Duration = Duration::from_secs(300);
/// Deadline for discovery and one request.
pub const PORT_MAP_TIMEOUT: Duration = Duration::from_secs(5);
/// The search goes out this often (UDP may lose it), as in Go and TS.
const SEARCHES: u32 = 3;
/// Each search this long after the one before.
const SEARCH_AGAIN: Duration = Duration::from_secs(1);

/// A port to forward.
type Port = (PortMappingProtocol, u16);

/// The external addresses of the forwardings for TCP and QUIC (binary multiaddrs) and the gateway
/// that holds them.
#[derive(Default)]
pub struct PortMapper {
    addrs: Mutex<Vec<Vec<u8>>>,
    /// To delete at the end: the last gateway asked and the ports it may forward.
    held: Mutex<Option<(Gateway<Tokio>, Vec<Port>)>>,
    test: PortMapTest,
}

/// For tests: another place to search (a gateway on loopback) and shorter times.
#[derive(Default)]
struct PortMapTest {
    search: Option<SocketAddr>,
    renew: Option<Duration>,
    retry: Option<Duration>,
    deadline: Option<Duration>,
}

impl PortMapper {
    /// The external addresses of the current forwardings for TCP and QUIC as binary multiaddrs;
    /// empty without a forwarding.
    pub fn mapped(&self) -> Vec<Vec<u8>> {
        self.addrs.lock().unwrap().clone()
    }
}

/// Deletes the forwardings (at the end of the node, D7); at most `PORT_MAP_TIMEOUT` in all.
pub async fn port_map_release(m: &PortMapper) {
    let held = m.held.lock().unwrap().take();
    m.addrs.lock().unwrap().clear();
    let Some((g, ports)) = held else {
        return;
    };
    let _ = timeout(deadline(m), async {
        for (protocol, port) in ports {
            let _ = g.remove_port(protocol, port).await;
        }
    })
    .await;
}

fn deadline(m: &PortMapper) -> Duration {
    m.test.deadline.unwrap_or(PORT_MAP_TIMEOUT)
}

/// Own IP towards the gateway: a UDP socket "connected" to it sends nothing.
fn local_ip(gw: SocketAddr) -> Option<IpAddr> {
    let s = std::net::UdpSocket::bind(if gw.is_ipv4() { "0.0.0.0:0" } else { "[::]:0" }).ok()?;
    s.connect(gw).ok()?;
    Some(s.local_addr().ok()?.ip())
}

/// Searches a gateway for at most `deadline`. `igd-next` sends a search only once, so up to three
/// run side by side (an answer may take seconds); the first gateway found ends the others.
async fn find_gateway(m: &PortMapper) -> Option<Gateway<Tokio>> {
    let end = Instant::now() + deadline(m);
    let mut running = JoinSet::new();
    for n in 1..=SEARCHES {
        let left = end.saturating_duration_since(Instant::now());
        if left.is_zero() {
            break;
        }
        running.spawn(search_gateway(search_options(m, left)));
        let next = if n < SEARCHES {
            end.min(Instant::now() + SEARCH_AGAIN)
        } else {
            end
        };
        match timeout_at(next, first_found(&mut running, m.test.search.is_some())).await {
            Ok(Some(g)) => return Some(g),
            // all failed at once, e.g. without a network
            Ok(None) if n < SEARCHES => sleep_until(next).await,
            _ => {}
        }
    }
    None
}

/// The first gateway that one of the searches finds; `None` when all have ended without one. The router of a
/// home has a private or link-local address; nobody else is asked for a port (RL8). `test`: over loopback.
async fn first_found(
    running: &mut JoinSet<Result<Gateway<Tokio>, SearchError>>,
    test: bool,
) -> Option<Gateway<Tokio>> {
    while let Some(r) = running.join_next().await {
        if let Ok(Ok(g)) = r
            && at_home(g.addr.ip(), test)
        {
            return Some(g);
        }
    }
    None
}

fn at_home(ip: IpAddr, test: bool) -> bool {
    match ip.to_canonical() {
        IpAddr::V4(ip) => ip.is_private() || ip.is_link_local() || test && ip.is_loopback(),
        IpAddr::V6(_) => false, // the search runs over IPv4
    }
}

fn search_options(m: &PortMapper, left: Duration) -> SearchOptions {
    let mut opts = SearchOptions::default();
    opts.timeout = Some(left);
    opts.single_search_timeout = Some(left);
    if let Some(at) = m.test.search {
        opts.bind_addr = SocketAddr::new(at.ip(), 0);
        opts.broadcast_address = at;
        opts.allowed_gateway_ips = vec![at.ip()];
    }
    opts
}

/// The gateway answered, but did not make the forwarding: the port may belong to another
/// machine. Without a readable answer it may have made it.
fn refused(e: &AddPortError) -> bool {
    match e {
        AddPortError::RequestError(RequestError::InvalidResponse(text)) => text.contains("Fault"), // an error without a description
        AddPortError::RequestError(e) => matches!(
            e,
            RequestError::ErrorCode(..) | RequestError::UnsupportedAction(_)
        ),
        _ => true,
    }
}

/// The external address, if it can be one: not `0.0.0.0` (no connection), loopback, multicast or
/// IPv6, which no forwarding of IPv4 has.
fn external_ip(ip: IpAddr) -> Option<Ipv4Addr> {
    let IpAddr::V4(ip) = ip.to_canonical() else {
        return None;
    };
    let a = parse_multiaddr(&format!("/ip4/{ip}")).ok()?;
    [SCOPE_PUBLIC, SCOPE_LAN]
        .contains(&addr_scope(&a))
        .then_some(ip)
}

/// Notes that the gateway may forward the port, or that it does not.
fn set_held(m: &PortMapper, port: Port, on: bool) {
    if let Some((_, ports)) = m.held.lock().unwrap().as_mut() {
        ports.retain(|&p| p != port);
        if on {
            ports.push(port);
        }
    }
}

/// Asks for a forwarding of each port; returns the external addresses (of UDP ports only those in
/// `quic`) and whether any port was forwarded. A port is held before the request, because the task
/// may be aborted in the middle of it, and stays so unless the gateway refused it.
async fn map_once(
    m: &PortMapper,
    g: &Gateway<Tokio>,
    ports: &[Port],
    quic: &[u16],
) -> (Vec<Vec<u8>>, bool) {
    let Some(local) = local_ip(g.addr) else {
        return (Vec::new(), false);
    };
    let ext = match timeout(deadline(m), g.get_external_ip()).await {
        Ok(Ok(ip)) => external_ip(ip),
        _ => None,
    };
    let (mut out, mut forwarded) = (Vec::new(), false);
    for &p in ports {
        set_held(m, p, true);
        let added = timeout(
            deadline(m),
            g.add_port(
                p.0,
                p.1,
                SocketAddr::new(local, p.1),
                PORT_MAP_LEASE.as_secs() as u32,
                "alligator",
            ),
        )
        .await;
        match added {
            Ok(Ok(())) => {
                forwarded |= ext.is_some();
                let Some(ip) = ext else { continue };
                let at = SocketAddr::new(ip.into(), p.1);
                if p.0 == PortMappingProtocol::TCP {
                    out.push(socket_multiaddr(&at));
                } else if quic.contains(&p.1) {
                    out.push(quic_multiaddr(&at));
                }
            }
            Ok(Err(e)) if refused(&e) => set_held(m, p, false),
            _ => {}
        }
    }
    (out, forwarded)
}

/// Keeps the forwardings of the ports for TCP, for QUIC and for the DHT while the task runs;
/// `port_map_release` deletes them. QUIC and the DHT may share a port.
pub async fn port_map_loop(m: Arc<PortMapper>, tcp: Vec<u16>, quic: Vec<u16>, dht: Vec<u16>) {
    let tcp = tcp.into_iter().map(|p| (PortMappingProtocol::TCP, p));
    let mut ports: Vec<Port> = tcp.collect();
    for p in quic.iter().chain(&dht) {
        let udp = (PortMappingProtocol::UDP, *p);
        if !ports.contains(&udp) {
            ports.push(udp);
        }
    }
    let mut gw: Option<Gateway<Tokio>> = None;
    loop {
        let mut wait = m.test.retry.unwrap_or(PORT_MAP_RETRY);
        if gw.is_none() {
            gw = find_gateway(&m).await;
            if let Some(g) = &gw {
                // found again: what it forwards stays; another gateway: the old one lets it run out
                let mut held = m.held.lock().unwrap();
                if held.as_ref().is_none_or(|(old, _)| old != g) {
                    *held = Some((g.clone(), Vec::new()));
                }
            }
        }
        if let Some(g) = &gw {
            let (addrs, forwarded) = map_once(&m, g, &ports, &quic).await;
            if forwarded {
                wait = m.test.renew.unwrap_or(PORT_MAP_RENEW);
            } else {
                gw = None; // look again next time
            }
            *m.addrs.lock().unwrap() = addrs;
        }
        tokio::time::sleep(wait).await;
    }
}

// Same cases as in js/src/portmap.test.ts and go/portmap_test.go, except what igd-next checks
// itself: a fake gateway on 127.0.0.1; the search goes there instead of to the multicast group,
// so the router of this machine is never asked.
#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::Instant;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::{TcpListener, TcpStream, UdpSocket};
    use tokio::task::JoinHandle;

    const SERVICE: &str = "urn:schemas-upnp-org:service:WANIPConnection:1";
    const EXTERNAL: &str = "203.0.113.2";

    // RL8: only a router of the own network is asked for a port.
    #[test]
    fn routers_at_home() {
        let is = |ip: &str, test| at_home(ip.parse().unwrap(), test);
        for ip in [
            "192.168.1.1",
            "10.0.0.1",
            "172.16.0.1",
            "169.254.3.4",
            "::ffff:10.0.0.1",
        ] {
            assert!(is(ip, false), "{ip}");
        }
        for ip in [
            "203.0.113.2",
            "8.8.8.8",
            "127.0.0.1",
            "172.32.0.1",
            "fd00::1",
        ] {
            assert!(!is(ip, false), "{ip}");
        }
        assert!(is("127.0.0.1", true) && !is("203.0.113.2", true));
    }

    /// What the gateway answers to an action for a port.
    enum Answer {
        Done,
        Body(u16, String),
        Silent,
    }

    type AnswerFn = dyn Fn(&str, u16) -> Answer + Send + Sync;

    struct FakeIgd {
        external: &'static str,
        answer: Box<AnswerFn>,
        /// Datagrams of searches; `igd-next` sends three per search, one for each target.
        searched: AtomicUsize,
        /// Requests in order: action and body, for the description `GET`.
        seen: Mutex<Vec<(String, String)>>,
    }

    fn field(body: &str, name: &str) -> String {
        let rest = body.split_once(&format!("<{name}>")).map_or("", |x| x.1);
        rest.split('<').next().unwrap_or("").to_string()
    }

    /// The ports of the requests of one kind.
    fn ports_of(g: &FakeIgd, action: &str) -> Vec<String> {
        let seen = g.seen.lock().unwrap();
        let of = seen.iter().filter(|(a, _)| a == action);
        of.map(|(_, body)| field(body, "NewExternalPort")).collect()
    }

    fn envelope(body: &str) -> String {
        format!(
            r#"<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body>{body}</s:Body></s:Envelope>"#
        )
    }

    fn fault(code: u16, more: &str) -> String {
        envelope(&format!(
            "<s:Fault><faultcode>s:Client</faultcode><detail><UPnPError><errorCode>{code}</errorCode>{more}</UPnPError></detail></s:Fault>"
        ))
    }

    fn description() -> String {
        format!(
            r#"<root xmlns="urn:schemas-upnp-org:device-1-0"><device><deviceType>urn:schemas-upnp-org:device:InternetGatewayDevice:1</deviceType><serviceList><service><serviceType>{SERVICE}</serviceType><SCPDURL>/scpd.xml</SCPDURL><controlURL>/ctl</controlURL></service></serviceList></device></root>"#
        )
    }

    fn scpd() -> String {
        let action = |name: &str, args: &[&str]| {
            let arg = |a: &&str| {
                format!("<argument><name>{a}</name><direction>in</direction></argument>")
            };
            let args: String = args.iter().map(arg).collect();
            format!("<action><name>{name}</name><argumentList>{args}</argumentList></action>")
        };
        let key = ["NewRemoteHost", "NewExternalPort", "NewProtocol"];
        let rest = [
            "NewInternalPort",
            "NewInternalClient",
            "NewEnabled",
            "NewPortMappingDescription",
            "NewLeaseDuration",
        ];
        format!(
            r#"<scpd xmlns="urn:schemas-upnp-org:service-1-0"><actionList>{}{}</actionList></scpd>"#,
            action("AddPortMapping", &[&key[..], &rest[..]].concat()),
            action("DeletePortMapping", &key)
        )
    }

    async fn serve(g: Arc<FakeIgd>, mut c: TcpStream) {
        let mut buf = Vec::new();
        let (head, body) = loop {
            if c.read_buf(&mut buf).await.unwrap_or(0) == 0 {
                return;
            }
            let text = String::from_utf8_lossy(&buf).to_string();
            let Some((head, body)) = text.split_once("\r\n\r\n") else {
                continue;
            };
            let head = head.to_ascii_lowercase();
            let len = head.split("content-length: ").nth(1);
            let len = len.map_or(0, |l| l.lines().next().unwrap().parse().unwrap());
            if body.len() >= len {
                break (text.clone(), body.to_string());
            }
        };
        let (status, text) = if head.starts_with("GET /scpd.xml") {
            (200, scpd())
        } else if head.starts_with("GET") {
            g.seen.lock().unwrap().push(("GET".into(), String::new()));
            (200, description())
        } else {
            let action = head.split_once(&format!("{SERVICE}#")).unwrap().1;
            let action = action.split('"').next().unwrap().to_string();
            let port = field(&body, "NewExternalPort").parse().unwrap_or(0);
            g.seen.lock().unwrap().push((action.clone(), body));
            match (g.answer)(&action, port) {
                Answer::Silent => return std::future::pending().await,
                Answer::Body(status, text) => (status, text),
                Answer::Done => {
                    let ip = format!(
                        "<NewExternalIPAddress>{}</NewExternalIPAddress>",
                        g.external
                    );
                    (
                        200,
                        envelope(&format!(
                            r#"<u:{action}Response xmlns:u="{SERVICE}">{ip}</u:{action}Response>"#
                        )),
                    )
                }
            }
        };
        let head = format!(
            "HTTP/1.1 {status} X\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            text.len()
        );
        let _ = c.write_all((head + &text).as_bytes()).await;
    }

    /// A fake gateway and a mapper that searches there.
    async fn start_igd(
        external: &'static str,
        answer: impl Fn(&str, u16) -> Answer + Send + Sync + 'static,
    ) -> (Arc<FakeIgd>, PortMapper) {
        start_igd_after(0, external, answer).await
    }

    /// The same, but the first `lost` datagrams of a search get no answer.
    async fn start_igd_after(
        lost: usize,
        external: &'static str,
        answer: impl Fn(&str, u16) -> Answer + Send + Sync + 'static,
    ) -> (Arc<FakeIgd>, PortMapper) {
        let g = Arc::new(FakeIgd {
            external,
            answer: Box::new(answer),
            searched: AtomicUsize::new(0),
            seen: Mutex::default(),
        });
        let tcp = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let udp = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let at = tcp.local_addr().unwrap();
        let mut m = PortMapper::default();
        m.test.search = Some(udp.local_addr().unwrap());
        let served = g.clone();
        tokio::spawn(async move {
            while let Ok((c, _)) = tcp.accept().await {
                tokio::spawn(serve(served.clone(), c));
            }
        });
        let searched = g.clone();
        tokio::spawn(async move {
            let mut buf = [0; 2048];
            loop {
                // under Windows an answer to a closed search is an error here
                if let Ok((_, from)) = udp.recv_from(&mut buf).await {
                    if searched.searched.fetch_add(1, Ordering::Relaxed) < lost {
                        continue;
                    }
                    let found =
                        format!("HTTP/1.1 200 OK\r\nLOCATION: http://{at}/desc.xml\r\n\r\n");
                    let _ = udp.send_to(found.as_bytes(), from).await;
                }
            }
        });
        (g, m)
    }

    fn start(m: PortMapper, ports: &[u16]) -> (Arc<PortMapper>, JoinHandle<()>) {
        start_with(m, ports, &[], &[])
    }

    fn start_with(
        m: PortMapper,
        tcp: &[u16],
        quic: &[u16],
        dht: &[u16],
    ) -> (Arc<PortMapper>, JoinHandle<()>) {
        let m = Arc::new(m);
        let task = port_map_loop(m.clone(), tcp.to_vec(), quic.to_vec(), dht.to_vec());
        (m, tokio::spawn(task))
    }

    /// Like `stop_node`: ends the task, then deletes the forwardings.
    async fn stop(m: &PortMapper, task: JoinHandle<()>) {
        task.abort();
        port_map_release(m).await;
    }

    async fn until(what: &str, ok: impl Fn() -> bool) {
        let t0 = Instant::now();
        while !ok() {
            assert!(
                t0.elapsed() < Duration::from_secs(10),
                "not in time: {what}"
            );
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }

    fn texts(m: &PortMapper) -> Vec<String> {
        let mapped = m.mapped();
        let text = |a: &Vec<u8>| crate::multiaddr::multiaddr_text(a).unwrap();
        mapped.iter().map(text).collect()
    }

    #[tokio::test]
    async fn maps_and_deletes() {
        let (g, m) = start_igd(EXTERNAL, |_, _| Answer::Done).await;
        let (m, task) = start(m, &[4100, 4101]);
        until("mapped", || m.mapped().len() == 2).await;
        assert_eq!(
            texts(&m),
            ["/ip4/203.0.113.2/tcp/4100", "/ip4/203.0.113.2/tcp/4101"]
        );
        assert_eq!(ports_of(&g, "AddPortMapping"), ["4100", "4101"]);
        let body = g.seen.lock().unwrap()[2].1.clone();
        for (name, value) in [
            ("NewProtocol", "TCP"),
            ("NewInternalPort", "4100"),
            ("NewInternalClient", "127.0.0.1"),
            ("NewLeaseDuration", "3600"),
        ] {
            assert_eq!(field(&body, name), value, "{name}");
        }
        assert!(ports_of(&g, "DeletePortMapping").is_empty());
        stop(&m, task).await;
        assert!(m.mapped().is_empty());
        assert_eq!(ports_of(&g, "DeletePortMapping"), ["4100", "4101"]);
        port_map_release(&m).await; // nothing left
        assert_eq!(ports_of(&g, "DeletePortMapping").len(), 2);
    }

    /// The UDP port of the DHT is forwarded too, but is no address of the node (DU11).
    #[tokio::test]
    async fn a_lost_search_goes_out_again() {
        let (g, m) = start_igd_after(6, EXTERNAL, |_, _| Answer::Done).await;
        let (m, task) = start(m, &[4100]);
        until("mapped", || m.mapped().len() == 1).await;
        assert_eq!(g.searched.load(Ordering::Relaxed), 9, "three searches");
        stop(&m, task).await;

        // no answer at all: three searches, not more, and no address
        let (g, mut m) = start_igd_after(usize::MAX, EXTERNAL, |_, _| Answer::Done).await;
        m.test.deadline = Some(Duration::from_millis(3500));
        let t0 = Instant::now();
        assert!(find_gateway(&m).await.is_none());
        assert_eq!(g.searched.load(Ordering::Relaxed), 9);
        assert!(t0.elapsed() < Duration::from_secs(5), "{:?}", t0.elapsed());
    }

    #[tokio::test]
    async fn udp_port_of_the_dht() {
        let kinds = |g: &FakeIgd, action: &str| -> Vec<String> {
            let seen = g.seen.lock().unwrap();
            let of = seen.iter().filter(|(a, _)| a == action);
            let text = |b: &str| {
                let of = |name| field(b, name);
                format!("{} {}", of("NewProtocol"), of("NewExternalPort"))
            };
            of.map(|(_, body)| text(body)).collect()
        };
        let (g, m) = start_igd(EXTERNAL, |_, _| Answer::Done).await;
        let (m, task) = start_with(m, &[4100], &[], &[4100]);
        until("mapped", || !m.mapped().is_empty()).await;
        assert_eq!(kinds(&g, "AddPortMapping"), ["TCP 4100", "UDP 4100"]);
        assert_eq!(texts(&m), ["/ip4/203.0.113.2/tcp/4100"]);
        stop(&m, task).await;
        assert_eq!(kinds(&g, "DeletePortMapping"), ["TCP 4100", "UDP 4100"]);

        // only UDP: forwarded once, not again and again as after a failure
        let (g, mut m) = start_igd(EXTERNAL, |_, _| Answer::Done).await;
        m.test.retry = Some(Duration::from_millis(20));
        let (m, task) = start_with(m, &[], &[], &[4101]);
        until("mapped", || kinds(&g, "AddPortMapping").len() == 1).await;
        tokio::time::sleep(Duration::from_millis(150)).await;
        assert_eq!(kinds(&g, "AddPortMapping"), ["UDP 4101"]);
        stop(&m, task).await;
    }

    /// The router also forwards the port for QUIC, once if the DHT has the same (QU4i).
    #[tokio::test]
    async fn udp_port_of_quic() {
        let (g, m) = start_igd(EXTERNAL, |_, _| Answer::Done).await;
        let (m, task) = start_with(m, &[4100], &[4100, 4200], &[4100, 4300]);
        until("mapped", || m.mapped().len() == 3).await;
        assert_eq!(
            texts(&m),
            [
                "/ip4/203.0.113.2/tcp/4100",
                "/ip4/203.0.113.2/udp/4100/quic-v1",
                "/ip4/203.0.113.2/udp/4200/quic-v1"
            ]
        );
        let all = ["4100", "4100", "4200", "4300"];
        assert_eq!(ports_of(&g, "AddPortMapping"), all);
        stop(&m, task).await;
        assert_eq!(ports_of(&g, "DeletePortMapping"), all);
    }

    #[tokio::test]
    async fn renews_without_a_new_search() {
        let (g, mut m) = start_igd("::ffff:203.0.113.9", |_, _| Answer::Done).await;
        m.test.renew = Some(Duration::from_millis(20));
        let (m, task) = start(m, &[4100]);
        until("three rounds", || ports_of(&g, "AddPortMapping").len() >= 3).await;
        assert_eq!(texts(&m), ["/ip4/203.0.113.9/tcp/4100"]);
        assert_eq!(ports_of(&g, "GET").len(), 1);
        stop(&m, task).await;
        assert_eq!(ports_of(&g, "DeletePortMapping"), ["4100"]);
    }

    /// 4100 belongs to another machine: deleting it would take its forwarding away.
    #[tokio::test]
    async fn refused_ports_are_not_deleted() {
        let told = "<errorDescription>No</errorDescription>";
        for (status, body) in [
            (500, fault(718, told)),
            (500, fault(501, told)),
            (200, fault(718, told)),
            (500, fault(718, "")),
        ] {
            let answer = body.clone();
            let (g, m) = start_igd(EXTERNAL, move |action, port| match (action, port) {
                ("AddPortMapping", 4100) => Answer::Body(status, answer.clone()),
                _ => Answer::Done,
            })
            .await;
            let (m, task) = start(m, &[4100, 4101]);
            until("one of two", || m.mapped().len() == 1).await;
            assert_eq!(texts(&m), ["/ip4/203.0.113.2/tcp/4101"], "{body}");
            stop(&m, task).await;
            assert_eq!(ports_of(&g, "DeletePortMapping"), ["4101"], "{body}");
        }
    }

    #[tokio::test]
    async fn without_external_address_still_deleted() {
        for external in [
            "0.0.0.0",
            "127.0.0.1",
            "224.0.0.1",
            "255.255.255.255",
            "::ffff:0.0.0.0",
            "2001:db8::1",
            "router.example",
            "",
        ] {
            let (g, mut m) = start_igd(external, |_, _| Answer::Done).await;
            m.test.retry = Some(Duration::from_millis(20));
            let (m, task) = start(m, &[4100]);
            // it looks for a gateway again and finds the same one
            until("second round", || {
                ports_of(&g, "AddPortMapping").len() >= 2 && ports_of(&g, "GET").len() >= 2
            })
            .await;
            assert!(m.mapped().is_empty(), "{external}");
            stop(&m, task).await;
            assert_eq!(ports_of(&g, "DeletePortMapping"), ["4100"], "{external}");
        }
    }

    /// Found again, it is still known what the gateway forwards, also before it is asked again.
    #[tokio::test]
    async fn found_again_still_deleted() {
        let asked = Mutex::new(0);
        let (g, mut m) = start_igd("0.0.0.0", move |action, _| {
            let mut n = asked.lock().unwrap();
            *n += u32::from(action == "GetExternalIPAddress");
            if *n == 2 {
                Answer::Silent
            } else {
                Answer::Done
            }
        })
        .await;
        m.test.retry = Some(Duration::from_millis(20));
        let (m, task) = start(m, &[4100, 4101]);
        until("asked again", || {
            ports_of(&g, "GetExternalIPAddress").len() == 2
        })
        .await;
        task.abort();
        let held = m.held.lock().unwrap().as_ref().map(|(_, p)| p.clone());
        let tcp = |p| (PortMappingProtocol::TCP, p);
        assert_eq!(held, Some(vec![tcp(4100), tcp(4101)]));
        assert_eq!(ports_of(&g, "AddPortMapping").len(), 2);
    }

    #[tokio::test]
    async fn unanswered_ports_are_deleted() {
        let silent = |action: &str, _| match action {
            "AddPortMapping" => Answer::Silent,
            _ => Answer::Done,
        };
        let (g, mut m) = start_igd(EXTERNAL, silent).await;
        m.test.deadline = Some(Duration::from_millis(700));
        let (m, task) = start(m, &[4100, 4101]);
        until("both asked", || ports_of(&g, "AddPortMapping").len() == 2).await;
        tokio::time::sleep(Duration::from_millis(800)).await;
        assert!(m.mapped().is_empty());
        stop(&m, task).await;
        assert_eq!(ports_of(&g, "DeletePortMapping"), ["4100", "4101"]);

        // the same when the end comes in the middle of the request; the next port was not asked for
        let (g, m) = start_igd(EXTERNAL, silent).await;
        let (m, task) = start(m, &[4100, 4101]);
        until("asked", || ports_of(&g, "AddPortMapping").len() == 1).await;
        stop(&m, task).await;
        assert_eq!(ports_of(&g, "DeletePortMapping"), ["4100"]);
    }

    #[tokio::test]
    async fn one_deadline_for_all_deletions() {
        let (_, mut m) = start_igd(EXTERNAL, |action, _| match action {
            "DeletePortMapping" => Answer::Silent,
            _ => Answer::Done,
        })
        .await;
        m.test.deadline = Some(Duration::from_secs(1));
        let (m, task) = start(m, &[4100, 4101, 4102]);
        until("mapped", || m.mapped().len() == 3).await;
        let t0 = Instant::now();
        stop(&m, task).await;
        assert!(
            t0.elapsed() < Duration::from_millis(1900),
            "{:?}",
            t0.elapsed()
        );
    }
}

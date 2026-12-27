//! HTTP proxy for outgoing connections (SPEC 3.1, PLANUNG WS.7b): `CONNECT host:port`, then
//! the tunnel carries TCP, `/ws` or `/tls/ws` as if it were the direct connection. No sign-in
//! at the proxy. Same rules as `go/proxy.go` and `js/src/proxy.ts`.

use std::net::{IpAddr, SocketAddr};

use tokio::io::AsyncWriteExt;
use tokio::net::TcpStream;

use crate::transport::{HANDSHAKE_TIMEOUT, TransportError, tune_tcp};
use crate::websocket::read_ws_head;

/// `proxy` from node.json: `None` = from the environment, `Some(None)` = none (`false`),
/// `Some(Some(url))` = that URL (`http://host:port`).
pub type ProxySetting = Option<Option<String>>;

fn env_any(get: &dyn Fn(&str) -> Option<String>, names: &[&str]) -> String {
    names
        .iter()
        .filter_map(|n| get(n))
        .find(|v| !v.is_empty())
        .unwrap_or_default()
}

/// `host:port` of `[v6]:port`, `name:port` or `v4:port`; host without brackets.
pub(crate) fn split_host_port(s: &str) -> Option<(String, Option<u16>)> {
    if let Some(r) = s.strip_prefix('[') {
        let (h, rest) = r.split_once(']')?;
        return match rest {
            "" => Some((h.into(), None)),
            p => Some((h.into(), Some(p.strip_prefix(':')?.parse().ok()?))),
        };
    }
    match s.rsplit_once(':') {
        Some((h, _)) if h.contains(':') => Some((s.into(), None)), // bare IPv6
        Some((h, p)) => Some((h.into(), Some(p.parse().ok()?))),
        None => Some((s.into(), None)),
    }
}

pub(crate) fn join_host_port(host: &str, port: u16) -> String {
    if host.contains(':') {
        format!("[{host}]:{port}")
    } else {
        format!("{host}:{port}")
    }
}

/// A proxy URL as `host:port`: `http://host[:port]` or `host[:port]`, port 80 if missing;
/// anything else (`https://`, user, path) counts as no proxy.
fn proxy_host_port(v: &str) -> Option<String> {
    let rest = match v.split_once("://") {
        Some((scheme, rest)) if scheme.eq_ignore_ascii_case("http") => rest,
        Some(_) => return None,
        None => v,
    };
    let rest = rest.strip_suffix('/').unwrap_or(rest);
    if rest.is_empty() || rest.contains(['@', '/', '?', '#']) {
        return None;
    }
    let (host, port) = split_host_port(rest)?;
    if host.is_empty() {
        return None;
    }
    Some(join_host_port(&host, port.unwrap_or(80)))
}

/// IPv4-mapped IPv6 as IPv4.
fn unmap(ip: IpAddr) -> IpAddr {
    match ip {
        IpAddr::V6(v6) => v6.to_ipv4_mapped().map_or(ip, IpAddr::V4),
        v4 => v4,
    }
}

/// localhost and loopback addresses never go through a proxy.
fn is_loopback_host(host: &str) -> bool {
    let h = host.to_ascii_lowercase();
    if h == "localhost" || h.ends_with(".localhost") {
        return true;
    }
    h.parse::<IpAddr>().is_ok_and(|a| unmap(a).is_loopback())
}

fn in_prefix(ip: IpAddr, net: IpAddr, bits: u32) -> bool {
    match (ip, net) {
        (IpAddr::V4(a), IpAddr::V4(n)) if bits <= 32 => {
            let m = if bits == 0 {
                0
            } else {
                u32::MAX << (32 - bits)
            };
            u32::from(a) & m == u32::from(n) & m
        }
        (IpAddr::V6(a), IpAddr::V6(n)) if bits <= 128 => {
            let m = if bits == 0 {
                0
            } else {
                u128::MAX << (128 - bits)
            };
            u128::from(a) & m == u128::from(n) & m
        }
        _ => false,
    }
}

/// Whether `NO_PROXY` exempts `host:port`: `*` exempts all; an entry is an IP, an IP prefix
/// (`a.b.c.d/n`), a name (`example.com` also matches its subdomains, `.example.com` only
/// them), each optionally with `:port`; case does not matter.
pub fn no_proxy_match(no_proxy: &str, host: &str, port: u16) -> bool {
    let h = host.trim_end_matches('.').to_ascii_lowercase();
    let ip = h.parse::<IpAddr>().ok().map(unmap);
    for e in no_proxy.split([',', ' ', '\t']).filter(|e| !e.is_empty()) {
        let e = e.to_ascii_lowercase();
        if e == "*" {
            return true;
        }
        if let Some((net, bits)) = e.split_once('/') {
            if let (Ok(net), Ok(bits), Some(ip)) = (net.parse::<IpAddr>(), bits.parse(), ip)
                && in_prefix(ip, unmap(net), bits)
            {
                return true;
            }
            continue;
        }
        let Some((name, p)) = split_host_port(&e) else {
            continue;
        };
        if p.is_some_and(|p| p != port) {
            continue;
        }
        if let Ok(a) = name.parse::<IpAddr>() {
            if ip == Some(unmap(a)) {
                return true;
            }
            continue;
        }
        let hit = if name.starts_with('.') {
            h.ends_with(&name)
        } else {
            h == name || h.ends_with(&format!(".{name}"))
        };
        if hit {
            return true;
        }
    }
    false
}

/// Through which proxy (`host:port`) a connection to `host:port` goes; `None` = directly.
/// From the environment: `HTTPS_PROXY` for `/tls/ws` and TCP, `HTTP_PROXY` for `/ws`, both
/// with `NO_PROXY` (upper case before lower case). Loopback is always direct.
pub fn proxy_for(setting: &ProxySetting, host: &str, port: u16, plain_ws: bool) -> Option<String> {
    proxy_for_with(setting, host, port, plain_ws, &|n| std::env::var(n).ok())
}

/// `proxy_for` with its own source of environment variables (tests).
pub fn proxy_for_with(
    setting: &ProxySetting,
    host: &str,
    port: u16,
    plain_ws: bool,
    get: &dyn Fn(&str) -> Option<String>,
) -> Option<String> {
    if is_loopback_host(host) {
        return None;
    }
    match setting {
        Some(None) => None,
        Some(Some(url)) => proxy_host_port(url),
        None => {
            let v = if plain_ws {
                env_any(get, &["HTTP_PROXY", "http_proxy"])
            } else {
                env_any(get, &["HTTPS_PROXY", "https_proxy"])
            };
            if v.is_empty() || no_proxy_match(&env_any(get, &["NO_PROXY", "no_proxy"]), host, port)
            {
                return None;
            }
            proxy_host_port(&v)
        }
    }
}

/// Opens a TCP connection to `host:port` through `proxy` with CONNECT. An answer other
/// than 2xx is [`TransportError::Proxy`] with the status (0: no valid answer, also after
/// the 10 s of the handshake).
pub async fn connect_proxy(
    proxy: &str,
    host: &str,
    port: u16,
) -> Result<TcpStream, TransportError> {
    let refused = TransportError::Proxy(0);
    let tcp = TcpStream::connect(proxy)
        .await
        .map_err(|_| TransportError::Handshake)?;
    tune_tcp(&tcp);
    let mut tcp = tcp;
    let target = join_host_port(host, port);
    let req = format!("CONNECT {target} HTTP/1.1\r\nHost: {target}\r\n\r\n");
    let answer = tokio::time::timeout(HANDSHAKE_TIMEOUT, async {
        tcp.write_all(req.as_bytes()).await.ok()?;
        read_ws_head(&mut tcp).await.ok()
    })
    .await
    .map_err(|_| refused)?
    .ok_or(refused)?;
    let mut parts = answer.line.splitn(3, ' ');
    let status = match (parts.next(), parts.next()) {
        (Some(v), Some(s)) if v.starts_with("HTTP/1.") && s.len() == 3 => s.parse().unwrap_or(0),
        _ => 0,
    };
    if !(200..300).contains(&status) {
        return Err(TransportError::Proxy(status));
    }
    if !answer.rest.is_empty() {
        return Err(refused); // bytes behind the answer before we sent anything
    }
    Ok(tcp)
}

/// TCP to `host:port`: through the proxy for `setting`, otherwise directly (family 4 or 6
/// restricts the name resolution). Returns the stream and the address of the other end
/// (the proxy's when through it).
pub async fn dial_tcp_via(
    setting: &ProxySetting,
    host: &str,
    port: u16,
    family: Option<u8>,
    plain_ws: bool,
) -> Result<(TcpStream, Option<SocketAddr>), TransportError> {
    if let Some(p) = proxy_for(setting, host, port, plain_ws) {
        let s = connect_proxy(&p, host, port).await?;
        let remote = s.peer_addr().ok();
        return Ok((s, remote));
    }
    let addrs: Vec<SocketAddr> = tokio::net::lookup_host((host, port))
        .await
        .map_err(|_| TransportError::Handshake)?
        .filter(|a| family.is_none_or(|f| a.is_ipv4() == (f == 4)))
        .collect();
    for a in addrs {
        if let Ok(s) = TcpStream::connect(a).await {
            tune_tcp(&s);
            return Ok((s, Some(a)));
        }
    }
    Err(TransportError::Handshake)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn no_proxy_entries() {
        let cases: &[(&str, &str, u16, bool)] = &[
            ("*", "example.org", 443, true),
            ("example.org", "example.org", 443, true),
            ("example.org", "a.example.org", 443, true),
            ("example.org", "badexample.org", 443, false),
            (".example.org", "example.org", 443, false),
            (".example.org", "a.example.org", 443, true),
            ("Example.ORG", "example.org.", 443, true),
            ("example.org:8443", "example.org", 443, false),
            ("example.org:443", "example.org", 443, true),
            ("10.0.0.0/8", "10.1.2.3", 443, true),
            ("10.0.0.0/8", "11.1.2.3", 443, false),
            ("192.0.2.1", "192.0.2.1", 1, true),
            ("[2001:db8::1]:443", "2001:db8::1", 443, true),
            ("a.org, b.org", "b.org", 443, true),
            ("", "example.org", 443, false),
        ];
        for (list, host, port, want) in cases {
            assert_eq!(
                no_proxy_match(list, host, *port),
                *want,
                "{list} {host}:{port}"
            );
        }
    }

    #[test]
    fn proxy_urls() {
        assert_eq!(
            proxy_host_port("http://p.example:3128").as_deref(),
            Some("p.example:3128")
        );
        assert_eq!(
            proxy_host_port("p.example").as_deref(),
            Some("p.example:80")
        );
        assert_eq!(
            proxy_host_port("http://[2001:db8::1]:8080/").as_deref(),
            Some("[2001:db8::1]:8080")
        );
        for v in [
            "https://p.example:443",
            "http://u:pw@p.example:3128",
            "http://p.example:3128/x",
            "",
        ] {
            assert_eq!(proxy_host_port(v), None, "{v}");
        }
        let url: ProxySetting = Some(Some("http://10.0.0.1:8080".into()));
        assert_eq!(
            proxy_for(&url, "node.example", 443, false).as_deref(),
            Some("10.0.0.1:8080")
        );
        for h in ["127.0.0.1", "localhost", "::1", "::ffff:127.0.0.1"] {
            assert_eq!(proxy_for(&url, h, 443, false), None, "{h}");
        }
        assert_eq!(proxy_for(&Some(None), "node.example", 443, false), None);
    }

    #[test]
    fn from_the_environment() {
        let env = |vars: &'static [(&'static str, &'static str)]| {
            move |n: &str| {
                vars.iter()
                    .find(|(k, _)| *k == n)
                    .map(|(_, v)| v.to_string())
            }
        };
        let e = env(&[
            ("HTTPS_PROXY", "http://proxy.example:3128"),
            ("HTTP_PROXY", "plain.example"),
            ("NO_PROXY", "internal.example"),
        ]);
        assert_eq!(
            proxy_for_with(&None, "node.example", 443, false, &e).as_deref(),
            Some("proxy.example:3128")
        );
        assert_eq!(
            proxy_for_with(&None, "node.example", 443, true, &e).as_deref(),
            Some("plain.example:80")
        );
        assert_eq!(
            proxy_for_with(&None, "a.internal.example", 443, false, &e),
            None
        );
        assert_eq!(proxy_for_with(&None, "127.0.0.1", 443, false, &e), None);
        // lower case when upper case is missing; upper case wins
        let lower = env(&[("https_proxy", "low.example:1"), ("no_proxy", "*")]);
        assert_eq!(
            proxy_for_with(&None, "node.example", 443, false, &lower),
            None
        );
        let both = env(&[
            ("HTTPS_PROXY", "up.example:2"),
            ("https_proxy", "low.example:1"),
        ]);
        assert_eq!(
            proxy_for_with(&None, "node.example", 443, false, &both).as_deref(),
            Some("up.example:2")
        );
        // https:// is not supported: no proxy instead of a wrong one
        let tls = env(&[("HTTPS_PROXY", "https://p.example:443")]);
        assert_eq!(
            proxy_for_with(&None, "node.example", 443, false, &tls),
            None
        );
    }
}

//! A minimal HTTP/1.1 client, only `http://` (pkarr relays, updates of the app). Integrity
//! comes from signatures of what is fetched, not from the transport; TLS comes later.

use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

use crate::proxy::{ProxySetting, join_host_port, proxy_for, split_host_port};

/// Room for the status line and headers on top of the body limit.
const HEAD_MAX: u64 = 16 * 1024;

/// One HTTP/1.1 request (only `http://`); returns status and body. The body may have at most
/// `max` bytes, everything must arrive within `timeout`. Through a proxy (SPEC 3.1) it goes with the
/// whole URL.
pub async fn http_request(
    method: &str,
    url: &str,
    body: &[u8],
    max: usize,
    timeout: Duration,
    proxy: &ProxySetting,
) -> Result<(u16, Vec<u8>), String> {
    let rest = url
        .strip_prefix("http://")
        .ok_or_else(|| format!("{url}: only http:// (https only with TLS, later)"))?;
    let (host, path) = match rest.find('/') {
        Some(i) => (&rest[..i], &rest[i..]),
        None => (rest, "/"),
    };
    let (name, port) =
        split_host_port(host).ok_or_else(|| format!("{url}: no host or a wrong port"))?;
    let port = port.unwrap_or(80);
    let (addr, path) = match proxy_for(proxy, &name, port, true) {
        Some(via) => (via, url),
        None => (join_host_port(&name, port), path),
    };
    let io = async {
        let mut s = TcpStream::connect(&addr).await.map_err(|e| e.to_string())?;
        let head = format!(
            "{method} {path} HTTP/1.1\r\nHost: {host}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            body.len()
        );
        s.write_all(head.as_bytes())
            .await
            .map_err(|e| e.to_string())?;
        s.write_all(body).await.map_err(|e| e.to_string())?;
        let mut raw = Vec::new();
        s.take(max as u64 + HEAD_MAX)
            .read_to_end(&mut raw)
            .await
            .map_err(|e| e.to_string())?;
        parse_response(&raw).ok_or_else(|| "invalid HTTP response".to_string())
    };
    tokio::time::timeout(timeout, io)
        .await
        .map_err(|_| "timeout".to_string())?
}

/// Reads an HTTP response: status, body by `Content-Length`, `chunked` or up to the end.
fn parse_response(raw: &[u8]) -> Option<(u16, Vec<u8>)> {
    let end = raw.windows(4).position(|w| w == b"\r\n\r\n")?;
    let head = std::str::from_utf8(&raw[..end]).ok()?;
    let mut lines = head.split("\r\n");
    let status: u16 = lines.next()?.split(' ').nth(1)?.parse().ok()?;
    let (mut len, mut chunked) = (None, false);
    for l in lines {
        let (k, v) = l.split_once(':')?;
        let (k, v) = (k.trim().to_ascii_lowercase(), v.trim());
        if k == "content-length" {
            len = Some(v.parse::<usize>().ok()?);
        } else if k == "transfer-encoding" && v.eq_ignore_ascii_case("chunked") {
            chunked = true;
        }
    }
    let body = &raw[end + 4..];
    if chunked {
        let (mut out, mut i) = (Vec::new(), 0);
        loop {
            let e = i + body.get(i..)?.windows(2).position(|w| w == b"\r\n")?;
            let size_text = std::str::from_utf8(&body[i..e]).ok()?;
            let n = usize::from_str_radix(size_text.split(';').next()?.trim(), 16).ok()?;
            if n == 0 {
                return Some((status, out));
            }
            // `n` comes from the other side and may be any number
            out.extend_from_slice(body.get(e + 2..)?.get(..n)?);
            i = e + 2 + n + 2;
        }
    }
    match len {
        Some(n) => Some((status, body.get(..n)?.to_vec())),
        None => Some((status, body.to_vec())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Through a proxy goes the whole URL, to loopback nothing.
    #[tokio::test]
    async fn over_a_proxy() {
        let server = async || {
            let ln = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let url = format!("http://{}", ln.local_addr().unwrap());
            let first = tokio::spawn(async move {
                let (mut s, _) = ln.accept().await.unwrap();
                let mut b = vec![0; 4096];
                let n = s.read(&mut b).await.unwrap();
                s.write_all(b"HTTP/1.1 204 x\r\nContent-Length: 0\r\n\r\n")
                    .await
                    .unwrap();
                let head = String::from_utf8_lossy(&b[..n]).into_owned();
                head.split("\r\n").take(2).collect::<Vec<_>>().join(" ")
            });
            (url, first)
        };
        let get = async |url: &str, proxy: &str| {
            let via = Some(Some(proxy.to_string()));
            let r = http_request("GET", url, &[], 100, Duration::from_secs(10), &via).await;
            assert_eq!(r, Ok((204, vec![])), "{url}");
        };
        let (proxy, asked) = server().await;
        get("http://pkarr.example:8080/r/x", &proxy).await;
        assert_eq!(
            asked.await.unwrap(),
            "GET http://pkarr.example:8080/r/x HTTP/1.1 Host: pkarr.example:8080"
        );
        let (direct, asked) = server().await;
        get(&format!("{direct}/x"), "http://127.0.0.1:1").await;
        let host = direct.strip_prefix("http://").unwrap();
        assert_eq!(
            asked.await.unwrap(),
            format!("GET /x HTTP/1.1 Host: {host}")
        );
    }

    #[test]
    fn answers_cut_off_anywhere_are_refused_not_a_panic() {
        let chunked = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n2;x\r\nde\r\n0\r\n\r\n";
        let whole = Some((200, b"abcde".to_vec()));
        assert_eq!(parse_response(chunked), whole);
        // `0` and the line end after it complete the answer
        let least = chunked.len() - 2;
        for n in 0..chunked.len() {
            let r = parse_response(&chunked[..n]);
            assert_eq!(r, if n < least { None } else { whole.clone() }, "{n} bytes");
        }
        let sized = b"HTTP/1.1 404 Not Found\r\nContent-Length: 2\r\n\r\nno";
        assert_eq!(parse_response(sized), Some((404, b"no".to_vec())));
        for n in 0..sized.len() {
            assert_eq!(parse_response(&sized[..n]), None, "{n} bytes");
        }
        for bad in ["zz", "ffffffffffffffff", "-1", ""] {
            let t = format!("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n{bad}\r\nabc");
            assert_eq!(parse_response(t.as_bytes()), None, "{bad}");
        }
    }
}

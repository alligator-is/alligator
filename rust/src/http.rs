//! A minimal HTTP/1.1 client, only `http://` (pkarr relays, updates of the app). Integrity
//! comes from signatures of what is fetched, not from the transport; TLS comes later.

use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

/// Room for the status line and headers on top of the body limit.
const HEAD_MAX: u64 = 16 * 1024;

/// One HTTP/1.1 request (only `http://`); returns status and body. The body may have at most
/// `max` bytes, everything must arrive within `timeout`.
pub async fn http_request(
    method: &str,
    url: &str,
    body: &[u8],
    max: usize,
    timeout: Duration,
) -> Result<(u16, Vec<u8>), String> {
    let rest = url
        .strip_prefix("http://")
        .ok_or_else(|| format!("{url}: only http:// (https only with TLS, later)"))?;
    let (host, path) = match rest.find('/') {
        Some(i) => (&rest[..i], &rest[i..]),
        None => (rest, "/"),
    };
    let addr = if host.ends_with(']') || !host.contains(':') {
        format!("{host}:80")
    } else {
        host.to_string()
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
            let e = i + body[i..].windows(2).position(|w| w == b"\r\n")?;
            let size_text = std::str::from_utf8(&body[i..e]).ok()?;
            let n = usize::from_str_radix(size_text.split(';').next()?.trim(), 16).ok()?;
            if n == 0 {
                return Some((status, out));
            }
            out.extend_from_slice(body.get(e + 2..e + 2 + n)?);
            i = e + 2 + n + 2;
        }
    }
    match len {
        Some(n) => Some((status, body.get(..n)?.to_vec())),
        None => Some((status, body.to_vec())),
    }
}

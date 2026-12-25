//! A pkarr relay on 127.0.0.1 for the tests.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use alligator::*;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

/// Stored payloads by z32: timestamp and payload.
type Store = HashMap<String, (u64, Vec<u8>)>;

/// Small relay (like servePkarrRelay in js): checks the signature, rejects older ones. Gives its URL.
pub async fn relay() -> String {
    let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = l.local_addr().unwrap().port();
    let store: Arc<Mutex<Store>> = Arc::default();
    tokio::spawn(async move {
        loop {
            let (mut c, _) = l.accept().await.unwrap();
            let store = store.clone();
            tokio::spawn(async move {
                let mut raw = Vec::new();
                let mut buf = [0u8; 4096];
                // until head and body (Content-Length) are there
                let (method, key, body) = loop {
                    let n = c.read(&mut buf).await.unwrap();
                    raw.extend_from_slice(&buf[..n]);
                    let Some(e) = raw.windows(4).position(|w| w == b"\r\n\r\n") else {
                        continue;
                    };
                    let head = String::from_utf8_lossy(&raw[..e]).to_string();
                    let len: usize = head
                        .lines()
                        .find_map(|l| {
                            l.to_ascii_lowercase()
                                .strip_prefix("content-length:")
                                .map(|v| v.trim().parse().unwrap())
                        })
                        .unwrap_or(0);
                    if raw.len() >= e + 4 + len || n == 0 {
                        let mut parts = head.split(' ');
                        let m = parts.next().unwrap().to_string();
                        let k = parts.next().unwrap().trim_start_matches('/').to_string();
                        break (m, k, raw[e + 4..e + 4 + len].to_vec());
                    }
                };
                let (status, out) = match z32_decode(&key) {
                    None => (400, vec![]),
                    Some(_) if method == "GET" => match store.lock().unwrap().get(&key) {
                        Some((_, p)) => (200, p.clone()),
                        None => (404, vec![]),
                    },
                    Some(ed) => match verify_pkarr(&body, &ed) {
                        Err(_) => (400, vec![]),
                        Ok((ts, _)) => {
                            let mut st = store.lock().unwrap();
                            match st.get(&key) {
                                Some((old, p)) if *old > ts || (*old == ts && *p != body) => {
                                    (409, vec![])
                                }
                                _ => {
                                    st.insert(key, (ts, body.clone()));
                                    (204, vec![])
                                }
                            }
                        }
                    },
                };
                let head = format!(
                    "HTTP/1.1 {status} X\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    out.len()
                );
                c.write_all(head.as_bytes()).await.unwrap();
                c.write_all(&out).await.unwrap();
            });
        }
    });
    format!("http://127.0.0.1:{port}/")
}

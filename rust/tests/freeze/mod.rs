//! For tests: a computer that has crashed or gone, without telling the other side.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

/// TCP proxy that can freeze: then it swallows everything in both directions without
/// closing, like a computer that has crashed.
pub async fn proxy(to: String) -> (String, Arc<AtomicBool>) {
    let ln = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = ln.local_addr().unwrap().to_string();
    let frozen = Arc::new(AtomicBool::new(false));
    let f = frozen.clone();
    tokio::spawn(async move {
        while let Ok((a, _)) = ln.accept().await {
            let b = TcpStream::connect(&to).await.unwrap();
            let (ar, aw) = a.into_split();
            let (br, bw) = b.into_split();
            for (mut r, mut w) in [(ar, bw), (br, aw)] {
                let f = f.clone();
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 65_536];
                    while let Ok(n) = r.read(&mut buf).await {
                        if n == 0 {
                            break;
                        }
                        if !f.load(Ordering::SeqCst) && w.write_all(&buf[..n]).await.is_err() {
                            break;
                        }
                    }
                    // keep the write half open while frozen: no FIN, no reset
                    std::future::pending::<()>().await;
                });
            }
        }
    });
    (addr, frozen)
}

//! Lokaler Transport (SPEC 11.1, 8.10, PLANUNG 3b.3): Named Pipe unter Windows
//! (`tokio::net::windows::named_pipe`), Unix-Socket sonst. Darüber läuft derselbe Handshake
//! wie über TCP, damit der Client weiß, dass er mit dem richtigen Knoten spricht. Jede
//! Verbindung gilt als zugelassen und ohne Token berechtigt: die Aufrufschicht läuft ohne
//! Zugang. Wer zugreifen darf, regelt das Betriebssystem: die Pipe nur für den Benutzer des
//! Knotens (Zugriffsliste mit seiner SID), keine Clients über das Netz, und die erste
//! Instanz scheitert, wenn der Name schon belegt ist. Gleich wie js/src/local.ts und Go.

use crate::hello::Hello;
use crate::identity::{PeerId, peer_id_text};
use crate::limits::{NodeConfig, serve_conn, start_node};
use crate::noise::HandshakeConfig;
use crate::rpc::{RpcConfig, Service};
use crate::transport::{SecureConn, TransportError, connect_hello_with};
use std::path::Path;
use std::sync::Arc;
use tokio::task::JoinHandle;

/// Präfix der Named Pipes unter Windows.
pub const LOCAL_PIPE_PREFIX: &str = r"\\.\pipe\alligator-wire-";

/// Standardadresse des lokalen Transports: unter Windows
/// `\\.\pipe\alligator-wire-<peer-id>`, sonst `node.sock` im Ordner von node.json.
pub fn local_path(peer: &PeerId, dir: &Path) -> String {
    if cfg!(windows) {
        format!("{LOCAL_PIPE_PREFIX}{}", peer_id_text(peer))
    } else {
        dir.join("node.sock").to_string_lossy().into_owned()
    }
}

/// Adresse nach `local` in node.json (11.4): `None` = Standardadresse, `Some(None)` =
/// abgeschaltet (Ergebnis `Ok(None)`), sonst der Pfad, relativ zum Ordner von node.json;
/// unter Windows muss er eine Named Pipe sein.
pub fn config_local_path(
    local: &Option<Option<String>>,
    peer: &PeerId,
    dir: &Path,
) -> Result<Option<String>, String> {
    match local {
        None => Ok(Some(local_path(peer, dir))),
        Some(None) => Ok(None),
        Some(Some(p)) if cfg!(windows) => {
            if p.to_lowercase().starts_with(r"\\.\pipe\") {
                Ok(Some(p.clone()))
            } else {
                Err(format!(
                    r"local: unter Windows eine Named Pipe (\\.\pipe\…), nicht {p}"
                ))
            }
        }
        Some(Some(p)) => Ok(Some(dir.join(p).to_string_lossy().into_owned())),
    }
}

/// Lauscht auf dem lokalen Transport, wie `serve_listener`, aber ohne Zugang: jeder Aufruf
/// ist erlaubt (11.1). Ist die Adresse belegt, scheitert es sofort; sonst läuft die
/// Annahme im zurückgegebenen Task, bis er abgebrochen wird.
pub fn serve_local(
    path: &str,
    service: Arc<Service>,
    mut cfg: NodeConfig,
) -> std::io::Result<JoinHandle<()>> {
    let rpc = cfg.rpc.clone();
    cfg.rpc = Arc::new(move || RpcConfig {
        access: None,
        ..rpc()
    });
    let node = start_node(service, cfg);
    sys::serve(path, node)
}

/// `connect_hello` über den lokalen Transport.
pub async fn connect_hello_local(
    path: &str,
    cfg: &HandshakeConfig<'_>,
    local: &Hello,
) -> Result<SecureConn, TransportError> {
    connect_hello_with(|| sys::dial(path.to_string()), cfg, local).await
}

#[cfg(windows)]
mod sys {
    use super::*;
    use crate::limits::NodeShared;
    use crate::transport::BoxStream;
    use std::ffi::c_void;
    use std::net::SocketAddr;
    use std::time::Duration;
    use tokio::net::windows::named_pipe::{ClientOptions, ServerOptions};

    // Windows-API ohne weiteres Paket (advapi32/kernel32 gehören zum System).
    #[repr(C)]
    struct SecurityAttributes {
        length: u32,
        descriptor: *mut c_void,
        inherit: i32,
    }

    #[link(name = "advapi32")]
    unsafe extern "system" {
        fn OpenProcessToken(process: *mut c_void, access: u32, token: *mut *mut c_void) -> i32;
        fn GetTokenInformation(
            token: *mut c_void,
            class: u32,
            info: *mut c_void,
            len: u32,
            ret: *mut u32,
        ) -> i32;
        fn ConvertSidToStringSidW(sid: *mut c_void, out: *mut *mut u16) -> i32;
        fn ConvertStringSecurityDescriptorToSecurityDescriptorW(
            sddl: *const u16,
            revision: u32,
            sd: *mut *mut c_void,
            len: *mut u32,
        ) -> i32;
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetCurrentProcess() -> *mut c_void;
        fn CloseHandle(h: *mut c_void) -> i32;
        fn LocalFree(p: *mut c_void) -> *mut c_void;
    }

    const TOKEN_QUERY: u32 = 0x0008;
    const TOKEN_USER: u32 = 1;
    // SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION: der Server darf den Client erkennen,
    // aber nicht in seinem Namen handeln.
    const SQOS_IDENTIFICATION: u32 = 0x0010_0000 | (1 << 16);
    const ERROR_PIPE_BUSY: i32 = 231;

    /// SID des Benutzers dieses Prozesses als Text (`S-1-5-…`).
    fn user_sid() -> std::io::Result<String> {
        let err = std::io::Error::last_os_error;
        // SAFETY: Alle Zeiger zeigen auf eigene, ausreichend große Puffer; Handle und
        // Zeichenkette werden freigegeben.
        unsafe {
            let mut token = std::ptr::null_mut();
            if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 {
                return Err(err());
            }
            let mut buf = vec![0u64; 128]; // TOKEN_USER mit SID, ausgerichtet
            let mut len = 0u32;
            let ok = GetTokenInformation(
                token,
                TOKEN_USER,
                buf.as_mut_ptr().cast(),
                (buf.len() * 8) as u32,
                &mut len,
            );
            CloseHandle(token);
            if ok == 0 {
                return Err(err());
            }
            // TOKEN_USER beginnt mit SID_AND_ATTRIBUTES { Sid: *mut c_void, … }
            let sid = *(buf.as_ptr() as *const *mut c_void);
            let mut text: *mut u16 = std::ptr::null_mut();
            if ConvertSidToStringSidW(sid, &mut text) == 0 {
                return Err(err());
            }
            let n = (0..).take_while(|&i| *text.add(i) != 0).count();
            let s = String::from_utf16_lossy(std::slice::from_raw_parts(text, n));
            LocalFree(text.cast());
            Ok(s)
        }
    }

    /// Sicherheitsbeschreibung: nur dieser Benutzer darf die Pipe öffnen. Lebt so lange wie
    /// der Listener (wird nie freigegeben).
    fn security() -> std::io::Result<usize> {
        let sddl: Vec<u16> = format!("D:P(A;;GA;;;{})", user_sid()?)
            .encode_utf16()
            .chain([0])
            .collect();
        let mut sd = std::ptr::null_mut();
        // SAFETY: `sddl` ist nullterminiert; `sd` bekommt einen Zeiger vom System.
        let ok = unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                sddl.as_ptr(),
                1,
                &mut sd,
                std::ptr::null_mut(),
            )
        };
        if ok == 0 {
            return Err(std::io::Error::last_os_error());
        }
        Ok(sd as usize)
    }

    fn create(
        path: &str,
        sd: usize,
        first: bool,
    ) -> std::io::Result<tokio::net::windows::named_pipe::NamedPipeServer> {
        let mut sa = SecurityAttributes {
            length: std::mem::size_of::<SecurityAttributes>() as u32,
            descriptor: sd as *mut c_void,
            inherit: 0,
        };
        // SAFETY: `sa` ist eine gültige SECURITY_ATTRIBUTES-Struktur für die Dauer des Aufrufs.
        unsafe {
            ServerOptions::new()
                .first_pipe_instance(first)
                .reject_remote_clients(true)
                .create_with_security_attributes_raw(
                    path,
                    (&mut sa as *mut SecurityAttributes).cast(),
                )
        }
    }

    pub(super) fn serve(path: &str, node: NodeShared) -> std::io::Result<JoinHandle<()>> {
        let sd = security()?;
        let mut server = create(path, sd, true)?;
        let path = path.to_string();
        Ok(tokio::spawn(async move {
            loop {
                if server.connect().await.is_err() {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                    continue;
                }
                let next = match create(&path, sd, false) {
                    Ok(n) => n,
                    Err(_) => {
                        tokio::time::sleep(Duration::from_millis(10)).await;
                        continue;
                    }
                };
                let conn = std::mem::replace(&mut server, next);
                serve_conn(&node, Box::new(conn), None);
            }
        }))
    }

    pub(super) async fn dial(
        path: String,
    ) -> Result<(BoxStream, Option<SocketAddr>), TransportError> {
        loop {
            match ClientOptions::new()
                .security_qos_flags(SQOS_IDENTIFICATION)
                .open(&path)
            {
                Ok(c) => return Ok((Box::new(c), None)),
                Err(e) if e.raw_os_error() == Some(ERROR_PIPE_BUSY) => {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
                Err(_) => return Err(TransportError::Handshake),
            }
        }
    }
}

/// Unix-Socket mit den Rechten 0600. Noch nicht unter Linux übersetzt und geprüft.
#[cfg(not(windows))]
mod sys {
    use super::*;
    use crate::limits::NodeShared;
    use crate::transport::BoxStream;
    use std::net::SocketAddr;
    use std::os::unix::fs::PermissionsExt;
    use std::time::Duration;
    use tokio::net::{UnixListener, UnixStream};

    pub(super) fn serve(path: &str, node: NodeShared) -> std::io::Result<JoinHandle<()>> {
        // Eine Datei ohne lauschenden Knoten dahinter ist ein Rest.
        if Path::new(path).exists() && std::os::unix::net::UnixStream::connect(path).is_err() {
            std::fs::remove_file(path)?;
        }
        let ln = UnixListener::bind(path)?;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
        Ok(tokio::spawn(async move {
            loop {
                match ln.accept().await {
                    Ok((s, _)) => serve_conn(&node, Box::new(s), None),
                    Err(_) => tokio::time::sleep(Duration::from_millis(10)).await,
                }
            }
        }))
    }

    pub(super) async fn dial(
        path: String,
    ) -> Result<(BoxStream, Option<SocketAddr>), TransportError> {
        let s = UnixStream::connect(path)
            .await
            .map_err(|_| TransportError::Handshake)?;
        Ok((Box::new(s), None))
    }
}

//! Local transport (SPEC 11.1, 8.10, PLANUNG 3b.3): named pipe on Windows
//! (`tokio::net::windows::named_pipe`), Unix socket otherwise. The same handshake runs over it
//! as over TCP, so that the client knows it is talking to the right node. Every
//! connection counts as admitted and authorized without a token: the call layer runs without
//! access. Who may connect is governed by the operating system: the pipe only for the node's
//! user (access list with its SID), no clients over the network, and the first
//! instance fails if the name is already taken. Same as js/src/local.ts and Go.

use crate::hello::Hello;
use crate::identity::{PeerId, peer_id_text};
use crate::limits::{NodeConfig, serve_conn, start_node};
use crate::multiaddr::is_pipe_path;
use crate::noise::HandshakeConfig;
use crate::rpc::{RpcConfig, Service};
use crate::transport::{SecureConn, TransportError, connect_hello_with};
use std::path::Path;
use std::sync::Arc;
use tokio::task::JoinHandle;

/// Prefix of the named pipes on Windows.
pub const LOCAL_PIPE_PREFIX: &str = r"\\.\pipe\alligator-";

/// Default address of the local transport: on Windows
/// `\\.\pipe\alligator-<peer-id>`, otherwise `node.sock` in the directory of node.json.
pub fn local_path(peer: &PeerId, dir: &Path) -> String {
    if cfg!(windows) {
        format!("{LOCAL_PIPE_PREFIX}{}", peer_id_text(peer))
    } else {
        dir.join("node.sock").to_string_lossy().into_owned()
    }
}

/// Address per `local` in node.json (11.4): `None` = default address, `Some(None)` =
/// disabled (result `Ok(None)`), otherwise the path, relative to the directory of node.json;
/// on Windows it must be a named pipe.
pub fn config_local_path(
    local: &Option<Option<String>>,
    peer: &PeerId,
    dir: &Path,
) -> Result<Option<String>, String> {
    match local {
        None => Ok(Some(local_path(peer, dir))),
        Some(None) => Ok(None),
        Some(Some(p)) if cfg!(windows) => {
            if is_pipe_path(p) {
                Ok(Some(p.clone()))
            } else {
                Err(format!(
                    r"local: on Windows a named pipe (\\.\pipe\…), not {p}"
                ))
            }
        }
        Some(Some(p)) => Ok(Some(dir.join(p).to_string_lossy().into_owned())),
    }
}

/// How many bytes the path of a Unix socket may have; 0 = no limit (named pipes on Windows).
/// `os` as in `std::env::consts::OS`.
pub fn socket_path_max(os: &str) -> usize {
    match os {
        "windows" => 0,
        "linux" => 107,
        _ => 103, // macOS, BSD
    }
}

/// The reason if `path` does not fit into the address of a Unix socket: how long it is and may be.
pub fn socket_path_too_long(path: &str) -> Option<TransportError> {
    let (length, max) = (path.len(), socket_path_max(std::env::consts::OS));
    (max > 0 && length > max).then_some(TransportError::LocalPathLong { length, max })
}

/// Why listening on the local transport failed; a taken address and a path that is too long in
/// plain words (11.1). Windows reports a named pipe that exists already as "access denied".
pub(crate) fn local_fault(path: &str, e: &std::io::Error) -> String {
    use std::io::ErrorKind::{AddrInUse, PermissionDenied};
    if e.kind() == AddrInUse || (cfg!(windows) && e.kind() == PermissionDenied) {
        return "already in use. Is this node already running? A second process with the same key needs its own folder and \"local\": false".into();
    }
    socket_path_too_long(path).map_or_else(|| e.to_string(), |e| e.to_string())
}

/// Listens on the local transport, like `serve_listener`, but without access: every call
/// is allowed (11.1). If the address is taken, it fails immediately; otherwise accepting
/// runs in the returned task until it is aborted.
pub fn serve_local(
    path: &str,
    service: Arc<Service>,
    mut cfg: NodeConfig,
) -> std::io::Result<JoinHandle<()>> {
    let rpc = cfg.rpc.clone();
    cfg.rpc = Arc::new(move || RpcConfig {
        access: None,
        // no $invite on the local transport (PLANUNG EL9)
        invite: None,
        ..rpc()
    });
    let node = start_node(service, cfg);
    sys::serve(path, node)
}

/// `connect_hello` over the local transport.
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

    // Windows API without an extra crate (advapi32/kernel32 are part of the system).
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
    // SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION: the server may identify the client,
    // but not act on its behalf.
    const SQOS_IDENTIFICATION: u32 = 0x0010_0000 | (1 << 16);
    const ERROR_PIPE_BUSY: i32 = 231;

    /// SID of the user of this process as text (`S-1-5-…`).
    fn user_sid() -> std::io::Result<String> {
        let err = std::io::Error::last_os_error;
        // SAFETY: All pointers point to own, sufficiently large buffers; handle and
        // string are freed.
        unsafe {
            let mut token = std::ptr::null_mut();
            if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 {
                return Err(err());
            }
            let mut buf = vec![0u64; 128]; // TOKEN_USER with SID, aligned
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
            // TOKEN_USER starts with SID_AND_ATTRIBUTES { Sid: *mut c_void, … }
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

    /// Security descriptor: only this user may open the pipe. Lives as long as
    /// the listener (never freed).
    fn security() -> std::io::Result<usize> {
        let sddl: Vec<u16> = format!("D:P(A;;GA;;;{})", user_sid()?)
            .encode_utf16()
            .chain([0])
            .collect();
        let mut sd = std::ptr::null_mut();
        // SAFETY: `sddl` is null-terminated; `sd` receives a pointer from the system.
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
        // SAFETY: `sa` is a valid SECURITY_ATTRIBUTES structure for the duration of the call.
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
        if !is_pipe_path(&path) {
            return Err(TransportError::Unreachable); // it could lead to another machine
        }
        loop {
            match ClientOptions::new()
                .security_qos_flags(SQOS_IDENTIFICATION)
                .open(&path)
            {
                Ok(c) => return Ok((Box::new(c), None)),
                Err(e) if e.raw_os_error() == Some(ERROR_PIPE_BUSY) => {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
                // no pipe of that name: no node serves it (PLANUNG BA3)
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                    return Err(TransportError::Unreachable);
                }
                Err(_) => return Err(TransportError::Handshake),
            }
        }
    }
}

/// Unix socket with permissions 0600.
#[cfg(not(windows))]
mod sys {
    use super::*;
    use crate::limits::NodeShared;
    use crate::transport::BoxStream;
    use std::net::SocketAddr;
    use std::os::unix::fs::{FileTypeExt, PermissionsExt};
    use std::sync::Mutex;
    use std::time::Duration;
    use tokio::net::{UnixListener, UnixStream};

    // `mode_t`, without an extra crate (the C library is part of the system).
    #[cfg(any(target_vendor = "apple", target_os = "freebsd"))]
    type Mode = u16;
    #[cfg(not(any(target_vendor = "apple", target_os = "freebsd")))]
    type Mode = u32;

    unsafe extern "C" {
        fn umask(mask: Mode) -> Mode;
    }

    /// The umask belongs to the whole process.
    static UMASK: Mutex<()> = Mutex::new(());

    /// Binds with a umask that gives others nothing: between the bind and the change of the
    /// permissions nobody else can connect.
    fn listen_private(path: &str) -> std::io::Result<UnixListener> {
        let _one = UMASK.lock().unwrap_or_else(|e| e.into_inner());
        // SAFETY: `umask` only exchanges a number of the process and cannot fail.
        let old = unsafe { umask(0o077) };
        let ln = UnixListener::bind(path);
        // SAFETY: as above.
        unsafe { umask(old) };
        ln
    }

    pub(super) fn serve(path: &str, node: NodeShared) -> std::io::Result<JoinHandle<()>> {
        // Nobody can connect to such a path, so the socket of a running node would look like a
        // leftover below (PLANUNG CI24).
        if let Some(e) = socket_path_too_long(path) {
            return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, e));
        }
        // A socket without a listening node behind it is a leftover. Anything else at this path
        // stays (11.1): a mistyped `local` in node.json must not cost a file.
        if let Ok(m) = std::fs::symlink_metadata(path) {
            if !m.file_type().is_socket() {
                return Err(std::io::Error::other(
                    "there is a file that is not a socket. Set \"local\" in node.json to another path",
                ));
            }
            if std::os::unix::net::UnixStream::connect(path).is_err() {
                std::fs::remove_file(path)?;
            }
        }
        let ln = listen_private(path)?;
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
        if let Some(e) = socket_path_too_long(&path) {
            return Err(e);
        }
        // no socket file, or a leftover without a node: not running (PLANUNG BA3)
        let s = UnixStream::connect(path)
            .await
            .map_err(|e| match e.kind() {
                std::io::ErrorKind::NotFound | std::io::ErrorKind::ConnectionRefused => {
                    TransportError::Unreachable
                }
                _ => TransportError::Handshake,
            })?;
        Ok((Box::new(s), None))
    }
}

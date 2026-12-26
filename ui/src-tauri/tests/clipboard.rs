//! Copying a secret under Windows (PLANUNG RA9), in a window station of its own: that has its own
//! clipboard, so the one of the user stays as it is. While the screen is locked, Windows opens none at
//! all: then there is nothing to test. One test only: the window station belongs to the whole process.
#![cfg(windows)]

use std::ffi::c_void;
use std::ptr::{null, null_mut};
use std::time::Duration;

use alligator_ui::clipboard::copy_for;

#[link(name = "user32")]
unsafe extern "system" {
    fn CreateWindowStationW(n: *const u16, f: u32, access: u32, sa: *const c_void) -> *mut c_void;
    fn SetProcessWindowStation(station: *mut c_void) -> i32;
    fn CreateDesktopW(
        name: *const u16,
        device: *const u16,
        mode: *const c_void,
        flags: u32,
        access: u32,
        sa: *const c_void,
    ) -> *mut c_void;
    fn SetThreadDesktop(desktop: *mut c_void) -> i32;
    fn OpenClipboard(owner: *mut c_void) -> i32;
    fn CloseClipboard() -> i32;
    fn EmptyClipboard() -> i32;
    fn GetClipboardData(format: u32) -> *mut c_void;
    fn IsClipboardFormatAvailable(format: u32) -> i32;
    fn RegisterClipboardFormatW(name: *const u16) -> u32;
}
#[link(name = "kernel32")]
unsafe extern "system" {
    fn GlobalLock(mem: *mut c_void) -> *mut c_void;
    fn GlobalUnlock(mem: *mut c_void) -> i32;
}

const CF_UNICODETEXT: u32 = 13;
/// `WINSTA_ALL_ACCESS` and `DESKTOP_ALL_ACCESS` with the standard rights.
const ALL: u32 = 0x000F_037F;

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain([0]).collect()
}

/// The text in the clipboard.
fn text() -> Option<String> {
    // SAFETY: the block belongs to the system and ends with NUL; read only while it is open.
    unsafe {
        assert_ne!(
            OpenClipboard(null_mut()),
            0,
            "{}",
            std::io::Error::last_os_error()
        );
        let mem = GetClipboardData(CF_UNICODETEXT);
        let t = (!mem.is_null()).then(|| {
            let p = GlobalLock(mem).cast::<u16>();
            let n = (0..).take_while(|&i| *p.add(i) != 0).count();
            let t = String::from_utf16_lossy(std::slice::from_raw_parts(p, n));
            GlobalUnlock(mem);
            t
        });
        CloseClipboard();
        t
    }
}

fn has(name: &str) -> bool {
    // SAFETY: NUL-terminated name.
    unsafe { IsClipboardFormatAvailable(RegisterClipboardFormatW(wide(name).as_ptr())) != 0 }
}

#[test]
fn a_secret_stays_out_of_the_history_and_goes_away() {
    // SAFETY: before this process has any window; the handles live as long as the process.
    unsafe {
        let station = CreateWindowStationW(null(), 0, ALL, null());
        assert!(!station.is_null(), "{}", std::io::Error::last_os_error());
        assert_ne!(SetProcessWindowStation(station), 0);
        let d = CreateDesktopW(wide("test").as_ptr(), null(), null(), 0, ALL, null());
        assert!(!d.is_null(), "{}", std::io::Error::last_os_error());
        assert_ne!(SetThreadDesktop(d), 0);
    }
    // SAFETY: closed again at once.
    if unsafe { OpenClipboard(null_mut()) } == 0 {
        eprintln!("skipped: the screen is locked, no program gets a clipboard");
        return;
    }
    // SAFETY: opened just now.
    unsafe { CloseClipboard() };
    assert_eq!(text(), None, "a clipboard of its own");

    assert!(copy_for("only a test ✓", Duration::from_millis(400)));
    assert_eq!(text().as_deref(), Some("only a test ✓"));
    for name in [
        "ExcludeClipboardContentFromMonitorProcessing",
        "CanIncludeInClipboardHistory",
        "CanUploadToCloudClipboard",
    ] {
        assert!(has(name), "{name}");
    }
    std::thread::sleep(Duration::from_millis(1200));
    assert_eq!(text(), None, "cleared");

    // something else copied meanwhile stays
    assert!(copy_for("first", Duration::from_millis(400)));
    assert!(copy_for("second", Duration::from_secs(60)));
    std::thread::sleep(Duration::from_millis(1200));
    assert_eq!(text().as_deref(), Some("second"));
    // SAFETY: open and closed again here.
    unsafe {
        OpenClipboard(null_mut());
        EmptyClipboard();
        CloseClipboard();
    }
}

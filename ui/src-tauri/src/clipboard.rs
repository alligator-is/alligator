//! Copying a secret (PLANUNG RA9): Windows keeps a history of the clipboard and can send it to other
//! devices of the user. A passphrase stays out of both, and after a minute it is cleared unless
//! something else was copied meanwhile. Elsewhere the web part copies it like any other text.

/// How long a secret stays in the clipboard.
const CLEAR_AFTER: std::time::Duration = std::time::Duration::from_secs(60);

/// Copies `text`; false where this system has no way for it (then nothing was copied).
pub fn copy_secret(text: &str) -> bool {
    copy_for(text, CLEAR_AFTER)
}

/// Like [`copy_secret`], cleared after `time`.
pub fn copy_for(text: &str, time: std::time::Duration) -> bool {
    #[cfg(windows)]
    {
        let Some(mark) = sys::copy(text) else {
            return false;
        };
        std::thread::spawn(move || {
            std::thread::sleep(time);
            sys::clear(mark);
        });
        true
    }
    #[cfg(not(windows))]
    {
        let _ = (text, time);
        false
    }
}

#[cfg(windows)]
mod sys {
    use std::ffi::c_void;

    #[link(name = "user32")]
    unsafe extern "system" {
        fn OpenClipboard(owner: *mut c_void) -> i32;
        fn CloseClipboard() -> i32;
        fn EmptyClipboard() -> i32;
        fn SetClipboardData(format: u32, mem: *mut c_void) -> *mut c_void;
        fn RegisterClipboardFormatW(name: *const u16) -> u32;
        fn GetClipboardSequenceNumber() -> u32;
        fn CreateWindowExW(
            ex_style: u32,
            class: *const u16,
            name: *const u16,
            style: u32,
            x: i32,
            y: i32,
            width: i32,
            height: i32,
            parent: *mut c_void,
            menu: *mut c_void,
            instance: *mut c_void,
            param: *mut c_void,
        ) -> *mut c_void;
        fn DestroyWindow(window: *mut c_void) -> i32;
    }
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GlobalAlloc(flags: u32, bytes: usize) -> *mut c_void;
        fn GlobalLock(mem: *mut c_void) -> *mut c_void;
        fn GlobalUnlock(mem: *mut c_void) -> i32;
        fn GlobalFree(mem: *mut c_void) -> *mut c_void;
    }

    const CF_UNICODETEXT: u32 = 13;
    const GMEM_MOVEABLE: u32 = 2;
    /// Windows leaves out of its history, and out of what it sends to other devices, what has these.
    const KEEP_OUT: [&str; 3] = [
        "ExcludeClipboardContentFromMonitorProcessing",
        "CanIncludeInClipboardHistory",
        "CanUploadToCloudClipboard",
    ];

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    /// A window nobody sees (`HWND_MESSAGE`): without an owner the clipboard takes nothing after it
    /// has been emptied.
    struct Owner(*mut c_void);

    impl Drop for Owner {
        fn drop(&mut self) {
            // SAFETY: made by this thread, which also drops it.
            unsafe { DestroyWindow(self.0) };
        }
    }

    fn owner() -> Option<Owner> {
        const HWND_MESSAGE: isize = -3;
        let none = std::ptr::null_mut;
        let class = wide("STATIC");
        // SAFETY: NUL-terminated name of a class of the system; everything else may be empty.
        let w = unsafe {
            CreateWindowExW(
                0,
                class.as_ptr(),
                std::ptr::null(),
                0,
                0,
                0,
                0,
                0,
                HWND_MESSAGE as *mut c_void,
                none(),
                none(),
                none(),
            )
        };
        (!w.is_null()).then_some(Owner(w))
    }

    /// Another program may have it open for a moment.
    fn open(owner: &Owner) -> bool {
        (0..10).any(|_| {
            // SAFETY: a window of this thread.
            let ok = unsafe { OpenClipboard(owner.0) } != 0;
            if !ok {
                std::thread::sleep(std::time::Duration::from_millis(20));
            }
            ok
        })
    }

    /// Puts `data` into the open clipboard.
    fn put(format: u32, data: &[u16]) -> bool {
        let bytes = std::mem::size_of_val(data);
        // SAFETY: the block has room for `data`; once the clipboard took it, it belongs to the
        // system, otherwise it is freed here.
        unsafe {
            let mem = GlobalAlloc(GMEM_MOVEABLE, bytes);
            if mem.is_null() {
                return false;
            }
            let to = GlobalLock(mem);
            if to.is_null() {
                GlobalFree(mem);
                return false;
            }
            std::ptr::copy_nonoverlapping(data.as_ptr().cast::<u8>(), to.cast::<u8>(), bytes);
            GlobalUnlock(mem);
            if SetClipboardData(format, mem).is_null() {
                GlobalFree(mem);
                return false;
            }
        }
        true
    }

    /// Copies the text; the number of this content, to see later whether it is still there.
    pub(super) fn copy(text: &str) -> Option<u32> {
        let owner = owner()?;
        if !open(&owner) {
            return None;
        }
        // SAFETY: the clipboard is open; NUL-terminated names.
        unsafe {
            EmptyClipboard();
            // first what keeps it out of the history, then the text
            let kept_out = KEEP_OUT.iter().all(|name| {
                let f = RegisterClipboardFormatW(wide(name).as_ptr());
                f != 0 && put(f, &[0, 0])
            });
            let ok = kept_out && put(CF_UNICODETEXT, &wide(text));
            if !ok {
                EmptyClipboard();
            }
            CloseClipboard();
            ok.then(|| GetClipboardSequenceNumber())
        }
    }

    /// Clears the clipboard if it still holds the content with this number.
    pub(super) fn clear(mark: u32) {
        let Some(owner) = owner() else { return };
        // SAFETY: only while the clipboard is open.
        unsafe {
            if GetClipboardSequenceNumber() == mark && open(&owner) {
                if GetClipboardSequenceNumber() == mark {
                    EmptyClipboard();
                }
                CloseClipboard();
            }
        }
    }
}

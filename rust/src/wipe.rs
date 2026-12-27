//! Overwrites secrets that nobody needs any more (SPEC 4).

use std::sync::atomic::{Ordering, compiler_fence};

/// Fills `secret` with zeros, also if nobody reads it again: a plain `fill` the compiler may leave out.
pub(crate) fn wipe(secret: &mut [u8]) {
    for b in secret {
        // SAFETY: `b` is a valid, exclusive reference.
        unsafe { std::ptr::write_volatile(b, 0) };
    }
    compiler_fence(Ordering::SeqCst);
}

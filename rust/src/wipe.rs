//! Overwrites secrets that nobody needs any more (SPEC 4, 5.1).

use chacha20poly1305::{ChaCha20Poly1305, KeyInit};
use std::sync::atomic::{Ordering, compiler_fence};

/// Fills `secret` with zeros, also if nobody reads it again: a plain `fill` the compiler may leave out.
pub(crate) fn wipe(secret: &mut [u8]) {
    for b in secret {
        // SAFETY: `b` is a valid, exclusive reference.
        unsafe { std::ptr::write_volatile(b, 0) };
    }
    compiler_fence(Ordering::SeqCst);
}

/// A cipher that overwrites its key when it is dropped (feature `zeroize` of the crate); in a box, so that
/// moving it leaves no copy behind.
pub(crate) fn boxed_aead(mut key: [u8; 32]) -> Box<ChaCha20Poly1305> {
    let aead = Box::new(ChaCha20Poly1305::new((&key).into()));
    wipe(&mut key);
    aead
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::mem::ManuallyDrop;

    /// Fails when the crate loses its feature `zeroize`.
    #[test]
    fn a_cipher_overwrites_its_key_in_the_end() {
        const SIZE: usize = size_of::<ChaCha20Poly1305>();
        let mut aead = ManuallyDrop::new(ChaCha20Poly1305::new(&[7; 32].into()));
        let at = (&raw const aead).cast::<[u8; SIZE]>();
        // SAFETY: the memory stays valid until the end; the key is stored as bytes or words without gaps.
        let there = unsafe { at.read_volatile() };
        assert!(there.windows(32).any(|w| w == [7; 32]));
        // SAFETY: dropped once.
        unsafe { ManuallyDrop::drop(&mut aead) };
        // SAFETY: as above.
        let after = unsafe { at.read_volatile() };
        assert!(!after.contains(&7));
    }
}

//! The node:crypto digests beyond the C runtime's MD5, SHA-1 and SHA-2 family: SHA-512/t,
//! SHA-3, the SHAKE XOFs, Keccak, RIPEMD-160, BLAKE2b-512, BLAKE2s-256 and SM3.
//!
//! The C side keeps each hasher in a fixed, 16-byte-aligned slot of its digest state and
//! duplicates that state bytewise (Hash.copy, HMAC pads, PBKDF2 iterations). Every hasher
//! is therefore plain data: no heap pointers, and no Drop beyond optional zeroing.

use core::mem::{align_of, size_of};
use digest::{Digest, ExtendableOutput, Update, XofReader};

pub const MAL_DIGEST_SHA3_224: u32 = 1;
pub const MAL_DIGEST_SHA3_256: u32 = 2;
pub const MAL_DIGEST_SHA3_384: u32 = 3;
pub const MAL_DIGEST_SHA3_512: u32 = 4;
pub const MAL_DIGEST_SHAKE128: u32 = 5;
pub const MAL_DIGEST_SHAKE256: u32 = 6;
pub const MAL_DIGEST_KECCAK_224: u32 = 7;
pub const MAL_DIGEST_KECCAK_256: u32 = 8;
pub const MAL_DIGEST_KECCAK_384: u32 = 9;
pub const MAL_DIGEST_KECCAK_512: u32 = 10;
pub const MAL_DIGEST_RIPEMD160: u32 = 11;
pub const MAL_DIGEST_BLAKE2B512: u32 = 12;
pub const MAL_DIGEST_BLAKE2S256: u32 = 13;
pub const MAL_DIGEST_SM3: u32 = 14;
pub const MAL_DIGEST_SHA512_224: u32 = 15;
pub const MAL_DIGEST_SHA512_256: u32 = 16;

/// Must match MAL_DIGEST_STATE_BYTES in mal_crypto_digest.h. Every Hash and HMAC carries
/// slots of this size, so it stays close to the largest hasher (the Keccak sponges).
pub const MAL_DIGEST_STATE_BYTES: usize = 224;

#[derive(Clone)]
enum Hasher {
    Sha3_224(sha3::Sha3_224),
    Sha3_256(sha3::Sha3_256),
    Sha3_384(sha3::Sha3_384),
    Sha3_512(sha3::Sha3_512),
    Shake128(shake::Shake128),
    Shake256(shake::Shake256),
    Keccak224(sha3::Keccak224),
    Keccak256(sha3::Keccak256),
    Keccak384(sha3::Keccak384),
    Keccak512(sha3::Keccak512),
    Ripemd160(ripemd::Ripemd160),
    Blake2b512(blake2::Blake2b512),
    Blake2s256(blake2::Blake2s256),
    Sm3(sm3::Sm3),
    Sha512_224(sha2::Sha512_224),
    Sha512_256(sha2::Sha512_256),
}

const _: () = assert!(size_of::<Hasher>() <= MAL_DIGEST_STATE_BYTES);
const _: () = assert!(align_of::<Hasher>() <= 16);

fn finish_fixed<D: Digest>(hasher: D, out: &mut [u8]) {
    let digest = hasher.finalize();
    let length = out.len().min(digest.len());
    out[..length].copy_from_slice(&digest[..length]);
}

fn finish_xof<X: ExtendableOutput>(hasher: X, out: &mut [u8]) {
    hasher.finalize_xof().read(out);
}

/// Starts `algorithm` in `state`, a MAL_DIGEST_STATE_BYTES slot aligned to 16 bytes.
/// Returns false for an unknown algorithm.
///
/// # Safety
/// `state` must be valid for MAL_DIGEST_STATE_BYTES writable bytes, aligned to 16.
#[no_mangle]
pub unsafe extern "C" fn mal_digest_init(algorithm: u32, state: *mut u8) -> bool {
    let hasher = match algorithm {
        MAL_DIGEST_SHA3_224 => Hasher::Sha3_224(Default::default()),
        MAL_DIGEST_SHA3_256 => Hasher::Sha3_256(Default::default()),
        MAL_DIGEST_SHA3_384 => Hasher::Sha3_384(Default::default()),
        MAL_DIGEST_SHA3_512 => Hasher::Sha3_512(Default::default()),
        MAL_DIGEST_SHAKE128 => Hasher::Shake128(Default::default()),
        MAL_DIGEST_SHAKE256 => Hasher::Shake256(Default::default()),
        MAL_DIGEST_KECCAK_224 => Hasher::Keccak224(Default::default()),
        MAL_DIGEST_KECCAK_256 => Hasher::Keccak256(Default::default()),
        MAL_DIGEST_KECCAK_384 => Hasher::Keccak384(Default::default()),
        MAL_DIGEST_KECCAK_512 => Hasher::Keccak512(Default::default()),
        MAL_DIGEST_RIPEMD160 => Hasher::Ripemd160(Default::default()),
        MAL_DIGEST_BLAKE2B512 => Hasher::Blake2b512(Default::default()),
        MAL_DIGEST_BLAKE2S256 => Hasher::Blake2s256(Default::default()),
        MAL_DIGEST_SM3 => Hasher::Sm3(Default::default()),
        MAL_DIGEST_SHA512_224 => Hasher::Sha512_224(Default::default()),
        MAL_DIGEST_SHA512_256 => Hasher::Sha512_256(Default::default()),
        _ => return false,
    };
    if state.is_null() {
        return false;
    }
    unsafe { core::ptr::write(state.cast::<Hasher>(), hasher) };
    true
}

/// # Safety
/// `state` holds a hasher from `mal_digest_init`; `data` is valid for `len` bytes.
#[no_mangle]
pub unsafe extern "C" fn mal_digest_update(state: *mut u8, data: *const u8, len: usize) {
    let Some(hasher) = (unsafe { state.cast::<Hasher>().as_mut() }) else {
        return;
    };
    let data = if data.is_null() || len == 0 {
        &[][..]
    } else {
        unsafe { core::slice::from_raw_parts(data, len) }
    };
    match hasher {
        Hasher::Sha3_224(h) => Digest::update(h, data),
        Hasher::Sha3_256(h) => Digest::update(h, data),
        Hasher::Sha3_384(h) => Digest::update(h, data),
        Hasher::Sha3_512(h) => Digest::update(h, data),
        Hasher::Shake128(h) => Update::update(h, data),
        Hasher::Shake256(h) => Update::update(h, data),
        Hasher::Keccak224(h) => Digest::update(h, data),
        Hasher::Keccak256(h) => Digest::update(h, data),
        Hasher::Keccak384(h) => Digest::update(h, data),
        Hasher::Keccak512(h) => Digest::update(h, data),
        Hasher::Ripemd160(h) => Digest::update(h, data),
        Hasher::Blake2b512(h) => Digest::update(h, data),
        Hasher::Blake2s256(h) => Digest::update(h, data),
        Hasher::Sm3(h) => Digest::update(h, data),
        Hasher::Sha512_224(h) => Digest::update(h, data),
        Hasher::Sha512_256(h) => Digest::update(h, data),
    }
}

/// Consumes the hasher in `state`: writes the digest's first `len` bytes, or an XOF's
/// first `len` output bytes. The slot holds no hasher afterwards until the next init.
///
/// # Safety
/// `state` holds a hasher from `mal_digest_init`; `out` is valid for `len` bytes.
#[no_mangle]
pub unsafe extern "C" fn mal_digest_finish(state: *mut u8, out: *mut u8, len: usize) {
    if state.is_null() || (out.is_null() && len != 0) {
        return;
    }
    let hasher = unsafe { core::ptr::read(state.cast::<Hasher>()) };
    let out = if len == 0 {
        &mut [][..]
    } else {
        unsafe { core::slice::from_raw_parts_mut(out, len) }
    };
    match hasher {
        Hasher::Sha3_224(h) => finish_fixed(h, out),
        Hasher::Sha3_256(h) => finish_fixed(h, out),
        Hasher::Sha3_384(h) => finish_fixed(h, out),
        Hasher::Sha3_512(h) => finish_fixed(h, out),
        Hasher::Shake128(h) => finish_xof(h, out),
        Hasher::Shake256(h) => finish_xof(h, out),
        Hasher::Keccak224(h) => finish_fixed(h, out),
        Hasher::Keccak256(h) => finish_fixed(h, out),
        Hasher::Keccak384(h) => finish_fixed(h, out),
        Hasher::Keccak512(h) => finish_fixed(h, out),
        Hasher::Ripemd160(h) => finish_fixed(h, out),
        Hasher::Blake2b512(h) => finish_fixed(h, out),
        Hasher::Blake2s256(h) => finish_fixed(h, out),
        Hasher::Sm3(h) => finish_fixed(h, out),
        Hasher::Sha512_224(h) => finish_fixed(h, out),
        Hasher::Sha512_256(h) => finish_fixed(h, out),
    }
}

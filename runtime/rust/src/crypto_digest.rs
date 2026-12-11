//! Every node:crypto digest except MD5, which the C runtime keeps.
//!
//! SHA-1, SHA-224 and SHA-256 compress through this module's own ARMv8 kernels where the
//! CPU has the SHA instructions; everything else, including those digests on other CPUs,
//! comes from RustCrypto, which detects x86 SHA-NI and the ARMv8 SHA-512 instructions at
//! runtime. ring would match the SHA-256 kernel, but hash-only programs deliberately link
//! without ring's native archive.
//!
//! SHA-1 and SHA-2 sit behind one dispatcher and the other digests behind a second, so a
//! program that only names SHA digests, such as fetch's integrity check, links none of
//! the other hashers.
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
pub const MAL_DIGEST_SHA1: u32 = 17;
pub const MAL_DIGEST_SHA224: u32 = 18;
pub const MAL_DIGEST_SHA256: u32 = 19;
pub const MAL_DIGEST_SHA384: u32 = 20;
pub const MAL_DIGEST_SHA512: u32 = 21;
pub const MAL_DIGEST_MD5_SHA1: u32 = 22;

/// Must match MAL_DIGEST_STATE_BYTES in mal_crypto_digest.h. Every Hash and HMAC carries
/// slots of this size, so it stays close to the largest hasher.
pub const MAL_DIGEST_STATE_BYTES: usize = 224;

#[derive(Clone)]
enum Hasher {
    Sha512_224(sha2::Sha512_224),
    Sha512_256(sha2::Sha512_256),
    Sha1(Sha1),
    Sha256(Sha256),
    Sha384(sha2::Sha384),
    Sha512(sha2::Sha512),
}

#[derive(Clone)]
enum ExtraHasher {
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
    /// The MD5 and SHA-1 digests concatenated, as TLS 1.0 signs; only short inputs.
    Md5Sha1(md5::Md5, Sha1),
}

const _: () = assert!(size_of::<Hasher>() <= MAL_DIGEST_STATE_BYTES);
const _: () = assert!(size_of::<ExtraHasher>() <= MAL_DIGEST_STATE_BYTES);

const _: () = assert!(align_of::<Hasher>() <= 16);
const _: () = assert!(align_of::<ExtraHasher>() <= 16);

const SHA1_INITIAL_STATE: [u32; 5] = [0x6745_2301, 0xefcd_ab89, 0x98ba_dcfe, 0x1032_5476, 0xc3d2_e1f0];
const SHA224_INITIAL_STATE: [u32; 8] = [
    0xc105_9ed8, 0x367c_d507, 0x3070_dd17, 0xf70e_5939, 0xffc0_0b31, 0x6858_1511, 0x64f9_8fa7,
    0xbefa_4fa4,
];
const SHA256_INITIAL_STATE: [u32; 8] = [
    0x6a09_e667, 0xbb67_ae85, 0x3c6e_f372, 0xa54f_f53a, 0x510e_527f, 0x9b05_688c, 0x1f83_d9ab,
    0x5be0_cd19,
];

/// A compression function over 64-byte blocks and a state of 32-bit words, digested big
/// endian: the shape SHA-1 and SHA-256 share, padding included.
trait BlockCompression: Clone + AsRef<[u32]> {
    fn compress(&mut self, blocks: &[[u8; 64]]);
}

impl BlockCompression for [u32; 5] {
    fn compress(&mut self, blocks: &[[u8; 64]]) {
        sha1_compress(self, blocks);
    }
}

impl BlockCompression for [u32; 8] {
    fn compress(&mut self, blocks: &[[u8; 64]]) {
        sha256_compress(self, blocks);
    }
}

/// A Merkle-Damgard hasher over `BlockCompression`. The digest is the first `out.len()`
/// bytes of the final state, which also gives SHA-224 as SHA-256 from its own initial state.
#[derive(Clone)]
struct BlockHasher<S: BlockCompression> {
    state: S,
    block: [u8; 64],
    buffered: usize,
    length: u64,
}

type Sha1 = BlockHasher<[u32; 5]>;
type Sha256 = BlockHasher<[u32; 8]>;

impl<S: BlockCompression> BlockHasher<S> {
    fn new(state: S) -> Self {
        Self { state, block: [0; 64], buffered: 0, length: 0 }
    }

    fn update(&mut self, mut data: &[u8]) {
        self.length = self.length.wrapping_add(data.len() as u64);
        if self.buffered > 0 {
            let take = data.len().min(64 - self.buffered);
            self.block[self.buffered..][..take].copy_from_slice(&data[..take]);
            self.buffered += take;
            data = &data[take..];
            if self.buffered < 64 {
                return;
            }
            self.state.compress(core::slice::from_ref(&self.block));
            self.buffered = 0;
        }
        let (blocks, tail) = data.as_chunks::<64>();
        self.state.compress(blocks);
        self.block[..tail.len()].copy_from_slice(tail);
        self.buffered = tail.len();
    }

    fn finish(mut self, out: &mut [u8]) {
        let mut padding = [0u8; 128];
        padding[..self.buffered].copy_from_slice(&self.block[..self.buffered]);
        padding[self.buffered] = 0x80;
        let end = if self.buffered < 56 { 64 } else { 128 };
        padding[end - 8..end].copy_from_slice(&self.length.wrapping_mul(8).to_be_bytes());
        self.state.compress(padding[..end].as_chunks::<64>().0);
        for (bytes, word) in out.chunks_mut(4).zip(self.state.as_ref()) {
            bytes.copy_from_slice(&word.to_be_bytes()[..bytes.len()]);
        }
    }
}

// Rust's `sha2` target feature, and the capability cpufeatures checks for it, covers the
// SHA-1 instructions as well as SHA-256's.
#[cfg(target_arch = "aarch64")]
cpufeatures::new!(sha2_instructions, "sha2");

fn sha1_compress(state: &mut [u32; 5], blocks: &[[u8; 64]]) {
    if blocks.is_empty() {
        return;
    }
    #[cfg(target_arch = "aarch64")]
    if sha2_instructions::get() {
        // SAFETY: the CPU has the SHA-1 instructions.
        return unsafe { sha1_armv8(state, blocks) };
    }
    sha1::block_api::compress(state, blocks);
}

fn sha256_compress(state: &mut [u32; 8], blocks: &[[u8; 64]]) {
    if blocks.is_empty() {
        return;
    }
    #[cfg(target_arch = "aarch64")]
    if sha2_instructions::get() {
        // SAFETY: the CPU has the SHA-256 instructions.
        return unsafe { sha256_armv8(state, blocks) };
    }
    sha2::block_api::compress256(state, blocks);
}

#[cfg(target_arch = "aarch64")]
#[rustfmt::skip]
const SHA256_ROUND_CONSTANTS: [u32; 64] = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

/// SHA-256 compression with the ARMv8 SHA-256 instructions. Each step of four rounds loads
/// the constants for the next step, starts expanding the message words four steps ahead
/// before the hash instructions and finishes after them. Assembly pins that order:
/// RustCrypto's intrinsics kernel, as LLVM schedules it, takes 15% more cycles per block
/// on Apple silicon, and this kernel matches OpenSSL's.
///
/// Registers: v0/v1 hold abcd/efgh, v2 a copy of abcd for SHA256H2, v4-v7 the message
/// schedule, v16/v17 alternate as the constant-plus-word operand, v18/v19 the state at the
/// start of the block. It leaves v8-v15, whose low halves are callee-saved, alone.
///
/// # Safety
/// The CPU must have the SHA-256 instructions, and `blocks` must not be empty.
#[cfg(target_arch = "aarch64")]
#[target_feature(enable = "sha2")]
unsafe fn sha256_armv8(state: &mut [u32; 8], blocks: &[[u8; 64]]) {
    unsafe {
        core::arch::asm!(
            "ld1 {{v0.4s, v1.4s}}, [{state}]",
            "2:",
            "ld1 {{v4.16b, v5.16b, v6.16b, v7.16b}}, [{data}], #64",
            "mov {k}, {constants}",
            "rev32 v4.16b, v4.16b",
            "rev32 v5.16b, v5.16b",
            "rev32 v6.16b, v6.16b",
            "rev32 v7.16b, v7.16b",
            "mov v18.16b, v0.16b",
            "mov v19.16b, v1.16b",
            "ld1 {{v16.4s}}, [{k}], #16",
            // Rounds 0-47, which also expand the message words for rounds 16-63.
            ".rept 3",
            "ld1 {{v17.4s}}, [{k}], #16",
            "add v16.4s, v16.4s, v4.4s",
            "sha256su0 v4.4s, v5.4s",
            "mov v2.16b, v0.16b",
            "sha256h q0, q1, v16.4s",
            "sha256h2 q1, q2, v16.4s",
            "sha256su1 v4.4s, v6.4s, v7.4s",
            "ld1 {{v16.4s}}, [{k}], #16",
            "add v17.4s, v17.4s, v5.4s",
            "sha256su0 v5.4s, v6.4s",
            "mov v2.16b, v0.16b",
            "sha256h q0, q1, v17.4s",
            "sha256h2 q1, q2, v17.4s",
            "sha256su1 v5.4s, v7.4s, v4.4s",
            "ld1 {{v17.4s}}, [{k}], #16",
            "add v16.4s, v16.4s, v6.4s",
            "sha256su0 v6.4s, v7.4s",
            "mov v2.16b, v0.16b",
            "sha256h q0, q1, v16.4s",
            "sha256h2 q1, q2, v16.4s",
            "sha256su1 v6.4s, v4.4s, v5.4s",
            "ld1 {{v16.4s}}, [{k}], #16",
            "add v17.4s, v17.4s, v7.4s",
            "sha256su0 v7.4s, v4.4s",
            "mov v2.16b, v0.16b",
            "sha256h q0, q1, v17.4s",
            "sha256h2 q1, q2, v17.4s",
            "sha256su1 v7.4s, v5.4s, v6.4s",
            ".endr",
            // Rounds 48-63.
            "ld1 {{v17.4s}}, [{k}], #16",
            "add v16.4s, v16.4s, v4.4s",
            "mov v2.16b, v0.16b",
            "sha256h q0, q1, v16.4s",
            "sha256h2 q1, q2, v16.4s",
            "ld1 {{v16.4s}}, [{k}], #16",
            "add v17.4s, v17.4s, v5.4s",
            "mov v2.16b, v0.16b",
            "sha256h q0, q1, v17.4s",
            "sha256h2 q1, q2, v17.4s",
            "ld1 {{v17.4s}}, [{k}]",
            "add v16.4s, v16.4s, v6.4s",
            "mov v2.16b, v0.16b",
            "sha256h q0, q1, v16.4s",
            "sha256h2 q1, q2, v16.4s",
            "add v17.4s, v17.4s, v7.4s",
            "mov v2.16b, v0.16b",
            "sha256h q0, q1, v17.4s",
            "sha256h2 q1, q2, v17.4s",
            "add v0.4s, v0.4s, v18.4s",
            "add v1.4s, v1.4s, v19.4s",
            "subs {blocks}, {blocks}, #1",
            "b.ne 2b",
            "st1 {{v0.4s, v1.4s}}, [{state}]",
            state = in(reg) state.as_mut_ptr(),
            data = inout(reg) blocks.as_ptr() => _,
            blocks = inout(reg) blocks.len() => _,
            constants = in(reg) SHA256_ROUND_CONSTANTS.as_ptr(),
            k = out(reg) _,
            out("v0") _, out("v1") _, out("v2") _,
            out("v4") _, out("v5") _, out("v6") _, out("v7") _,
            out("v16") _, out("v17") _, out("v18") _, out("v19") _,
            options(nostack),
        );
    }
}

#[cfg(target_arch = "aarch64")]
const SHA1_ROUND_CONSTANTS: [u32; 4] = [0x5a82_7999, 0x6ed9_eba1, 0x8f1b_bcdc, 0xca62_c1d6];

/// SHA-1 compression with the ARMv8 SHA-1 instructions. Each step of four rounds derives
/// the next E with SHA1H, hashes, then adds the round constant to the message words of two
/// steps ahead and continues their expansion. Assembly pins that order: LLVM moves the
/// expansion and the addition directly in front of the hash instruction that consumes them,
/// and RustCrypto's kernel takes 6% more cycles per block for it on Apple silicon.
///
/// Registers: v0 holds abcd, s1/s2 alternate as E, v4-v7 the message schedule, v16/v17
/// alternate as the constant-plus-word operand, v20-v23 the round constants, v24/v25 the
/// state at the start of the block. It leaves v8-v15, whose low halves are callee-saved,
/// alone.
///
/// # Safety
/// The CPU must have the SHA-1 instructions, and `blocks` must not be empty.
#[cfg(target_arch = "aarch64")]
#[target_feature(enable = "sha2")]
unsafe fn sha1_armv8(state: &mut [u32; 5], blocks: &[[u8; 64]]) {
    unsafe {
        core::arch::asm!(
            "ld1r {{v20.4s}}, [{constants}], #4",
            "ld1r {{v21.4s}}, [{constants}], #4",
            "ld1r {{v22.4s}}, [{constants}], #4",
            "ld1r {{v23.4s}}, [{constants}]",
            "ld1 {{v0.4s}}, [{state}]",
            "ldr s1, [{state}, #16]",
            "2:",
            "ld1 {{v4.16b, v5.16b, v6.16b, v7.16b}}, [{data}], #64",
            "mov v24.16b, v0.16b",
            "mov v25.16b, v1.16b",
            "rev32 v4.16b, v4.16b",
            "rev32 v5.16b, v5.16b",
            "rev32 v6.16b, v6.16b",
            "rev32 v7.16b, v7.16b",
            "add v16.4s, v4.4s, v20.4s",
            "add v17.4s, v5.4s, v20.4s",
            // Rounds 0-19: Ch.
            "sha1h s2, s0",
            "sha1c q0, s1, v16.4s",
            "add v16.4s, v6.4s, v20.4s",
            "sha1su0 v4.4s, v5.4s, v6.4s",
            "sha1h s1, s0",
            "sha1c q0, s2, v17.4s",
            "add v17.4s, v7.4s, v20.4s",
            "sha1su1 v4.4s, v7.4s",
            "sha1su0 v5.4s, v6.4s, v7.4s",
            "sha1h s2, s0",
            "sha1c q0, s1, v16.4s",
            "add v16.4s, v4.4s, v20.4s",
            "sha1su1 v5.4s, v4.4s",
            "sha1su0 v6.4s, v7.4s, v4.4s",
            "sha1h s1, s0",
            "sha1c q0, s2, v17.4s",
            "add v17.4s, v5.4s, v21.4s",
            "sha1su1 v6.4s, v5.4s",
            "sha1su0 v7.4s, v4.4s, v5.4s",
            "sha1h s2, s0",
            "sha1c q0, s1, v16.4s",
            "add v16.4s, v6.4s, v21.4s",
            "sha1su1 v7.4s, v6.4s",
            "sha1su0 v4.4s, v5.4s, v6.4s",
            // Rounds 20-39: parity.
            "sha1h s1, s0",
            "sha1p q0, s2, v17.4s",
            "add v17.4s, v7.4s, v21.4s",
            "sha1su1 v4.4s, v7.4s",
            "sha1su0 v5.4s, v6.4s, v7.4s",
            "sha1h s2, s0",
            "sha1p q0, s1, v16.4s",
            "add v16.4s, v4.4s, v21.4s",
            "sha1su1 v5.4s, v4.4s",
            "sha1su0 v6.4s, v7.4s, v4.4s",
            "sha1h s1, s0",
            "sha1p q0, s2, v17.4s",
            "add v17.4s, v5.4s, v21.4s",
            "sha1su1 v6.4s, v5.4s",
            "sha1su0 v7.4s, v4.4s, v5.4s",
            "sha1h s2, s0",
            "sha1p q0, s1, v16.4s",
            "add v16.4s, v6.4s, v22.4s",
            "sha1su1 v7.4s, v6.4s",
            "sha1su0 v4.4s, v5.4s, v6.4s",
            "sha1h s1, s0",
            "sha1p q0, s2, v17.4s",
            "add v17.4s, v7.4s, v22.4s",
            "sha1su1 v4.4s, v7.4s",
            "sha1su0 v5.4s, v6.4s, v7.4s",
            // Rounds 40-59: Maj.
            "sha1h s2, s0",
            "sha1m q0, s1, v16.4s",
            "add v16.4s, v4.4s, v22.4s",
            "sha1su1 v5.4s, v4.4s",
            "sha1su0 v6.4s, v7.4s, v4.4s",
            "sha1h s1, s0",
            "sha1m q0, s2, v17.4s",
            "add v17.4s, v5.4s, v22.4s",
            "sha1su1 v6.4s, v5.4s",
            "sha1su0 v7.4s, v4.4s, v5.4s",
            "sha1h s2, s0",
            "sha1m q0, s1, v16.4s",
            "add v16.4s, v6.4s, v22.4s",
            "sha1su1 v7.4s, v6.4s",
            "sha1su0 v4.4s, v5.4s, v6.4s",
            "sha1h s1, s0",
            "sha1m q0, s2, v17.4s",
            "add v17.4s, v7.4s, v23.4s",
            "sha1su1 v4.4s, v7.4s",
            "sha1su0 v5.4s, v6.4s, v7.4s",
            "sha1h s2, s0",
            "sha1m q0, s1, v16.4s",
            "add v16.4s, v4.4s, v23.4s",
            "sha1su1 v5.4s, v4.4s",
            "sha1su0 v6.4s, v7.4s, v4.4s",
            // Rounds 60-79: parity.
            "sha1h s1, s0",
            "sha1p q0, s2, v17.4s",
            "add v17.4s, v5.4s, v23.4s",
            "sha1su1 v6.4s, v5.4s",
            "sha1su0 v7.4s, v4.4s, v5.4s",
            "sha1h s2, s0",
            "sha1p q0, s1, v16.4s",
            "add v16.4s, v6.4s, v23.4s",
            "sha1su1 v7.4s, v6.4s",
            "sha1h s1, s0",
            "sha1p q0, s2, v17.4s",
            "add v17.4s, v7.4s, v23.4s",
            "sha1h s2, s0",
            "sha1p q0, s1, v16.4s",
            "sha1h s1, s0",
            "sha1p q0, s2, v17.4s",
            "add v0.4s, v0.4s, v24.4s",
            "add v1.4s, v1.4s, v25.4s",
            "subs {blocks}, {blocks}, #1",
            "b.ne 2b",
            "st1 {{v0.4s}}, [{state}]",
            "str s1, [{state}, #16]",
            state = in(reg) state.as_mut_ptr(),
            data = inout(reg) blocks.as_ptr() => _,
            blocks = inout(reg) blocks.len() => _,
            constants = inout(reg) SHA1_ROUND_CONSTANTS.as_ptr() => _,
            out("v0") _, out("v1") _, out("v2") _,
            out("v4") _, out("v5") _, out("v6") _, out("v7") _,
            out("v16") _, out("v17") _,
            out("v20") _, out("v21") _, out("v22") _, out("v23") _, out("v24") _, out("v25") _,
            options(nostack),
        );
    }
}

fn finish_fixed<D: Digest>(hasher: D, out: &mut [u8]) {
    let digest = hasher.finalize();
    let length = out.len().min(digest.len());
    out[..length].copy_from_slice(&digest[..length]);
}

fn finish_xof<X: ExtendableOutput>(hasher: X, out: &mut [u8]) {
    hasher.finalize_xof().read(out);
}

/// Starts the SHA-1 or SHA-2 `algorithm` in `state`, a MAL_DIGEST_STATE_BYTES slot aligned
/// to 16 bytes. Returns false for any other algorithm.
///
/// # Safety
/// `state` must be valid for MAL_DIGEST_STATE_BYTES writable bytes, aligned to 16.
#[no_mangle]
pub unsafe extern "C" fn mal_digest_init(algorithm: u32, state: *mut u8) -> bool {
    let hasher = match algorithm {
        MAL_DIGEST_SHA512_224 => Hasher::Sha512_224(Default::default()),
        MAL_DIGEST_SHA512_256 => Hasher::Sha512_256(Default::default()),
        MAL_DIGEST_SHA1 => Hasher::Sha1(Sha1::new(SHA1_INITIAL_STATE)),
        MAL_DIGEST_SHA224 => Hasher::Sha256(Sha256::new(SHA224_INITIAL_STATE)),
        MAL_DIGEST_SHA256 => Hasher::Sha256(Sha256::new(SHA256_INITIAL_STATE)),
        MAL_DIGEST_SHA384 => Hasher::Sha384(Default::default()),
        MAL_DIGEST_SHA512 => Hasher::Sha512(Default::default()),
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
    let data = unsafe { input(data, len) };
    match hasher {
        Hasher::Sha512_224(h) => Digest::update(h, data),
        Hasher::Sha512_256(h) => Digest::update(h, data),
        Hasher::Sha1(h) => h.update(data),
        Hasher::Sha256(h) => h.update(data),
        Hasher::Sha384(h) => Digest::update(h, data),
        Hasher::Sha512(h) => Digest::update(h, data),
    }
}

/// Consumes the hasher in `state` and writes the digest's first `len` bytes. The slot holds
/// no hasher afterwards until the next init.
///
/// # Safety
/// `state` holds a hasher from `mal_digest_init`; `out` is valid for `len` bytes.
#[no_mangle]
pub unsafe extern "C" fn mal_digest_finish(state: *mut u8, out: *mut u8, len: usize) {
    if state.is_null() || (out.is_null() && len != 0) {
        return;
    }
    let hasher = unsafe { core::ptr::read(state.cast::<Hasher>()) };
    let out = unsafe { output(out, len) };
    match hasher {
        Hasher::Sha512_224(h) => finish_fixed(h, out),
        Hasher::Sha512_256(h) => finish_fixed(h, out),
        Hasher::Sha1(h) => h.finish(out),
        Hasher::Sha256(h) => h.finish(out),
        Hasher::Sha384(h) => finish_fixed(h, out),
        Hasher::Sha512(h) => finish_fixed(h, out),
    }
}

/// `mal_digest_init` for every algorithm but SHA-1 and SHA-2.
///
/// # Safety
/// As `mal_digest_init`.
#[no_mangle]
pub unsafe extern "C" fn mal_digest_extra_init(algorithm: u32, state: *mut u8) -> bool {
    let hasher = match algorithm {
        MAL_DIGEST_SHA3_224 => ExtraHasher::Sha3_224(Default::default()),
        MAL_DIGEST_SHA3_256 => ExtraHasher::Sha3_256(Default::default()),
        MAL_DIGEST_SHA3_384 => ExtraHasher::Sha3_384(Default::default()),
        MAL_DIGEST_SHA3_512 => ExtraHasher::Sha3_512(Default::default()),
        MAL_DIGEST_SHAKE128 => ExtraHasher::Shake128(Default::default()),
        MAL_DIGEST_SHAKE256 => ExtraHasher::Shake256(Default::default()),
        MAL_DIGEST_KECCAK_224 => ExtraHasher::Keccak224(Default::default()),
        MAL_DIGEST_KECCAK_256 => ExtraHasher::Keccak256(Default::default()),
        MAL_DIGEST_KECCAK_384 => ExtraHasher::Keccak384(Default::default()),
        MAL_DIGEST_KECCAK_512 => ExtraHasher::Keccak512(Default::default()),
        MAL_DIGEST_RIPEMD160 => ExtraHasher::Ripemd160(Default::default()),
        MAL_DIGEST_BLAKE2B512 => ExtraHasher::Blake2b512(Default::default()),
        MAL_DIGEST_BLAKE2S256 => ExtraHasher::Blake2s256(Default::default()),
        MAL_DIGEST_SM3 => ExtraHasher::Sm3(Default::default()),
        MAL_DIGEST_MD5_SHA1 => {
            ExtraHasher::Md5Sha1(Default::default(), Sha1::new(SHA1_INITIAL_STATE))
        }
        _ => return false,
    };
    if state.is_null() {
        return false;
    }
    unsafe { core::ptr::write(state.cast::<ExtraHasher>(), hasher) };
    true
}

/// # Safety
/// `state` holds a hasher from `mal_digest_extra_init`; `data` is valid for `len` bytes.
#[no_mangle]
pub unsafe extern "C" fn mal_digest_extra_update(state: *mut u8, data: *const u8, len: usize) {
    let Some(hasher) = (unsafe { state.cast::<ExtraHasher>().as_mut() }) else {
        return;
    };
    let data = unsafe { input(data, len) };
    match hasher {
        ExtraHasher::Sha3_224(h) => Digest::update(h, data),
        ExtraHasher::Sha3_256(h) => Digest::update(h, data),
        ExtraHasher::Sha3_384(h) => Digest::update(h, data),
        ExtraHasher::Sha3_512(h) => Digest::update(h, data),
        ExtraHasher::Shake128(h) => Update::update(h, data),
        ExtraHasher::Shake256(h) => Update::update(h, data),
        ExtraHasher::Keccak224(h) => Digest::update(h, data),
        ExtraHasher::Keccak256(h) => Digest::update(h, data),
        ExtraHasher::Keccak384(h) => Digest::update(h, data),
        ExtraHasher::Keccak512(h) => Digest::update(h, data),
        ExtraHasher::Ripemd160(h) => Digest::update(h, data),
        ExtraHasher::Blake2b512(h) => Digest::update(h, data),
        ExtraHasher::Blake2s256(h) => Digest::update(h, data),
        ExtraHasher::Sm3(h) => Digest::update(h, data),
        ExtraHasher::Md5Sha1(md5, sha1) => {
            Digest::update(md5, data);
            sha1.update(data);
        }
    }
}

/// `mal_digest_finish` for a hasher from `mal_digest_extra_init`; an XOF writes its first
/// `len` output bytes.
///
/// # Safety
/// `state` holds a hasher from `mal_digest_extra_init`; `out` is valid for `len` bytes.
#[no_mangle]
pub unsafe extern "C" fn mal_digest_extra_finish(state: *mut u8, out: *mut u8, len: usize) {
    if state.is_null() || (out.is_null() && len != 0) {
        return;
    }
    let hasher = unsafe { core::ptr::read(state.cast::<ExtraHasher>()) };
    let out = unsafe { output(out, len) };
    match hasher {
        ExtraHasher::Sha3_224(h) => finish_fixed(h, out),
        ExtraHasher::Sha3_256(h) => finish_fixed(h, out),
        ExtraHasher::Sha3_384(h) => finish_fixed(h, out),
        ExtraHasher::Sha3_512(h) => finish_fixed(h, out),
        ExtraHasher::Shake128(h) => finish_xof(h, out),
        ExtraHasher::Shake256(h) => finish_xof(h, out),
        ExtraHasher::Keccak224(h) => finish_fixed(h, out),
        ExtraHasher::Keccak256(h) => finish_fixed(h, out),
        ExtraHasher::Keccak384(h) => finish_fixed(h, out),
        ExtraHasher::Keccak512(h) => finish_fixed(h, out),
        ExtraHasher::Ripemd160(h) => finish_fixed(h, out),
        ExtraHasher::Blake2b512(h) => finish_fixed(h, out),
        ExtraHasher::Blake2s256(h) => finish_fixed(h, out),
        ExtraHasher::Sm3(h) => finish_fixed(h, out),
        ExtraHasher::Md5Sha1(md5, sha1) => {
            let (head, tail) = out.split_at_mut(out.len().min(16));
            finish_fixed(md5, head);
            sha1.finish(tail);
        }
    }
}

/// # Safety
/// `data` is null or valid for `len` bytes.
unsafe fn input<'a>(data: *const u8, len: usize) -> &'a [u8] {
    if data.is_null() || len == 0 {
        &[]
    } else {
        unsafe { core::slice::from_raw_parts(data, len) }
    }
}

/// # Safety
/// `out` is valid for `len` writable bytes when `len` is not zero.
unsafe fn output<'a>(out: *mut u8, len: usize) -> &'a mut [u8] {
    if len == 0 {
        &mut []
    } else {
        unsafe { core::slice::from_raw_parts_mut(out, len) }
    }
}

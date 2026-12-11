//! Streaming symmetric ciphers for node:crypto's Cipheriv/Decipheriv.
//!
//! GCM and ChaCha20-Poly1305 are composed from their stream cipher and
//! universal hash so `update` emits output as it goes; only CBC's partial
//! block (and, when decrypting with padding, the last full block) is held back.
//! Both AEADs alternate cipher and MAC over at most a kilobyte at a time, so the
//! MAC reads ciphertext still in L1 and the CPU overlaps the two; whole-update
//! passes ran at two thirds of the speed.
//! Pointers are borrowed for one call; no message string crosses the ABI.

use aes::cipher::{BlockCipherDecrypt, BlockCipherEncrypt, KeyInit};
use aes::{Aes128, Aes192, Aes256};
use des::{TdesEde2, TdesEde3};
#[cfg(not(target_arch = "aarch64"))]
use chacha20::{
    cipher::{KeyIvInit, StreamCipher},
    ChaCha20,
};
use ghash::GHash;
use poly1305::universal_hash::UniversalHash;
use zeroize::Zeroize;

/// RustCrypto's Poly1305 has an AVX2 backend for x86; elsewhere it computes with 26-bit
/// limbs, at half the speed of the 64-bit limbs in `Poly1305Wide`.
#[cfg(any(target_arch = "x86", target_arch = "x86_64"))]
type Poly1305 = poly1305::Poly1305;
#[cfg(not(any(target_arch = "x86", target_arch = "x86_64")))]
type Poly1305 = Poly1305Wide;

fn poly1305_new(key: &[u8; 32]) -> Poly1305 {
    #[cfg(any(target_arch = "x86", target_arch = "x86_64"))]
    return poly1305::Poly1305::new(key.into());
    #[cfg(not(any(target_arch = "x86", target_arch = "x86_64")))]
    return Poly1305Wide::new(key);
}

pub const MAL_CIPHER_OK: i32 = 0;
pub const MAL_CIPHER_INVALID_KEY: i32 = 1;
pub const MAL_CIPHER_INVALID_IV: i32 = 2;
pub const MAL_CIPHER_BAD_DECRYPT: i32 = 3;
pub const MAL_CIPHER_AUTH_FAILED: i32 = 4;
pub const MAL_CIPHER_INVALID_STATE: i32 = 5;
pub const MAL_CIPHER_UNKNOWN: i32 = 6;
pub const MAL_CIPHER_WRONG_FINAL_BLOCK_LENGTH: i32 = 7;
pub const MAL_CIPHER_BUFFER_TOO_SMALL: i32 = 8;
pub const MAL_CIPHER_INVALID_MESSAGE_LENGTH: i32 = 9;

enum Block {
    A128(Aes128),
    A192(Aes192),
    A256(Aes256),
    Ede3(TdesEde3),
    Ede2(TdesEde2),
}

impl Block {
    fn new(key: &[u8]) -> Option<Block> {
        match key.len() {
            16 => Aes128::new_from_slice(key).ok().map(Block::A128),
            24 => Aes192::new_from_slice(key).ok().map(Block::A192),
            32 => Aes256::new_from_slice(key).ok().map(Block::A256),
            _ => None,
        }
    }

    fn new_des(key: &[u8]) -> Option<Block> {
        match key.len() {
            24 => TdesEde3::new_from_slice(key).ok().map(Block::Ede3),
            16 => TdesEde2::new_from_slice(key).ok().map(Block::Ede2),
            _ => None,
        }
    }

    fn size(&self) -> usize {
        match self {
            Block::Ede3(_) | Block::Ede2(_) => 8,
            _ => 16,
        }
    }

    /// Encrypts AES blocks in parallel; DES never reaches the modes that call this.
    fn encrypt_blocks(&self, blocks: &mut [aes::Block]) {
        match self {
            Block::A128(c) => c.encrypt_blocks(blocks),
            Block::A192(c) => c.encrypt_blocks(blocks),
            Block::A256(c) => c.encrypt_blocks(blocks),
            Block::Ede3(_) | Block::Ede2(_) => unreachable!("DES has no counter mode"),
        }
    }

    /// Encrypts the first `size()` bytes of `block`.
    fn encrypt(&self, block: &mut [u8; 16]) {
        match self {
            Block::A128(c) => c.encrypt_block(block.into()),
            Block::A192(c) => c.encrypt_block(block.into()),
            Block::A256(c) => c.encrypt_block(block.into()),
            Block::Ede3(c) => c.encrypt_block(half(block).into()),
            Block::Ede2(c) => c.encrypt_block(half(block).into()),
        }
    }

    fn decrypt(&self, block: &mut [u8; 16]) {
        match self {
            Block::A128(c) => c.decrypt_block(block.into()),
            Block::A192(c) => c.decrypt_block(block.into()),
            Block::A256(c) => c.decrypt_block(block.into()),
            Block::Ede3(c) => c.decrypt_block(half(block).into()),
            Block::Ede2(c) => c.decrypt_block(half(block).into()),
        }
    }
}

fn half(block: &mut [u8; 16]) -> &mut [u8; 8] {
    (&mut block[..8]).try_into().unwrap()
}

/// AES blocks counter mode encrypts per step while GHASH reads the ciphertext: sixteen keep
/// the AES pipeline full while the chunk stays in L1; 64 ran 20% slower. Plain CTR takes
/// an update's whole blocks in one step.
const CTR_CHUNK_BLOCKS: usize = 16;

/// AES in counter mode: CTR's 128-bit big-endian counter, or GCM's 32-bit one after the
/// IV-derived prefix. Built here rather than from the ctr crate, whose per-call keystream
/// buffering ran 15% slower at GCM's 256-byte steps; whole-update CTR runs alike either way.
struct CounterMode {
    block: Block,
    #[cfg(target_arch = "aarch64")]
    fused: Option<aes_ctr_armv8::Keys>,
    counter: u128,
    /// The counter bits that increment; the rest stay fixed.
    increment: u128,
    keystream: [u8; 16],
    /// Keystream bytes already used; 16 when none are left.
    used: usize,
}

impl CounterMode {
    /// `key` is the AES key `block` was made from.
    fn new(block: Block, key: &[u8], counter: [u8; 16], increment: u128) -> CounterMode {
        #[cfg(not(target_arch = "aarch64"))]
        let _ = key;
        CounterMode {
            #[cfg(target_arch = "aarch64")]
            fused: aes_ctr_armv8::Keys::new(key),
            block,
            counter: u128::from_be_bytes(counter),
            increment,
            keystream: [0; 16],
            used: 16,
        }
    }

    fn next_counter(&mut self) -> [u8; 16] {
        step_counter(&mut self.counter, self.increment)
    }

    /// XORs `count` whole keystream blocks from the counter into `out`. `input` and `out` may
    /// be the same block range, but no other overlap.
    ///
    /// # Safety
    /// Both pointers address `count * 16` bytes.
    unsafe fn xor_blocks(&mut self, input: *const u8, out: *mut u8, count: usize) {
        #[cfg(target_arch = "aarch64")]
        if let Some(keys) = &self.fused {
            // SAFETY: the caller's ranges; `keys` exists only on a CPU with the AES instructions.
            return unsafe { keys.xor_keystream(&mut self.counter, self.increment, input, out, count) };
        }
        let mut blocks = [aes::Block::default(); CTR_CHUNK_BLOCKS];
        let mut done = 0;
        while done < count {
            let batch = (count - done).min(CTR_CHUNK_BLOCKS);
            for block in &mut blocks[..batch] {
                *block = self.next_counter().into();
            }
            self.block.encrypt_blocks(&mut blocks[..batch]);
            for (index, keystream) in blocks[..batch].iter().enumerate() {
                let at = (done + index) * 16;
                // SAFETY: block `done + index` lies inside both of the caller's ranges.
                unsafe {
                    let value = core::ptr::read_unaligned(input.add(at) as *const u128);
                    let keystream = u128::from_ne_bytes(keystream.0);
                    core::ptr::write_unaligned(out.add(at) as *mut u128, value ^ keystream);
                }
            }
            done += batch;
        }
        blocks.zeroize();
    }

    /// Writes `input` XOR the keystream to `out` and hands each chunk's ciphertext to `mac`
    /// while it is still in L1.
    fn apply(&mut self, encrypt: bool, input: &[u8], out: &mut [u8], mut mac: Option<&mut Mac<GHash>>) {
        let step = if mac.is_some() { CTR_CHUNK_BLOCKS } else { usize::MAX };
        let mut absorb = |data: &[u8]| {
            if let Some(mac) = mac.as_deref_mut() {
                mac.absorb(data);
            }
        };
        let mut done = 0;
        if self.used < 16 {
            let take = (16 - self.used).min(input.len());
            xor_into(&mut out[..take], &input[..take], &self.keystream[self.used..self.used + take]);
            self.used += take;
            absorb(if encrypt { &out[..take] } else { &input[..take] });
            done = take;
        }
        while input.len() - done >= 16 {
            let count = ((input.len() - done) / 16).min(step);
            let end = done + count * 16;
            if !encrypt {
                absorb(&input[done..end]);
            }
            // SAFETY: both slices hold the `count` blocks from `done`.
            unsafe { self.xor_blocks(input[done..end].as_ptr(), out[done..end].as_mut_ptr(), count) };
            if encrypt {
                absorb(&out[done..end]);
            }
            done = end;
        }
        if done < input.len() {
            self.keystream = self.next_counter();
            self.block.encrypt(&mut self.keystream);
            let rest = input.len() - done;
            xor_into(&mut out[done..], &input[done..], &self.keystream[..rest]);
            self.used = rest;
            absorb(if encrypt { &out[done..] } else { &input[done..] });
        }
    }

    /// `apply` over `data` in place: `mac` takes each chunk's ciphertext before a decrypting
    /// XOR and after an encrypting one.
    fn apply_in_place(&mut self, encrypt: bool, data: &mut [u8], mut mac: Option<&mut Mac<GHash>>) {
        let step = if mac.is_some() { CTR_CHUNK_BLOCKS } else { usize::MAX };
        let mut absorb = |data: &[u8]| {
            if let Some(mac) = mac.as_deref_mut() {
                mac.absorb(data);
            }
        };
        let mut done = 0;
        if self.used < 16 {
            let take = (16 - self.used).min(data.len());
            if !encrypt {
                absorb(&data[..take]);
            }
            xor_in_place(&mut data[..take], &self.keystream[self.used..self.used + take]);
            if encrypt {
                absorb(&data[..take]);
            }
            self.used += take;
            done = take;
        }
        while data.len() - done >= 16 {
            let count = ((data.len() - done) / 16).min(step);
            let end = done + count * 16;
            if !encrypt {
                absorb(&data[done..end]);
            }
            let blocks = data[done..end].as_mut_ptr();
            // SAFETY: the slice holds the `count` blocks from `done`, read and written in place.
            unsafe { self.xor_blocks(blocks, blocks, count) };
            if encrypt {
                absorb(&data[done..end]);
            }
            done = end;
        }
        if done < data.len() {
            self.keystream = self.next_counter();
            self.block.encrypt(&mut self.keystream);
            let rest = data.len() - done;
            if !encrypt {
                absorb(&data[done..]);
            }
            xor_in_place(&mut data[done..], &self.keystream[..rest]);
            if encrypt {
                absorb(&data[done..]);
            }
            self.used = rest;
        }
    }
}

/// Returns the counter block and advances the bits of `counter` that `increment` selects.
fn step_counter(counter: &mut u128, increment: u128) -> [u8; 16] {
    let block = counter.to_be_bytes();
    *counter = (*counter & !increment) | (counter.wrapping_add(1) & increment);
    block
}

#[cfg(target_arch = "aarch64")]
cpufeatures::new!(aes_instructions, "aes");

/// AES counter mode on the ARMv8 AES instructions, with the counter, the cipher and the XOR
/// fused per batch of eight blocks and the round keys held in registers, as OpenSSL's
/// `aes_v8_ctr32_encrypt_blocks` does. The aes crate keeps its key schedule private and
/// encrypts blocks the caller stores and reloads; that glue took as long as the AES rounds.
#[cfg(target_arch = "aarch64")]
mod aes_ctr_armv8 {
    use super::step_counter;
    use core::arch::aarch64::*;
    use zeroize::Zeroize;

    /// The encryption key schedule; exists only on a CPU with the AES instructions.
    pub(super) struct Keys {
        round_keys: [[u8; 16]; 15],
        rounds: usize,
    }

    impl Drop for Keys {
        fn drop(&mut self) {
            self.round_keys.zeroize();
        }
    }

    impl Keys {
        pub(super) fn new(key: &[u8]) -> Option<Keys> {
            if !matches!(key.len(), 16 | 24 | 32) || !super::aes_instructions::get() {
                return None;
            }
            // SAFETY: the CPU has the AES instructions.
            Some(unsafe { expand(key) })
        }

        /// # Safety
        /// `input` and `out` address `count * 16` bytes and are equal or disjoint.
        pub(super) unsafe fn xor_keystream(
            &self,
            counter: &mut u128,
            increment: u128,
            input: *const u8,
            out: *mut u8,
            count: usize,
        ) {
            // SAFETY: `self` exists only on a CPU with the AES instructions; the caller's ranges.
            unsafe {
                match self.rounds {
                    10 => xor_keystream::<10>(self, counter, increment, input, out, count),
                    12 => xor_keystream::<12>(self, counter, increment, input, out, count),
                    _ => xor_keystream::<14>(self, counter, increment, input, out, count),
                }
            }
        }
    }

    /// SubWord: AESE with a zero round key applies SubBytes after ShiftRows, which only
    /// moves bytes between columns, and every column holds `word`.
    #[target_feature(enable = "aes")]
    unsafe fn sub_word(word: u32) -> u32 {
        let state = vaeseq_u8(vreinterpretq_u8_u32(vdupq_n_u32(word)), vdupq_n_u8(0));
        vgetq_lane_u32::<0>(vreinterpretq_u32_u8(state))
    }

    /// FIPS 197 KeyExpansion, with words in little-endian byte order.
    #[target_feature(enable = "aes")]
    unsafe fn expand(key: &[u8]) -> Keys {
        let length = key.len() / 4;
        let rounds = length + 6;
        let mut words = [0u32; 60];
        for (word, bytes) in words.iter_mut().zip(key.chunks_exact(4)) {
            *word = u32::from_le_bytes(bytes.try_into().unwrap());
        }
        let mut rcon = 1u32;
        for i in length..4 * (rounds + 1) {
            let mut word = words[i - 1];
            if i % length == 0 {
                word = unsafe { sub_word(word.rotate_right(8)) } ^ rcon;
                rcon = (rcon << 1) ^ ((rcon >> 7) * 0x11b);
            } else if length == 8 && i % length == 4 {
                word = unsafe { sub_word(word) };
            }
            words[i] = words[i - length] ^ word;
        }
        let mut round_keys = [[0u8; 16]; 15];
        for (round_key, words) in round_keys.iter_mut().zip(words.chunks_exact(4)) {
            for (bytes, word) in round_key.chunks_exact_mut(4).zip(words) {
                bytes.copy_from_slice(&word.to_le_bytes());
            }
        }
        words.zeroize();
        Keys { round_keys, rounds }
    }

    #[inline(always)]
    unsafe fn encrypt<const ROUNDS: usize, const N: usize>(
        keys: &[uint8x16_t; 15],
        states: &mut [uint8x16_t; N],
    ) {
        // SAFETY: inlined only into the kernel, which requires the AES instructions.
        unsafe {
            for key in &keys[..ROUNDS - 1] {
                for state in states.iter_mut() {
                    *state = vaesmcq_u8(vaeseq_u8(*state, *key));
                }
            }
            for state in states.iter_mut() {
                *state = veorq_u8(vaeseq_u8(*state, keys[ROUNDS - 1]), keys[ROUNDS]);
            }
        }
    }

    #[target_feature(enable = "aes")]
    unsafe fn xor_keystream<const ROUNDS: usize>(
        schedule: &Keys,
        counter: &mut u128,
        increment: u128,
        input: *const u8,
        out: *mut u8,
        count: usize,
    ) {
        let mut keys = [vdupq_n_u8(0); 15];
        for (key, bytes) in keys.iter_mut().zip(&schedule.round_keys[..=ROUNDS]) {
            *key = unsafe { vld1q_u8(bytes.as_ptr()) };
        }
        let mut done = 0;
        while count - done >= 8 {
            let mut states = [vdupq_n_u8(0); 8];
            let low = *counter as u32;
            // Without a carry out of the low 32 bits, which both CTR's and GCM's counters
            // increment alike, the eight counter blocks differ only in their last word.
            if low <= u32::MAX - 8 {
                let prefix = vreinterpretq_u32_u8(unsafe { vld1q_u8(counter.to_be_bytes().as_ptr()) });
                for (index, state) in states.iter_mut().enumerate() {
                    let word = (low + index as u32).swap_bytes();
                    *state = vreinterpretq_u8_u32(vsetq_lane_u32::<3>(word, prefix));
                }
                *counter += 8;
            } else {
                for state in &mut states {
                    *state = unsafe { vld1q_u8(step_counter(counter, increment).as_ptr()) };
                }
            }
            unsafe { encrypt::<ROUNDS, 8>(&keys, &mut states) };
            for (index, state) in states.iter().enumerate() {
                let at = (done + index) * 16;
                unsafe { vst1q_u8(out.add(at), veorq_u8(*state, vld1q_u8(input.add(at)))) };
            }
            done += 8;
        }
        while done < count {
            let mut state = [unsafe { vld1q_u8(step_counter(counter, increment).as_ptr()) }];
            unsafe { encrypt::<ROUNDS, 1>(&keys, &mut state) };
            let at = done * 16;
            unsafe { vst1q_u8(out.add(at), veorq_u8(state[0], vld1q_u8(input.add(at)))) };
            done += 1;
        }
    }
}

/// ChaCha20-Poly1305 bytes per cipher/MAC step where the chacha20 crate supplies the cipher:
/// whole batches for its four-block vector backends.
#[cfg(not(target_arch = "aarch64"))]
const CHACHA_CHUNK_BYTES: usize = 1024;

/// The ChaCha20 keystream (RFC 8439), from block 0 on. Block 0 keys Poly1305 and data starts
/// at block 1.
#[cfg(not(target_arch = "aarch64"))]
struct ChaChaStream(ChaCha20);

#[cfg(not(target_arch = "aarch64"))]
impl ChaChaStream {
    fn new(key: &[u8; 32], nonce: &[u8; 12]) -> Self {
        ChaChaStream(ChaCha20::new(key.into(), nonce.into()))
    }

    fn poly1305_key(&mut self) -> [u8; 32] {
        let mut block0 = [0u8; 64];
        self.0.apply_keystream(&mut block0);
        let mut key = [0u8; 32];
        key.copy_from_slice(&block0[..32]);
        block0.zeroize();
        key
    }

    fn apply(&mut self, encrypt: bool, input: &[u8], out: &mut [u8], mac: &mut Mac<Poly1305>) {
        for (chunk, out) in input.chunks(CHACHA_CHUNK_BYTES).zip(out.chunks_mut(CHACHA_CHUNK_BYTES)) {
            let out = &mut out[..chunk.len()];
            if !encrypt {
                mac.absorb(chunk);
            }
            self.0.apply_keystream_b2b(chunk, out);
            if encrypt {
                mac.absorb(out);
            }
        }
    }
}

/// The ChaCha20 keystream (RFC 8439), from block 0 on, eight blocks per NEON pass with
/// Poly1305 absorbing between the double rounds. The vector units run the cipher while the
/// scalar multiplier runs the MAC; the chacha20 crate's NEON passes, with the MAC after
/// each kilobyte, ran at about 60% of this speed.
#[cfg(target_arch = "aarch64")]
struct ChaChaStream {
    /// The input block; word 12, the block counter, names the next block to generate.
    state: [u32; 16],
    keystream: [u8; CHACHA_BATCH_BYTES],
    used: usize,
}

#[cfg(target_arch = "aarch64")]
const CHACHA_BATCH_BYTES: usize = 512;

#[cfg(target_arch = "aarch64")]
impl ChaChaStream {
    fn new(key: &[u8; 32], nonce: &[u8; 12]) -> Self {
        let mut state = [0x6170_7865, 0x3320_646e, 0x7962_2d32, 0x6b20_6574, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
        for (word, bytes) in state[4..12].iter_mut().zip(key.chunks_exact(4)) {
            *word = u32::from_le_bytes(bytes.try_into().unwrap());
        }
        for (word, bytes) in state[13..].iter_mut().zip(nonce.chunks_exact(4)) {
            *word = u32::from_le_bytes(bytes.try_into().unwrap());
        }
        let mut stream = ChaChaStream { state, keystream: [0; CHACHA_BATCH_BYTES], used: CHACHA_BATCH_BYTES };
        stream.refill();
        stream
    }

    fn poly1305_key(&mut self) -> [u8; 32] {
        let mut key = [0u8; 32];
        key.copy_from_slice(&self.keystream[..32]);
        self.used = 64;
        key
    }

    fn refill(&mut self) {
        let zeros = [0u8; CHACHA_BATCH_BYTES];
        // SAFETY: both buffers hold a whole batch.
        unsafe { chacha_neon::xor8(&self.state, &zeros, &mut self.keystream, |_| {}) };
        self.state[12] = self.state[12].wrapping_add(8);
        self.used = 0;
    }

    fn apply(&mut self, encrypt: bool, input: &[u8], out: &mut [u8], mac: &mut Mac<Poly1305>) {
        let leftover = (CHACHA_BATCH_BYTES - self.used).min(input.len());
        let (head, input) = input.split_at(leftover);
        let (head_out, out) = out.split_at_mut(leftover);
        xor_into(head_out, head, &self.keystream[self.used..self.used + leftover]);
        self.used += leftover;
        mac.absorb(if encrypt { head_out } else { head });

        let (bulk, tail) = input.as_chunks::<CHACHA_BATCH_BYTES>();
        let (bulk_out, tail_out) = out.split_at_mut(bulk.len() * CHACHA_BATCH_BYTES);
        let (bulk_out, _) = bulk_out.as_chunks_mut::<CHACHA_BATCH_BYTES>();
        for index in 0..bulk.len() {
            let (done, rest) = bulk_out.split_at_mut(index);
            // Encryption authenticates ciphertext, so each pass absorbs the previous
            // pass's output; decryption absorbs the ciphertext it is about to decrypt.
            let authenticated = if encrypt { done.last() } else { Some(&bulk[index]) };
            // SAFETY: both blocks hold a whole batch.
            unsafe {
                chacha_neon::xor8(&self.state, &bulk[index], &mut rest[0], |round| {
                    if let Some(data) = authenticated {
                        mac.absorb(&data[chacha_neon::mac_section(round)]);
                    }
                })
            };
            self.state[12] = self.state[12].wrapping_add(8);
        }
        if encrypt {
            if let Some(last) = bulk_out.last() {
                mac.absorb(last);
            }
        }

        if !tail.is_empty() {
            self.refill();
            let tail_out = &mut tail_out[..tail.len()];
            xor_into(tail_out, tail, &self.keystream[..tail.len()]);
            self.used = tail.len();
            mac.absorb(if encrypt { tail_out } else { tail });
        }
    }
}

/// Two sets of four ChaCha20 blocks, one block per vector lane: state word `i` of every
/// block lives in vector `i`, so the quarter rounds run on whole vectors without shuffles,
/// and two independent sets keep the NEON pipelines full.
#[cfg(target_arch = "aarch64")]
mod chacha_neon {
    use core::arch::aarch64::*;

    #[inline(always)]
    unsafe fn rotate16(x: uint32x4_t) -> uint32x4_t {
        unsafe { vreinterpretq_u32_u16(vrev32q_u16(vreinterpretq_u16_u32(x))) }
    }

    #[inline(always)]
    unsafe fn rotate12(x: uint32x4_t) -> uint32x4_t {
        unsafe { vsriq_n_u32::<20>(vshlq_n_u32::<12>(x), x) }
    }

    #[inline(always)]
    unsafe fn rotate8(x: uint32x4_t, table: uint8x16_t) -> uint32x4_t {
        unsafe { vreinterpretq_u32_u8(vqtbl1q_u8(vreinterpretq_u8_u32(x), table)) }
    }

    #[inline(always)]
    unsafe fn rotate7(x: uint32x4_t) -> uint32x4_t {
        unsafe { vsriq_n_u32::<25>(vshlq_n_u32::<7>(x), x) }
    }

    macro_rules! quarter_rounds {
        ($x:ident, $y:ident, $a:literal, $b:literal, $c:literal, $d:literal, $table:ident) => {
            $x[$a] = vaddq_u32($x[$a], $x[$b]);
            $y[$a] = vaddq_u32($y[$a], $y[$b]);
            $x[$d] = rotate16(veorq_u32($x[$d], $x[$a]));
            $y[$d] = rotate16(veorq_u32($y[$d], $y[$a]));
            $x[$c] = vaddq_u32($x[$c], $x[$d]);
            $y[$c] = vaddq_u32($y[$c], $y[$d]);
            $x[$b] = rotate12(veorq_u32($x[$b], $x[$c]));
            $y[$b] = rotate12(veorq_u32($y[$b], $y[$c]));
            $x[$a] = vaddq_u32($x[$a], $x[$b]);
            $y[$a] = vaddq_u32($y[$a], $y[$b]);
            $x[$d] = rotate8(veorq_u32($x[$d], $x[$a]), $table);
            $y[$d] = rotate8(veorq_u32($y[$d], $y[$a]), $table);
            $x[$c] = vaddq_u32($x[$c], $x[$d]);
            $y[$c] = vaddq_u32($y[$c], $y[$d]);
            $x[$b] = rotate7(veorq_u32($x[$b], $x[$c]));
            $y[$b] = rotate7(veorq_u32($y[$b], $y[$c]));
        };
    }

    /// The bytes of a 512-byte pass that Poly1305 absorbs after double round `round`: four
    /// blocks after each of the first two, three after each of the other eight.
    pub(super) fn mac_section(round: usize) -> core::ops::Range<usize> {
        if round < 2 {
            round * 64..round * 64 + 64
        } else {
            128 + (round - 2) * 48..128 + (round - 1) * 48
        }
    }

    /// Adds the input block to the lanes of `x`, transposes them back into four consecutive
    /// 64-byte blocks of keystream and writes `input` XOR that keystream to `out`.
    #[inline(always)]
    unsafe fn emit(state: &[u32; 16], counter: uint32x4_t, x: &[uint32x4_t; 16], input: &[u8], out: &mut [u8]) {
        unsafe {
            for group in 0..4 {
                let words: [uint32x4_t; 4] = core::array::from_fn(|k| {
                    let i = group * 4 + k;
                    vaddq_u32(x[i], if i == 12 { counter } else { vdupq_n_u32(state[i]) })
                });
                let t0 = vreinterpretq_u64_u32(vtrn1q_u32(words[0], words[1]));
                let t1 = vreinterpretq_u64_u32(vtrn2q_u32(words[0], words[1]));
                let t2 = vreinterpretq_u64_u32(vtrn1q_u32(words[2], words[3]));
                let t3 = vreinterpretq_u64_u32(vtrn2q_u32(words[2], words[3]));
                let blocks = [vtrn1q_u64(t0, t2), vtrn1q_u64(t1, t3), vtrn2q_u64(t0, t2), vtrn2q_u64(t1, t3)];
                for (block, keystream) in blocks.into_iter().enumerate() {
                    let at = block * 64 + group * 16;
                    let data = vld1q_u8(input.as_ptr().add(at));
                    vst1q_u8(out.as_mut_ptr().add(at), veorq_u8(data, vreinterpretq_u8_u64(keystream)));
                }
            }
        }
    }

    /// Writes `input` XOR the keystream of the eight blocks from `state`'s counter on to
    /// `out`, calling `between` after each double round.
    ///
    /// # Safety
    /// `input` and `out` must hold at least 512 bytes.
    #[inline(always)]
    pub(super) unsafe fn xor8(state: &[u32; 16], input: &[u8], out: &mut [u8], mut between: impl FnMut(usize)) {
        debug_assert!(input.len() >= 512 && out.len() >= 512);
        unsafe {
            let table = vld1q_u8([3u8, 0, 1, 2, 7, 4, 5, 6, 11, 8, 9, 10, 15, 12, 13, 14].as_ptr());
            let lanes = vld1q_u32([0u32, 1, 2, 3].as_ptr());
            let counter_x = vaddq_u32(vdupq_n_u32(state[12]), lanes);
            let counter_y = vaddq_u32(vdupq_n_u32(state[12].wrapping_add(4)), lanes);
            let mut x: [uint32x4_t; 16] = core::array::from_fn(|i| vdupq_n_u32(state[i]));
            x[12] = counter_x;
            let mut y = x;
            y[12] = counter_y;
            for round in 0..10 {
                quarter_rounds!(x, y, 0, 4, 8, 12, table);
                quarter_rounds!(x, y, 1, 5, 9, 13, table);
                quarter_rounds!(x, y, 2, 6, 10, 14, table);
                quarter_rounds!(x, y, 3, 7, 11, 15, table);
                quarter_rounds!(x, y, 0, 5, 10, 15, table);
                quarter_rounds!(x, y, 1, 6, 11, 12, table);
                quarter_rounds!(x, y, 2, 7, 8, 13, table);
                quarter_rounds!(x, y, 3, 4, 9, 14, table);
                between(round);
            }
            emit(state, counter_x, &x, input, out);
            emit(state, counter_y, &y, &input[256..], &mut out[256..]);
        }
    }
}

/// `out[i] = input[i] ^ keystream[i]` over `out`'s length.
fn xor_into(out: &mut [u8], input: &[u8], keystream: &[u8]) {
    for ((o, i), k) in out.iter_mut().zip(input).zip(keystream) {
        *o = i ^ k;
    }
}

fn xor_in_place(data: &mut [u8], keystream: &[u8]) {
    for (byte, k) in data.iter_mut().zip(keystream) {
        *byte ^= k;
    }
}

/// Poly1305 over two 64-bit limbs plus a carry limb, the layout OpenSSL's scalar code uses.
/// `r`'s clamping keeps every partial product sum below 2^128. Compiled on x86 as well,
/// where RustCrypto's AVX2 backend runs instead, so the unit tests compare the two on every
/// target.
#[cfg_attr(any(target_arch = "x86", target_arch = "x86_64"), allow(dead_code))]
struct Poly1305Wide {
    r: [u64; 2],
    /// 5/4 of r[1], which folds the 2^128 overflow back in: 2^130 = 5 mod p.
    s1: u64,
    h: [u64; 3],
    pad: [u64; 2],
}

#[cfg_attr(any(target_arch = "x86", target_arch = "x86_64"), allow(dead_code))]
impl Poly1305Wide {
    fn new(key: &[u8; 32]) -> Poly1305Wide {
        let word = |i: usize| u64::from_le_bytes(key[i..i + 8].try_into().unwrap());
        let r = [word(0) & 0x0fff_fffc_0fff_ffff, word(8) & 0x0fff_fffc_0fff_fffc];
        Poly1305Wide {
            r,
            s1: r[1] + (r[1] >> 2),
            h: [0; 3],
            pad: [word(16), word(24)],
        }
    }

    /// Absorbs whole blocks, each with its 2^128 bit set.
    fn blocks(&mut self, data: &[u8]) {
        let [r0, r1] = self.r;
        let s1 = self.s1;
        let [mut h0, mut h1, mut h2] = self.h;
        let wide = |a: u64, b: u64| a as u128 * b as u128;
        for block in data.chunks_exact(16) {
            let m0 = u64::from_le_bytes(block[..8].try_into().unwrap());
            let m1 = u64::from_le_bytes(block[8..].try_into().unwrap());
            let (sum0, carry) = h0.overflowing_add(m0);
            let (sum1, carry1) = h1.overflowing_add(m1);
            let (sum1, carry2) = sum1.overflowing_add(carry as u64);
            let sum2 = h2 + carry1 as u64 + carry2 as u64 + 1;
            let d0 = wide(sum0, r0) + wide(sum1, s1);
            let d1 = wide(sum0, r1) + wide(sum1, r0) + (sum2 * s1) as u128 + (d0 >> 64);
            let d2 = sum2 * r0 + (d1 >> 64) as u64;
            // Keep two bits above 2^128 and fold the rest in as 5 * (d2 >> 2).
            let fold = (d2 >> 2) + (d2 & !3);
            let (low0, carry) = (d0 as u64).overflowing_add(fold);
            let (low1, carry1) = (d1 as u64).overflowing_add(carry as u64);
            h0 = low0;
            h1 = low1;
            h2 = (d2 & 3) + carry1 as u64;
        }
        self.h = [h0, h1, h2];
    }

    fn update_padded(&mut self, data: &[u8]) {
        let whole = data.len() / 16 * 16;
        self.blocks(&data[..whole]);
        if whole < data.len() {
            let mut last = [0u8; 16];
            last[..data.len() - whole].copy_from_slice(&data[whole..]);
            self.blocks(&last);
        }
    }

    fn finalize(self) -> [u8; 16] {
        let [h0, h1, h2] = self.h;
        // h < 2p here; h + 5 reaching 2^130 means h >= p, so the reduced value is h + 5 - 2^130.
        let (g0, carry) = h0.overflowing_add(5);
        let (g1, carry) = h1.overflowing_add(carry as u64);
        let g2 = h2 + carry as u64;
        let mask = 0u64.wrapping_sub(g2 >> 2);
        let h0 = (h0 & !mask) | (g0 & mask);
        let h1 = (h1 & !mask) | (g1 & mask);
        let (t0, carry) = h0.overflowing_add(self.pad[0]);
        let t1 = h1.wrapping_add(self.pad[1]).wrapping_add(carry as u64);
        let mut tag = [0u8; 16];
        tag[..8].copy_from_slice(&t0.to_le_bytes());
        tag[8..].copy_from_slice(&t1.to_le_bytes());
        tag
    }
}

impl Drop for Poly1305Wide {
    fn drop(&mut self) {
        self.r.zeroize();
        self.s1.zeroize();
        self.h.zeroize();
        self.pad.zeroize();
    }
}

/// The polynomial MACs of GCM and ChaCha20-Poly1305, each section zero-padded to 16 bytes.
trait Polynomial {
    fn absorb_padded(&mut self, data: &[u8]);
    fn tag(self) -> [u8; 16];
}

impl Polynomial for GHash {
    fn absorb_padded(&mut self, data: &[u8]) {
        UniversalHash::update_padded(self, data);
    }

    fn tag(self) -> [u8; 16] {
        self.finalize().into()
    }
}

#[cfg(any(target_arch = "x86", target_arch = "x86_64"))]
impl Polynomial for poly1305::Poly1305 {
    fn absorb_padded(&mut self, data: &[u8]) {
        UniversalHash::update_padded(self, data);
    }

    fn tag(self) -> [u8; 16] {
        self.finalize().into()
    }
}

#[cfg(not(any(target_arch = "x86", target_arch = "x86_64")))]
impl Polynomial for Poly1305Wide {
    fn absorb_padded(&mut self, data: &[u8]) {
        Poly1305Wide::update_padded(self, data);
    }

    fn tag(self) -> [u8; 16] {
        self.finalize()
    }
}

/// A universal hash fed in arbitrary chunks, zero-padding each section to 16 bytes.
struct Mac<H: Polynomial> {
    hash: Option<H>,
    pending: [u8; 16],
    pending_len: usize,
}

impl<H: Polynomial> Mac<H> {
    fn new(hash: H) -> Self {
        Mac {
            hash: Some(hash),
            pending: [0; 16],
            pending_len: 0,
        }
    }

    /// Inlined so the cipher loops' whole-block steps reach the hash without the buffering.
    #[inline]
    fn absorb(&mut self, data: &[u8]) {
        if self.pending_len == 0 && data.len() % 16 == 0 {
            if let Some(hash) = self.hash.as_mut() {
                hash.absorb_padded(data);
            }
            return;
        }
        self.absorb_unaligned(data);
    }

    fn absorb_unaligned(&mut self, mut data: &[u8]) {
        let Some(hash) = self.hash.as_mut() else {
            return;
        };
        if self.pending_len > 0 {
            let take = (16 - self.pending_len).min(data.len());
            self.pending[self.pending_len..self.pending_len + take].copy_from_slice(&data[..take]);
            self.pending_len += take;
            data = &data[take..];
            if self.pending_len < 16 {
                return;
            }
            hash.absorb_padded(&self.pending);
            self.pending_len = 0;
        }
        let full = data.len() / 16 * 16;
        if full > 0 {
            hash.absorb_padded(&data[..full]);
        }
        let rest = &data[full..];
        self.pending[..rest.len()].copy_from_slice(rest);
        self.pending_len = rest.len();
    }

    fn pad(&mut self) {
        if self.pending_len > 0 {
            if let Some(hash) = self.hash.as_mut() {
                hash.absorb_padded(&self.pending[..self.pending_len]);
            }
            self.pending_len = 0;
        }
    }

    fn finish(&mut self, lengths: &[u8; 16]) -> [u8; 16] {
        self.pad();
        let mut out = [0u8; 16];
        if let Some(mut hash) = self.hash.take() {
            hash.absorb_padded(lengths);
            out = hash.tag();
        }
        out
    }
}

/// The data an AEAD message may hold before its 32-bit block counter would wrap and reuse
/// keystream: GCM's 2^32 - 2 blocks after the tag mask (NIST SP 800-38D) and
/// ChaCha20-Poly1305's 2^32 - 1 blocks after the Poly1305 key (RFC 8439). OpenSSL refuses
/// the update that crosses either.
const GCM_MAX_DATA_BYTES: u64 = (1 << 36) - 32;
const CHACHA20_POLY1305_MAX_DATA_BYTES: u64 = (1 << 38) - 64;

/// A block-cipher mode with a feedback register; `pos` counts the keystream bytes used.
enum Mode {
    /// CBC, or ECB when `ecb` is set; both pad and buffer partial blocks.
    Cbc {
        block: Block,
        chain: [u8; 16],
        buffer: [u8; 16],
        buffered: usize,
        ecb: bool,
    },
    Ctr(CounterMode),
    Gcm {
        ctr: CounterMode,
        mac: Mac<GHash>,
        mask: [u8; 16],
    },
    Chacha {
        stream: ChaChaStream,
        mac: Mac<Poly1305>,
    },
    /// Full-block CFB: the keystream is the encrypted previous ciphertext block.
    Cfb {
        block: Block,
        feedback: [u8; 16],
        keystream: [u8; 16],
        pos: usize,
    },
    /// CFB with an 8-bit or 1-bit shift register.
    CfbShift {
        block: Block,
        register: [u8; 16],
        bits: u8,
    },
    Ofb {
        block: Block,
        keystream: [u8; 16],
        pos: usize,
    },
    Ccm(Ccm),
}

#[derive(Clone, Copy)]
enum Shape {
    Cbc,
    Ecb,
    Cfb,
    Cfb8,
    Cfb1,
    Ofb,
    Ccm,
}

/// The mode and cipher of the kinds above 10, as mal_crypto_cipher.h numbers them.
fn shape(kind: u32) -> Option<(Shape, bool)> {
    use Shape::*;
    Some(match kind {
        11..=13 => (Ecb, false),
        14..=16 => (Ccm, false),
        17..=19 => (Cfb, false),
        20..=22 => (Cfb8, false),
        23..=25 => (Cfb1, false),
        26..=28 => (Ofb, false),
        29..=34 => ([Cbc, Ecb, Cfb, Ofb, Cfb8, Cfb1][(kind - 29) as usize], true),
        35..=38 => ([Cbc, Ecb, Cfb, Ofb][(kind - 35) as usize], true),
        _ => return None,
    })
}

/// AES-CCM (RFC 3610) as OpenSSL runs it: the message length is fixed before the data,
/// associated data arrives at most once and the message in a single update.
struct Ccm {
    block: Block,
    nonce: [u8; 13],
    nonce_len: usize,
    tag_len: usize,
    mac: [u8; 16],
    message_len: Option<u64>,
    started: bool,
    aad_done: bool,
    done: bool,
    failed: bool,
}

impl Ccm {
    /// The longest message the nonce's length field can count.
    fn max_len(&self) -> u64 {
        let width = 15 - self.nonce_len;
        if width >= 8 {
            u64::MAX
        } else {
            (1u64 << (8 * width)) - 1
        }
    }

    fn start(&mut self, adata: bool, length: u64) {
        let width = 15 - self.nonce_len;
        let mut b0 = [0u8; 16];
        b0[0] = (adata as u8) << 6 | (((self.tag_len - 2) / 2) as u8) << 3 | (width - 1) as u8;
        b0[1..1 + self.nonce_len].copy_from_slice(&self.nonce[..self.nonce_len]);
        b0[16 - width..].copy_from_slice(&length.to_be_bytes()[8 - width..]);
        self.block.encrypt(&mut b0);
        self.mac = b0;
        self.started = true;
    }

    /// CBC-MACs `parts` as one section, zero-padded to a whole block.
    fn absorb(&mut self, parts: &[&[u8]]) {
        let mut filled = 0;
        for &byte in parts.iter().flat_map(|part| part.iter()) {
            self.mac[filled] ^= byte;
            filled += 1;
            if filled == 16 {
                self.block.encrypt(&mut self.mac);
                filled = 0;
            }
        }
        if filled > 0 {
            self.block.encrypt(&mut self.mac);
        }
    }

    fn counter(&self, index: u64) -> [u8; 16] {
        let width = 15 - self.nonce_len;
        let mut block = [0u8; 16];
        block[0] = (width - 1) as u8;
        block[1..1 + self.nonce_len].copy_from_slice(&self.nonce[..self.nonce_len]);
        block[16 - width..].copy_from_slice(&index.to_be_bytes()[8 - width..]);
        self.block.encrypt(&mut block);
        block
    }

    fn apply_ctr(&self, data: &mut [u8]) {
        for (index, chunk) in data.chunks_mut(16).enumerate() {
            let stream = self.counter(index as u64 + 1);
            for (byte, key) in chunk.iter_mut().zip(stream.iter()) {
                *byte ^= key;
            }
        }
    }

    fn tag(&self) -> [u8; 16] {
        let mut tag = self.counter(0);
        for (t, m) in tag.iter_mut().zip(self.mac.iter()) {
            *t ^= m;
        }
        tag
    }

    fn set_aad(&mut self, aad: &[u8]) -> i32 {
        if self.aad_done || self.done {
            return MAL_CIPHER_INVALID_STATE;
        }
        self.aad_done = true;
        if aad.is_empty() {
            return MAL_CIPHER_OK;
        }
        self.start(true, self.message_len.unwrap_or(0));
        let length = aad.len() as u64;
        let mut prefix = [0u8; 10];
        let prefix: &[u8] = if length < 0xff00 {
            prefix[..2].copy_from_slice(&(length as u16).to_be_bytes());
            &prefix[..2]
        } else if length <= u32::MAX as u64 {
            prefix[..2].copy_from_slice(&[0xff, 0xfe]);
            prefix[2..6].copy_from_slice(&(length as u32).to_be_bytes());
            &prefix[..6]
        } else {
            prefix[..2].copy_from_slice(&[0xff, 0xff]);
            prefix[2..10].copy_from_slice(&length.to_be_bytes());
            &prefix[..10]
        };
        self.absorb(&[prefix, aad]);
        MAL_CIPHER_OK
    }
}

pub struct MalCipher {
    mode: Mode,
    encrypt: bool,
    padding: bool,
    aad_len: u64,
    data_len: u64,
    in_data: bool,
    finished: bool,
    tag: [u8; 16],
    tag_set: bool,
    expected_len: usize,
}

fn gcm_j0(iv: &[u8], h: &[u8; 16]) -> [u8; 16] {
    let mut j0 = [0u8; 16];
    if iv.len() == 12 {
        j0[..12].copy_from_slice(iv);
        j0[15] = 1;
        return j0;
    }
    let mut hash = GHash::new(h.into());
    hash.update_padded(iv);
    let mut lengths = [0u8; 16];
    lengths[8..].copy_from_slice(&((iv.len() as u64) * 8).to_be_bytes());
    hash.update_padded(&lengths);
    j0.copy_from_slice(&hash.finalize());
    j0
}

/// The modes of kinds above 10.
fn new_mode(kind: u32, key: &[u8], iv: &[u8]) -> Result<Mode, i32> {
    let (shape, des) = shape(kind).ok_or(MAL_CIPHER_UNKNOWN)?;
    let block = if des { Block::new_des(key) } else { Block::new(key) }.ok_or(MAL_CIPHER_INVALID_KEY)?;
    let size = block.size();
    let mut register = [0u8; 16];
    match shape {
        Shape::Ecb => {
            if !iv.is_empty() {
                return Err(MAL_CIPHER_INVALID_IV);
            }
        }
        Shape::Ccm => {
            if !(7..=13).contains(&iv.len()) {
                return Err(MAL_CIPHER_INVALID_IV);
            }
            let mut nonce = [0u8; 13];
            nonce[..iv.len()].copy_from_slice(iv);
            return Ok(Mode::Ccm(Ccm {
                block,
                nonce,
                nonce_len: iv.len(),
                tag_len: 16,
                mac: [0; 16],
                message_len: None,
                started: false,
                aad_done: false,
                done: false,
                failed: false,
            }));
        }
        _ => {
            if iv.len() != size {
                return Err(MAL_CIPHER_INVALID_IV);
            }
            register[..size].copy_from_slice(iv);
        }
    }
    Ok(match shape {
        Shape::Cbc | Shape::Ecb => Mode::Cbc {
            block,
            chain: register,
            buffer: [0; 16],
            buffered: 0,
            ecb: matches!(shape, Shape::Ecb),
        },
        Shape::Cfb => Mode::Cfb {
            block,
            feedback: register,
            keystream: [0; 16],
            pos: 0,
        },
        Shape::Cfb8 | Shape::Cfb1 => Mode::CfbShift {
            block,
            register,
            bits: if matches!(shape, Shape::Cfb8) { 8 } else { 1 },
        },
        Shape::Ofb => Mode::Ofb {
            block,
            keystream: register,
            pos: 0,
        },
        Shape::Ccm => unreachable!(),
    })
}

/// Shifts the first `size` bytes of `register` left by `bits` (1 or 8) and appends `value`'s low bits.
fn shift_in(register: &mut [u8; 16], size: usize, bits: u8, value: u8) {
    if bits == 8 {
        register.copy_within(1..size, 0);
        register[size - 1] = value;
        return;
    }
    for i in 0..size {
        let next = if i + 1 < size { register[i + 1] >> 7 } else { value & 1 };
        register[i] = register[i] << 1 | next;
    }
}

impl MalCipher {
    fn new(kind: u32, encrypt: bool, key: &[u8], iv: &[u8]) -> Result<MalCipher, i32> {
        let mode = match kind {
            1..=3 => {
                let block = Block::new(key).ok_or(MAL_CIPHER_INVALID_KEY)?;
                if iv.len() != 16 {
                    return Err(MAL_CIPHER_INVALID_IV);
                }
                let mut chain = [0u8; 16];
                chain.copy_from_slice(iv);
                Mode::Cbc {
                    block,
                    chain,
                    buffer: [0; 16],
                    buffered: 0,
                    ecb: false,
                }
            }
            4..=6 => {
                let block = Block::new(key).ok_or(MAL_CIPHER_INVALID_KEY)?;
                let counter: [u8; 16] = iv.try_into().map_err(|_| MAL_CIPHER_INVALID_IV)?;
                Mode::Ctr(CounterMode::new(block, key, counter, u128::MAX))
            }
            7..=9 => {
                let block = Block::new(key).ok_or(MAL_CIPHER_INVALID_KEY)?;
                if iv.is_empty() {
                    return Err(MAL_CIPHER_INVALID_IV);
                }
                let mut h = [0u8; 16];
                block.encrypt(&mut h);
                let j0 = gcm_j0(iv, &h);
                let mut mask = j0;
                block.encrypt(&mut mask);
                let mut ctr = CounterMode::new(block, key, j0, 0xffff_ffff);
                ctr.next_counter();
                Mode::Gcm {
                    ctr,
                    mac: Mac::new(GHash::new((&h).into())),
                    mask,
                }
            }
            10 => {
                let key = key.try_into().map_err(|_| MAL_CIPHER_INVALID_KEY)?;
                let nonce = iv.try_into().map_err(|_| MAL_CIPHER_INVALID_IV)?;
                let mut stream = ChaChaStream::new(key, nonce);
                let mut one_time_key = stream.poly1305_key();
                let mac = Mac::new(poly1305_new(&one_time_key));
                one_time_key.zeroize();
                Mode::Chacha { stream, mac }
            }
            _ => new_mode(kind, key, iv)?,
        };
        Ok(MalCipher {
            mode,
            encrypt,
            padding: true,
            aad_len: 0,
            data_len: 0,
            in_data: false,
            finished: false,
            tag: [0; 16],
            tag_set: false,
            expected_len: 16,
        })
    }

    fn set_aad(&mut self, aad: &[u8]) -> i32 {
        if self.finished || self.in_data {
            return MAL_CIPHER_INVALID_STATE;
        }
        match &mut self.mode {
            Mode::Gcm { mac, .. } => mac.absorb(aad),
            Mode::Chacha { mac, .. } => mac.absorb(aad),
            Mode::Ccm(ccm) => return ccm.set_aad(aad),
            _ => return MAL_CIPHER_INVALID_STATE,
        }
        self.aad_len += aad.len() as u64;
        MAL_CIPHER_OK
    }

    fn begin_data(&mut self) {
        if self.in_data {
            return;
        }
        self.in_data = true;
        match &mut self.mode {
            Mode::Gcm { mac, .. } => mac.pad(),
            Mode::Chacha { mac, .. } => mac.pad(),
            _ => {}
        }
    }

    /// CCM processes its whole message at once. A failed decryption is not an error until
    /// final(); its output is empty, as OpenSSL leaves it.
    fn update_ccm(&mut self, input: &[u8], out: &mut [u8]) -> Result<usize, i32> {
        let encrypt = self.encrypt;
        let Mode::Ccm(ccm) = &mut self.mode else {
            return Err(MAL_CIPHER_INVALID_STATE);
        };
        let length = input.len() as u64;
        if length > ccm.max_len() {
            return Err(MAL_CIPHER_INVALID_MESSAGE_LENGTH);
        }
        if ccm.done || ccm.message_len.is_some_and(|expected| expected != length) {
            if encrypt {
                return Err(MAL_CIPHER_INVALID_STATE);
            }
            ccm.failed = true;
            return Ok(0);
        }
        ccm.done = true;
        if !ccm.started {
            ccm.start(false, length);
        }
        let out = &mut out[..input.len()];
        out.copy_from_slice(input);
        if encrypt {
            ccm.absorb(&[input]);
            ccm.apply_ctr(out);
            self.tag = ccm.tag();
            return Ok(input.len());
        }
        ccm.apply_ctr(out);
        ccm.absorb(&[out]);
        let tag = ccm.tag();
        let matches = self.tag_set
            && self.expected_len == ccm.tag_len
            && tag[..ccm.tag_len]
                .iter()
                .zip(&self.tag[..ccm.tag_len])
                .fold(0u8, |acc, (a, b)| acc | (a ^ b))
                == 0;
        if !matches {
            out.zeroize();
            ccm.failed = true;
            return Ok(0);
        }
        Ok(input.len())
    }

    /// `update` over `data` in place, for the counter modes (CTR and GCM), whose output is as
    /// long as their input.
    fn update_in_place(&mut self, data: &mut [u8]) -> Result<usize, i32> {
        let limit = match self.mode {
            Mode::Gcm { .. } => GCM_MAX_DATA_BYTES,
            Mode::Ctr(_) => u64::MAX,
            _ => return Err(MAL_CIPHER_INVALID_STATE),
        };
        if self.finished || self.data_len.saturating_add(data.len() as u64) > limit {
            return Err(MAL_CIPHER_INVALID_STATE);
        }
        self.begin_data();
        self.data_len += data.len() as u64;
        let encrypt = self.encrypt;
        match &mut self.mode {
            Mode::Ctr(ctr) => ctr.apply_in_place(encrypt, data, None),
            Mode::Gcm { ctr, mac, .. } => ctr.apply_in_place(encrypt, data, Some(mac)),
            _ => {}
        }
        Ok(data.len())
    }

    /// Writes at most `input.len() + 16` bytes.
    fn update(&mut self, input: &[u8], out: &mut [u8]) -> Result<usize, i32> {
        if self.finished {
            return Err(MAL_CIPHER_INVALID_STATE);
        }
        if out.len() < input.len() + 16 {
            return Err(MAL_CIPHER_BUFFER_TOO_SMALL);
        }
        if matches!(self.mode, Mode::Ccm(_)) {
            return self.update_ccm(input, out);
        }
        let limit = match self.mode {
            Mode::Gcm { .. } => GCM_MAX_DATA_BYTES,
            Mode::Chacha { .. } => CHACHA20_POLY1305_MAX_DATA_BYTES,
            _ => u64::MAX,
        };
        if self.data_len.saturating_add(input.len() as u64) > limit {
            return Err(MAL_CIPHER_INVALID_STATE);
        }
        self.begin_data();
        self.data_len += input.len() as u64;
        let encrypt = self.encrypt;
        let padding = self.padding;
        match &mut self.mode {
            Mode::Cbc {
                block,
                chain,
                buffer,
                buffered,
                ecb,
            } => {
                let size = block.size();
                let total = *buffered + input.len();
                let mut blocks = total / size;
                // A padded decrypt keeps its last whole block for final() to unpad.
                if !encrypt && padding && total.is_multiple_of(size) && blocks > 0 {
                    blocks -= 1;
                }
                let mut consumed = 0usize;
                let mut written = 0usize;
                for _ in 0..blocks {
                    let mut current = [0u8; 16];
                    let from_buffer = *buffered;
                    current[..from_buffer].copy_from_slice(&buffer[..from_buffer]);
                    let need = size - from_buffer;
                    current[from_buffer..size].copy_from_slice(&input[consumed..consumed + need]);
                    consumed += need;
                    *buffered = 0;
                    cbc_block(block, chain, &mut current, encrypt, *ecb);
                    out[written..written + size].copy_from_slice(&current[..size]);
                    written += size;
                }
                let rest = &input[consumed..];
                buffer[*buffered..*buffered + rest.len()].copy_from_slice(rest);
                *buffered += rest.len();
                Ok(written)
            }
            Mode::Ctr(ctr) => {
                ctr.apply(encrypt, input, &mut out[..input.len()], None);
                Ok(input.len())
            }
            Mode::Gcm { ctr, mac, .. } => {
                ctr.apply(encrypt, input, &mut out[..input.len()], Some(mac));
                Ok(input.len())
            }
            Mode::Chacha { stream, mac } => {
                stream.apply(encrypt, input, &mut out[..input.len()], mac);
                Ok(input.len())
            }
            Mode::Cfb {
                block,
                feedback,
                keystream,
                pos,
            } => {
                let size = block.size();
                for (byte, output) in input.iter().zip(out.iter_mut()) {
                    if *pos == 0 {
                        *keystream = *feedback;
                        block.encrypt(keystream);
                    }
                    *output = byte ^ keystream[*pos];
                    feedback[*pos] = if encrypt { *output } else { *byte };
                    *pos = (*pos + 1) % size;
                }
                Ok(input.len())
            }
            Mode::CfbShift {
                block,
                register,
                bits,
            } => {
                let size = block.size();
                for (byte, output) in input.iter().zip(out.iter_mut()) {
                    if *bits == 8 {
                        let mut stream = *register;
                        block.encrypt(&mut stream);
                        *output = byte ^ stream[0];
                        shift_in(register, size, 8, if encrypt { *output } else { *byte });
                        continue;
                    }
                    *output = 0;
                    for bit in (0..8).rev() {
                        let mut stream = *register;
                        block.encrypt(&mut stream);
                        let in_bit = (byte >> bit) & 1;
                        let out_bit = in_bit ^ (stream[0] >> 7);
                        *output |= out_bit << bit;
                        shift_in(register, size, 1, if encrypt { out_bit } else { in_bit });
                    }
                }
                Ok(input.len())
            }
            Mode::Ofb {
                block,
                keystream,
                pos,
            } => {
                let size = block.size();
                for (byte, output) in input.iter().zip(out.iter_mut()) {
                    if *pos == 0 {
                        block.encrypt(keystream);
                    }
                    *output = byte ^ keystream[*pos];
                    *pos = (*pos + 1) % size;
                }
                Ok(input.len())
            }
            Mode::Ccm(_) => unreachable!(),
        }
    }

    /// Writes at most 16 bytes.
    fn finish(&mut self, out: &mut [u8]) -> Result<usize, i32> {
        if self.finished {
            return Err(MAL_CIPHER_INVALID_STATE);
        }
        if out.len() < 16 {
            return Err(MAL_CIPHER_BUFFER_TOO_SMALL);
        }
        self.begin_data();
        self.finished = true;
        let encrypt = self.encrypt;
        let padding = self.padding;
        let aad_len = self.aad_len;
        let data_len = self.data_len;
        match &mut self.mode {
            Mode::Cbc {
                block,
                chain,
                buffer,
                buffered,
                ecb,
            } => {
                let size = block.size();
                if encrypt {
                    if !padding {
                        return if *buffered == 0 {
                            Ok(0)
                        } else {
                            Err(MAL_CIPHER_WRONG_FINAL_BLOCK_LENGTH)
                        };
                    }
                    let pad = (size - *buffered) as u8;
                    let mut current = *buffer;
                    for byte in current[*buffered..size].iter_mut() {
                        *byte = pad;
                    }
                    cbc_block(block, chain, &mut current, true, *ecb);
                    out[..size].copy_from_slice(&current[..size]);
                    return Ok(size);
                }
                if !padding {
                    return if *buffered == 0 {
                        Ok(0)
                    } else {
                        Err(MAL_CIPHER_WRONG_FINAL_BLOCK_LENGTH)
                    };
                }
                if *buffered != size {
                    return Err(MAL_CIPHER_WRONG_FINAL_BLOCK_LENGTH);
                }
                let mut current = *buffer;
                cbc_block(block, chain, &mut current, false, *ecb);
                let pad = current[size - 1] as usize;
                let mut bad = (pad == 0) as u8 | (pad > size) as u8;
                if bad == 0 {
                    for &byte in &current[size - pad..size] {
                        bad |= (byte as usize != pad) as u8;
                    }
                }
                if bad != 0 {
                    return Err(MAL_CIPHER_BAD_DECRYPT);
                }
                out[..size - pad].copy_from_slice(&current[..size - pad]);
                Ok(size - pad)
            }
            Mode::Ctr(_) | Mode::Cfb { .. } | Mode::CfbShift { .. } | Mode::Ofb { .. } => Ok(0),
            Mode::Gcm { mac, mask, .. } => {
                let mut lengths = [0u8; 16];
                lengths[..8].copy_from_slice(&(aad_len * 8).to_be_bytes());
                lengths[8..].copy_from_slice(&(data_len * 8).to_be_bytes());
                let mut tag = mac.finish(&lengths);
                for (t, m) in tag.iter_mut().zip(mask.iter()) {
                    *t ^= m;
                }
                self.seal_or_check(tag)
            }
            Mode::Chacha { mac, .. } => {
                let mut lengths = [0u8; 16];
                lengths[..8].copy_from_slice(&aad_len.to_le_bytes());
                lengths[8..].copy_from_slice(&data_len.to_le_bytes());
                let tag = mac.finish(&lengths);
                self.seal_or_check(tag)
            }
            Mode::Ccm(ccm) => {
                if ccm.failed {
                    return Err(MAL_CIPHER_AUTH_FAILED);
                }
                // An encryption without update() seals the empty message.
                if encrypt && !ccm.done {
                    if ccm.message_len.is_some_and(|expected| expected != 0) {
                        return Err(MAL_CIPHER_INVALID_STATE);
                    }
                    if !ccm.started {
                        ccm.start(false, 0);
                    }
                    ccm.done = true;
                    self.tag = ccm.tag();
                }
                Ok(0)
            }
        }
    }

    fn seal_or_check(&mut self, tag: [u8; 16]) -> Result<usize, i32> {
        if self.encrypt {
            self.tag = tag;
            return Ok(0);
        }
        if !self.tag_set {
            return Err(MAL_CIPHER_AUTH_FAILED);
        }
        let difference = tag[..self.expected_len]
            .iter()
            .zip(&self.tag[..self.expected_len])
            .fold(0u8, |acc, (a, b)| acc | (a ^ b));
        if difference != 0 {
            Err(MAL_CIPHER_AUTH_FAILED)
        } else {
            Ok(0)
        }
    }
}

fn cbc_block(block: &Block, chain: &mut [u8; 16], current: &mut [u8; 16], encrypt: bool, ecb: bool) {
    if ecb {
        if encrypt {
            block.encrypt(current);
        } else {
            block.decrypt(current);
        }
    } else if encrypt {
        for (c, p) in current.iter_mut().zip(chain.iter()) {
            *c ^= p;
        }
        block.encrypt(current);
        *chain = *current;
    } else {
        let saved = *current;
        block.decrypt(current);
        for (c, p) in current.iter_mut().zip(chain.iter()) {
            *c ^= p;
        }
        *chain = saved;
    }
}

unsafe fn slice<'a>(ptr: *const u8, len: usize) -> &'a [u8] {
    if len == 0 || ptr.is_null() {
        &[]
    } else {
        unsafe { core::slice::from_raw_parts(ptr, len) }
    }
}

unsafe fn slice_mut<'a>(ptr: *mut u8, len: usize) -> &'a mut [u8] {
    if len == 0 || ptr.is_null() {
        &mut []
    } else {
        unsafe { core::slice::from_raw_parts_mut(ptr, len) }
    }
}

/// Bytes the caller must provide for one cipher state.
#[unsafe(no_mangle)]
pub extern "C" fn mal_cipher_state_size() -> usize {
    core::mem::size_of::<MalCipher>()
}

/// Builds a cipher in caller-owned storage. The state owns no heap memory, so
/// the caller releases it by freeing (and scrubbing) the storage; nothing to drop.
///
/// # Safety
/// `storage` is writable for `size` bytes, `key`/`iv` are readable for their lengths.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mal_cipher_init(
    storage: *mut u8,
    size: usize,
    kind: u32,
    encrypt: bool,
    key: *const u8,
    key_len: usize,
    iv: *const u8,
    iv_len: usize,
) -> i32 {
    if storage.is_null()
        || size < core::mem::size_of::<MalCipher>()
        || !(storage as usize).is_multiple_of(core::mem::align_of::<MalCipher>())
    {
        return MAL_CIPHER_INVALID_STATE;
    }
    match unsafe { MalCipher::new(kind, encrypt, slice(key, key_len), slice(iv, iv_len)) } {
        Ok(cipher) => {
            unsafe { core::ptr::write(storage as *mut MalCipher, cipher) };
            MAL_CIPHER_OK
        }
        Err(code) => code,
    }
}

/// # Safety
/// `cipher` is a live handle.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mal_cipher_set_padding(cipher: *mut MalCipher, padding: bool) -> i32 {
    let cipher = unsafe { &mut *cipher };
    if cipher.finished {
        return MAL_CIPHER_INVALID_STATE;
    }
    cipher.padding = padding;
    MAL_CIPHER_OK
}

/// Fixes a CCM cipher's tag length (4 to 16, even) before any data.
///
/// # Safety
/// `cipher` is a live handle.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mal_cipher_set_tag_length(cipher: *mut MalCipher, len: usize) -> i32 {
    let cipher = unsafe { &mut *cipher };
    match &mut cipher.mode {
        Mode::Ccm(ccm) if !ccm.started && (4..=16).contains(&len) && len % 2 == 0 => {
            ccm.tag_len = len;
            MAL_CIPHER_OK
        }
        _ => MAL_CIPHER_INVALID_STATE,
    }
}

/// Fixes a CCM message's length before its associated data.
///
/// # Safety
/// `cipher` is a live handle.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mal_cipher_set_message_length(cipher: *mut MalCipher, len: u64) -> i32 {
    let cipher = unsafe { &mut *cipher };
    match &mut cipher.mode {
        Mode::Ccm(ccm) if len > ccm.max_len() => MAL_CIPHER_INVALID_MESSAGE_LENGTH,
        Mode::Ccm(ccm) if !ccm.started && !ccm.done => {
            ccm.message_len = Some(len);
            MAL_CIPHER_OK
        }
        _ => MAL_CIPHER_INVALID_STATE,
    }
}

/// # Safety
/// `cipher` is a live handle and `aad` is readable for `len` bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mal_cipher_set_aad(
    cipher: *mut MalCipher,
    aad: *const u8,
    len: usize,
) -> i32 {
    unsafe { (*cipher).set_aad(slice(aad, len)) }
}

/// # Safety
/// `cipher` is a live handle, `input` is readable and `out` writable for their
/// lengths, and `written` is writable. `out_cap` must be at least `input_len + 16`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mal_cipher_update(
    cipher: *mut MalCipher,
    input: *const u8,
    input_len: usize,
    out: *mut u8,
    out_cap: usize,
    written: *mut usize,
) -> i32 {
    match unsafe { (*cipher).update(slice(input, input_len), slice_mut(out, out_cap)) } {
        Ok(n) => {
            unsafe { *written = n };
            MAL_CIPHER_OK
        }
        Err(code) => code,
    }
}

/// # Safety
/// `cipher` is a live handle, `data` is readable and writable for `len` bytes, and
/// `written` is writable.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mal_cipher_update_in_place(
    cipher: *mut MalCipher,
    data: *mut u8,
    len: usize,
    written: *mut usize,
) -> i32 {
    match unsafe { (*cipher).update_in_place(slice_mut(data, len)) } {
        Ok(n) => {
            unsafe { *written = n };
            MAL_CIPHER_OK
        }
        Err(code) => code,
    }
}

/// # Safety
/// `cipher` is a live handle, `out` is writable for `out_cap` (>= 16) bytes and
/// `written` is writable.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mal_cipher_final(
    cipher: *mut MalCipher,
    out: *mut u8,
    out_cap: usize,
    written: *mut usize,
) -> i32 {
    match unsafe { (*cipher).finish(slice_mut(out, out_cap)) } {
        Ok(n) => {
            unsafe { *written = n };
            MAL_CIPHER_OK
        }
        Err(code) => code,
    }
}

/// Copies the first `len` (<= 16) bytes of the computed tag after an encrypting final.
///
/// # Safety
/// `cipher` is a live handle and `out` is writable for `len` bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mal_cipher_get_tag(
    cipher: *const MalCipher,
    out: *mut u8,
    len: usize,
) -> i32 {
    let cipher = unsafe { &*cipher };
    if cipher.encrypt && cipher.finished && len <= 16 {
        unsafe { slice_mut(out, len) }.copy_from_slice(&cipher.tag[..len]);
        return MAL_CIPHER_OK;
    }
    MAL_CIPHER_INVALID_STATE
}

/// The expected tag for a decrypting final; a shorter tag compares its prefix.
///
/// # Safety
/// `cipher` is a live handle and `tag` is readable for `len` bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mal_cipher_set_tag(
    cipher: *mut MalCipher,
    tag: *const u8,
    len: usize,
) -> i32 {
    let cipher = unsafe { &mut *cipher };
    if cipher.encrypt || cipher.finished || len == 0 || len > 16 {
        return MAL_CIPHER_INVALID_STATE;
    }
    cipher.tag = [0; 16];
    cipher.tag[..len].copy_from_slice(unsafe { slice(tag, len) });
    cipher.tag_set = true;
    cipher.expected_len = len;
    MAL_CIPHER_OK
}

const KEY_WRAP_IV: [u8; 8] = [0xa6; 8];

/// RFC 3394 AES key wrap with the default IV, as WebCrypto's AES-KW uses it.
///
/// # Safety
/// `key` is readable for `key_len` bytes, `input` for `input_len`, and `out` is
/// writable for `input_len + 8` bytes and does not overlap `input`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mal_aes_key_wrap(
    key: *const u8,
    key_len: usize,
    input: *const u8,
    input_len: usize,
    out: *mut u8,
) -> i32 {
    let Some(block) = Block::new(unsafe { slice(key, key_len) }) else {
        return MAL_CIPHER_INVALID_KEY;
    };
    if input_len < 16 || !input_len.is_multiple_of(8) {
        return MAL_CIPHER_WRONG_FINAL_BLOCK_LENGTH;
    }
    let out = unsafe { slice_mut(out, input_len + 8) };
    out[8..].copy_from_slice(unsafe { slice(input, input_len) });
    let n = input_len / 8;
    let mut a = KEY_WRAP_IV;
    let mut b = [0u8; 16];
    for j in 0..6 {
        for i in 1..=n {
            b[..8].copy_from_slice(&a);
            b[8..].copy_from_slice(&out[i * 8..i * 8 + 8]);
            block.encrypt(&mut b);
            let t = ((n * j + i) as u64).to_be_bytes();
            for k in 0..8 {
                a[k] = b[k] ^ t[k];
            }
            out[i * 8..i * 8 + 8].copy_from_slice(&b[8..]);
        }
    }
    out[..8].copy_from_slice(&a);
    b.zeroize();
    MAL_CIPHER_OK
}

/// RFC 3394 AES key unwrap; `MAL_CIPHER_AUTH_FAILED` when the integrity check fails,
/// with `out` cleared.
///
/// # Safety
/// `key` is readable for `key_len` bytes, `input` for `input_len`, and `out` is
/// writable for `input_len - 8` bytes and does not overlap `input`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mal_aes_key_unwrap(
    key: *const u8,
    key_len: usize,
    input: *const u8,
    input_len: usize,
    out: *mut u8,
) -> i32 {
    let Some(block) = Block::new(unsafe { slice(key, key_len) }) else {
        return MAL_CIPHER_INVALID_KEY;
    };
    if input_len < 24 || !input_len.is_multiple_of(8) {
        return MAL_CIPHER_WRONG_FINAL_BLOCK_LENGTH;
    }
    let input = unsafe { slice(input, input_len) };
    let n = input_len / 8 - 1;
    let out = unsafe { slice_mut(out, input_len - 8) };
    out.copy_from_slice(&input[8..]);
    let mut a = [0u8; 8];
    a.copy_from_slice(&input[..8]);
    let mut b = [0u8; 16];
    for j in (0..6).rev() {
        for i in (1..=n).rev() {
            let t = ((n * j + i) as u64).to_be_bytes();
            for k in 0..8 {
                b[k] = a[k] ^ t[k];
            }
            b[8..].copy_from_slice(&out[(i - 1) * 8..i * 8]);
            block.decrypt(&mut b);
            a.copy_from_slice(&b[..8]);
            out[(i - 1) * 8..i * 8].copy_from_slice(&b[8..]);
        }
    }
    b.zeroize();
    // Constant-time, so a failed check reveals nothing about which bytes differed.
    let difference = a.iter().zip(KEY_WRAP_IV).fold(0u8, |d, (x, y)| d | (x ^ y));
    if difference != 0 {
        out.zeroize();
        return MAL_CIPHER_AUTH_FAILED;
    }
    MAL_CIPHER_OK
}

#[cfg(all(test, target_arch = "aarch64"))]
mod armv8_ctr_tests {
    use super::*;

    /// The aes crate's keystream, one counter block at a time.
    fn reference_keystream(key: &[u8], mut counter: u128, increment: u128, blocks: usize) -> Vec<u8> {
        let block = Block::new(key).unwrap();
        let mut out = Vec::new();
        for _ in 0..blocks {
            let mut keystream = step_counter(&mut counter, increment);
            block.encrypt(&mut keystream);
            out.extend_from_slice(&keystream);
        }
        out
    }

    #[test]
    fn fused_keystream_matches_the_block_cipher_across_counter_carries() {
        let starts = [
            (0, u128::MAX),
            (0x0102_0304_ffff_fffa, u128::MAX),
            (u128::MAX - 5, u128::MAX),
            (0xaaaa_ffff_fffb, 0xffff_ffff),
        ];
        for length in [16u8, 24, 32] {
            let key: Vec<u8> = (0..length).map(|i| i.wrapping_mul(29) ^ 0x5a).collect();
            let keys = aes_ctr_armv8::Keys::new(&key).expect("an ARMv8 CPU with the AES instructions");
            for (start, increment) in starts {
                let blocks = 37;
                let mut counter = start;
                let mut out = vec![0u8; blocks * 16];
                let data = out.as_mut_ptr();
                unsafe { keys.xor_keystream(&mut counter, increment, data, data, blocks) };
                let expected = reference_keystream(&key, start, increment, blocks);
                assert_eq!(out, expected, "key {length} counter {start:x}");
                let mut next = start;
                for _ in 0..blocks {
                    step_counter(&mut next, increment);
                }
                assert_eq!(counter, next, "key {length} counter {start:x}");
            }
        }
    }
}

#[cfg(test)]
mod key_wrap_tests {
    use super::*;

    fn hex(text: &str) -> Vec<u8> {
        (0..text.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&text[i..i + 2], 16).unwrap())
            .collect()
    }

    fn wrap(kek: &[u8], key: &[u8]) -> (i32, Vec<u8>) {
        let mut out = vec![0u8; key.len() + 8];
        let ptr = out.as_mut_ptr();
        (unsafe { mal_aes_key_wrap(kek.as_ptr(), kek.len(), key.as_ptr(), key.len(), ptr) }, out)
    }

    fn unwrap(kek: &[u8], wrapped: &[u8]) -> (i32, Vec<u8>) {
        let mut out = vec![0xffu8; wrapped.len() - 8];
        let (input, len, ptr) = (wrapped.as_ptr(), wrapped.len(), out.as_mut_ptr());
        (unsafe { mal_aes_key_unwrap(kek.as_ptr(), kek.len(), input, len, ptr) }, out)
    }

    // RFC 3394 section 4.6: a 256-bit key wrapped with a 256-bit KEK.
    #[test]
    fn wraps_and_unwraps_the_rfc_3394_vector() {
        let kek = hex("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f");
        let key = hex("00112233445566778899aabbccddeeff000102030405060708090a0b0c0d0e0f");
        let expected = "28c9f404c4b810f4cbccb35cfb87f8263f5786e2d80ed326cbc7f0e71a99f43bfb988b9b7a02dd21";
        let (status, wrapped) = wrap(&kek, &key);
        assert_eq!((status, wrapped.clone()), (MAL_CIPHER_OK, hex(expected)));
        assert_eq!(unwrap(&kek, &wrapped), (MAL_CIPHER_OK, key.clone()));
    }

    #[test]
    fn rejects_and_clears_a_tampered_unwrap() {
        let kek = [7u8; 16];
        let (_, mut wrapped) = wrap(&kek, &[1u8; 16]);
        wrapped[3] ^= 1;
        assert_eq!(unwrap(&kek, &wrapped), (MAL_CIPHER_AUTH_FAILED, vec![0u8; 16]));
    }
}

#[cfg(test)]
mod poly1305_tests {
    use super::*;
    use poly1305::universal_hash::KeyInit;

    fn rustcrypto_tag(key: &[u8; 32], message: &[u8]) -> [u8; 16] {
        let mut mac = poly1305::Poly1305::new(key.into());
        mac.update_padded(message);
        mac.finalize().into()
    }

    fn wide_tag(key: &[u8; 32], message: &[u8]) -> [u8; 16] {
        let mut mac = Poly1305Wide::new(key);
        mac.update_padded(message);
        mac.finalize()
    }

    #[test]
    fn wide_limbs_match_rustcrypto_for_saturated_and_patterned_input() {
        let saturated = [0xffu8; 96];
        let patterned: Vec<u8> = (0..96u32).map(|i| (i * 37 + 11) as u8).collect();
        let keys: [[u8; 32]; 2] = [[0xff; 32], core::array::from_fn(|i| (i * 13 + 1) as u8)];
        for key in &keys {
            for length in 0..=96 {
                for message in [&saturated[..length], &patterned[..length]] {
                    assert_eq!(wide_tag(key, message), rustcrypto_tag(key, message), "length {length}");
                }
            }
        }
    }
}

#[cfg(test)]
mod in_place_tests {
    use super::*;
    use core::mem::MaybeUninit;

    const AES_256_CTR: u32 = 6;
    const AES_256_GCM: u32 = 9;
    /// Update sizes that start and end updates inside keystream blocks and span whole chunks.
    const SPLITS: [usize; 6] = [1, 15, 17, 256, 300, 411];

    /// Runs `input` through a new cipher in SPLITS-sized updates, in place or into a second
    /// buffer, and returns the output, the final status and an encrypting call's tag.
    fn run(kind: u32, encrypt: bool, input: &[u8], in_place: bool, tag: Option<&[u8; 16]>) -> (Vec<u8>, i32, [u8; 16]) {
        let mut state = MaybeUninit::<MalCipher>::uninit();
        let storage = state.as_mut_ptr().cast::<u8>();
        let (key, iv) = ([5u8; 32], [9u8; 16]);
        let iv_len = if kind == AES_256_GCM { 12 } else { 16 };
        let status = unsafe {
            mal_cipher_init(storage, size_of::<MalCipher>(), kind, encrypt, key.as_ptr(), 32, iv.as_ptr(), iv_len)
        };
        assert_eq!(status, MAL_CIPHER_OK);
        let cipher = storage.cast::<MalCipher>();
        if let Some(tag) = tag {
            assert_eq!(unsafe { mal_cipher_set_tag(cipher, tag.as_ptr(), 16) }, MAL_CIPHER_OK);
        }
        let mut data = input.to_vec();
        let mut out = vec![0u8; input.len() + 16];
        let mut offset = 0;
        for size in SPLITS {
            let (mut written, chunk) = (0, &mut data[offset..offset + size]);
            let status = unsafe {
                if in_place {
                    mal_cipher_update_in_place(cipher, chunk.as_mut_ptr(), size, &mut written)
                } else {
                    let target = out[offset..].as_mut_ptr();
                    mal_cipher_update(cipher, chunk.as_ptr(), size, target, out.len() - offset, &mut written)
                }
            };
            assert_eq!((status, written), (MAL_CIPHER_OK, size));
            offset += size;
        }
        let mut tail = [0u8; 16];
        let finished = unsafe { mal_cipher_final(cipher, tail.as_mut_ptr(), 16, &mut 0) };
        let mut computed = [0u8; 16];
        if encrypt && kind == AES_256_GCM {
            assert_eq!(unsafe { mal_cipher_get_tag(cipher, computed.as_mut_ptr(), 16) }, MAL_CIPHER_OK);
        }
        if !in_place {
            data.copy_from_slice(&out[..input.len()]);
        }
        (data, finished, computed)
    }

    #[test]
    fn in_place_updates_match_the_two_buffer_path_across_partial_blocks() {
        let message: Vec<u8> = (0..SPLITS.iter().sum::<usize>()).map(|i| (i * 7 + 3) as u8).collect();
        for kind in [AES_256_CTR, AES_256_GCM] {
            let sealed = run(kind, true, &message, false, None);
            assert_eq!(run(kind, true, &message, true, None), sealed);
            let tag = (kind == AES_256_GCM).then_some(&sealed.2);
            let opened = run(kind, false, &sealed.0, true, tag);
            assert_eq!((opened.0, opened.1), (message.clone(), MAL_CIPHER_OK));
        }
    }

    #[test]
    fn in_place_gcm_decryption_rejects_a_changed_tag() {
        let message = [1u8; 1000];
        let (sealed, _, mut tag) = run(AES_256_GCM, true, &message, true, None);
        tag[0] ^= 1;
        assert_eq!(run(AES_256_GCM, false, &sealed, true, Some(&tag)).1, MAL_CIPHER_AUTH_FAILED);
    }
}

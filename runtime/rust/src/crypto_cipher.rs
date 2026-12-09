//! Streaming symmetric ciphers for node:crypto's Cipheriv/Decipheriv.
//!
//! GCM and ChaCha20-Poly1305 are composed from their stream cipher and
//! universal hash so `update` emits output as it goes; only CBC's partial
//! block (and, when decrypting with padding, the last full block) is held back.
//! Pointers are borrowed for one call; no message string crosses the ABI.

use aes::cipher::{BlockCipherDecrypt, BlockCipherEncrypt, KeyInit, KeyIvInit, StreamCipher};
use aes::{Aes128, Aes192, Aes256};
use des::{TdesEde2, TdesEde3};
use chacha20::ChaCha20;
use ghash::GHash;
use poly1305::universal_hash::UniversalHash;
use poly1305::Poly1305;
use zeroize::Zeroize;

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

type Ctr128<C> = ctr::Ctr128BE<C>;
type Ctr32<C> = ctr::Ctr32BE<C>;

enum Ctr {
    A128(Ctr128<Aes128>),
    A192(Ctr128<Aes192>),
    A256(Ctr128<Aes256>),
    G128(Ctr32<Aes128>),
    G192(Ctr32<Aes192>),
    G256(Ctr32<Aes256>),
}

impl Ctr {
    fn new(key: &[u8], counter: &[u8; 16], gcm: bool) -> Option<Ctr> {
        Some(match (key.len(), gcm) {
            (16, false) => Ctr::A128(Ctr128::new_from_slices(key, counter).ok()?),
            (24, false) => Ctr::A192(Ctr128::new_from_slices(key, counter).ok()?),
            (32, false) => Ctr::A256(Ctr128::new_from_slices(key, counter).ok()?),
            (16, true) => Ctr::G128(Ctr32::new_from_slices(key, counter).ok()?),
            (24, true) => Ctr::G192(Ctr32::new_from_slices(key, counter).ok()?),
            (32, true) => Ctr::G256(Ctr32::new_from_slices(key, counter).ok()?),
            _ => return None,
        })
    }

    fn apply(&mut self, data: &mut [u8]) {
        match self {
            Ctr::A128(c) => c.apply_keystream(data),
            Ctr::A192(c) => c.apply_keystream(data),
            Ctr::A256(c) => c.apply_keystream(data),
            Ctr::G128(c) => c.apply_keystream(data),
            Ctr::G192(c) => c.apply_keystream(data),
            Ctr::G256(c) => c.apply_keystream(data),
        }
    }
}

/// A universal hash fed in arbitrary chunks, zero-padding each section to 16 bytes.
struct Mac<H: UniversalHash> {
    hash: Option<H>,
    pending: [u8; 16],
    pending_len: usize,
}

impl<H: UniversalHash> Mac<H> {
    fn new(hash: H) -> Self {
        Mac {
            hash: Some(hash),
            pending: [0; 16],
            pending_len: 0,
        }
    }

    fn absorb(&mut self, mut data: &[u8]) {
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
            hash.update_padded(&self.pending);
            self.pending_len = 0;
        }
        let full = data.len() / 16 * 16;
        if full > 0 {
            hash.update_padded(&data[..full]);
        }
        let rest = &data[full..];
        self.pending[..rest.len()].copy_from_slice(rest);
        self.pending_len = rest.len();
    }

    fn pad(&mut self) {
        if self.pending_len > 0 {
            if let Some(hash) = self.hash.as_mut() {
                hash.update_padded(&self.pending[..self.pending_len]);
            }
            self.pending_len = 0;
        }
    }

    fn finish(&mut self, lengths: &[u8; 16]) -> [u8; 16] {
        self.pad();
        let mut out = [0u8; 16];
        if let Some(mut hash) = self.hash.take() {
            hash.update_padded(lengths);
            out.copy_from_slice(&hash.finalize());
        }
        out
    }
}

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
    Ctr(Ctr),
    Gcm {
        ctr: Ctr,
        mac: Mac<GHash>,
        mask: [u8; 16],
    },
    Chacha {
        stream: ChaCha20,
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
                Block::new(key).ok_or(MAL_CIPHER_INVALID_KEY)?;
                let counter: [u8; 16] = iv.try_into().map_err(|_| MAL_CIPHER_INVALID_IV)?;
                Mode::Ctr(Ctr::new(key, &counter, false).ok_or(MAL_CIPHER_INVALID_KEY)?)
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
                let mut counter = j0;
                let next = u32::from_be_bytes([j0[12], j0[13], j0[14], j0[15]]).wrapping_add(1);
                counter[12..].copy_from_slice(&next.to_be_bytes());
                let ctr = Ctr::new(key, &counter, true).ok_or(MAL_CIPHER_INVALID_KEY)?;
                Mode::Gcm {
                    ctr,
                    mac: Mac::new(GHash::new((&h).into())),
                    mask,
                }
            }
            10 => {
                if key.len() != 32 {
                    return Err(MAL_CIPHER_INVALID_KEY);
                }
                if iv.len() != 12 {
                    return Err(MAL_CIPHER_INVALID_IV);
                }
                let mut stream =
                    ChaCha20::new_from_slices(key, iv).map_err(|_| MAL_CIPHER_INVALID_KEY)?;
                let mut block0 = [0u8; 64];
                stream.apply_keystream(&mut block0);
                let mac = Mac::new(
                    Poly1305::new_from_slice(&block0[..32]).map_err(|_| MAL_CIPHER_INVALID_KEY)?,
                );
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
                out[..input.len()].copy_from_slice(input);
                ctr.apply(&mut out[..input.len()]);
                Ok(input.len())
            }
            Mode::Gcm { ctr, mac, .. } => {
                out[..input.len()].copy_from_slice(input);
                if !encrypt {
                    mac.absorb(input);
                }
                ctr.apply(&mut out[..input.len()]);
                if encrypt {
                    mac.absorb(&out[..input.len()]);
                }
                Ok(input.len())
            }
            Mode::Chacha { stream, mac } => {
                out[..input.len()].copy_from_slice(input);
                if !encrypt {
                    mac.absorb(input);
                }
                stream.apply_keystream(&mut out[..input.len()]);
                if encrypt {
                    mac.absorb(&out[..input.len()]);
                }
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

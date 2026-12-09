//! Node's `pfx` option. A PKCS#12 file is read the way OpenSSL 3's `PKCS12_parse` reads it
//! under the default provider, and comes out as the PEM the `cert` and `key` options carry,
//! so every TLS entry point shares one credential path.
//!
//! The BER is walked by hand, as `crate::x509` walks certificates: generic ASN.1 decoders
//! would add about 100 KB to every TLS image for a rarely used option. Hashing, HMAC and
//! PBKDF2 come from ring, which TLS already links.

use super::{input, output, MAL_TLS_STATUS_INVALID_ARGUMENT};
use cbc::cipher::block_padding::Pkcs7;
use cbc::cipher::{BlockCipherDecrypt, BlockModeDecrypt, KeyInit, KeyIvInit};
use core::num::NonZeroU32;
use ring::{digest, hmac, pbkdf2};
use rustls::pki_types::{PrivateKeyDer, PrivatePkcs8KeyDer};
use std::borrow::Cow;

/// OpenSSL's "not enough data": the input ends inside an ASN.1 value.
pub const MAL_TLS_STATUS_PFX_TRUNCATED: i32 = -8;
/// OpenSSL's "wrong tag": the input is not PKCS#12 DER or BER.
pub const MAL_TLS_STATUS_PFX_MALFORMED: i32 = -9;
/// OpenSSL's "mac verify failure", which is how a wrong passphrase shows.
pub const MAL_TLS_STATUS_PFX_MAC: i32 = -10;
/// An algorithm outside OpenSSL's default provider, such as the RC2 of `-legacy` exports.
pub const MAL_TLS_STATUS_PFX_UNSUPPORTED: i32 = -11;
/// OpenSSL's "bad decrypt", reachable only without a MAC to catch the passphrase first.
pub const MAL_TLS_STATUS_PFX_DECRYPT: i32 = -12;
/// The file holds no private key.
pub const MAL_TLS_STATUS_PFX_NO_KEY: i32 = -13;
/// The file holds no certificate for its private key.
pub const MAL_TLS_STATUS_PFX_NO_CERT: i32 = -14;

// Object identifiers as their DER content octets.
const DATA: &[u8] = &[0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x07, 0x01];
const ENCRYPTED_DATA: &[u8] = &[0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x07, 0x06];
const KEY_BAG: &[u8] = &[
    0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x0c, 0x0a, 0x01, 0x01,
];
const SHROUDED_KEY_BAG: &[u8] = &[
    0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x0c, 0x0a, 0x01, 0x02,
];
const CERT_BAG: &[u8] = &[
    0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x0c, 0x0a, 0x01, 0x03,
];
const SAFE_CONTENTS_BAG: &[u8] = &[
    0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x0c, 0x0a, 0x01, 0x06,
];
const X509_CERTIFICATE: &[u8] = &[0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x09, 0x16, 0x01];
const PBE_SHA1_3DES: &[u8] = &[0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x0c, 0x01, 0x03];
const PBE_SHA1_2DES: &[u8] = &[0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x0c, 0x01, 0x04];
const PBES2: &[u8] = &[0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x05, 0x0d];
const PBKDF2: &[u8] = &[0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x05, 0x0c];
const HMAC_SHA1: &[u8] = &[0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x02, 0x07];
const HMAC_SHA256: &[u8] = &[0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x02, 0x09];
const HMAC_SHA384: &[u8] = &[0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x02, 0x0a];
const HMAC_SHA512: &[u8] = &[0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x02, 0x0b];
const SHA1: &[u8] = &[0x2b, 0x0e, 0x03, 0x02, 0x1a];
const SHA256: &[u8] = &[0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x02, 0x01];
const SHA384: &[u8] = &[0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x02, 0x02];
const SHA512: &[u8] = &[0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x02, 0x03];
const AES_128_CBC: &[u8] = &[0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x01, 0x02];
const AES_192_CBC: &[u8] = &[0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x01, 0x16];
const AES_256_CBC: &[u8] = &[0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x01, 0x2a];
const DES_EDE3_CBC: &[u8] = &[0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x03, 0x07];

const INTEGER: u8 = 0x02;
const OCTET_STRING: u8 = 0x04;
const OBJECT_IDENTIFIER: u8 = 0x06;
const SEQUENCE: u8 = 0x30;
const CONSTRUCTED: u8 = 0x20;
const CONTEXT_0: u8 = 0x80;
/// Bounds the recursion of indefinite lengths and segmented strings on hostile input.
const MAX_DEPTH: usize = 32;
/// Nested SafeContents bags deeper than this are ignored rather than recursed into.
const MAX_BAG_DEPTH: usize = 4;

/// Splits one BER element off `input` into its tag, its content and the rest. An indefinite
/// length ends at the end-of-contents marker, which the content leaves out. Like OpenSSL, a
/// length past the end of the input is reported before an unexpected tag.
fn element(input: &[u8], depth: usize) -> Result<(u8, &[u8], &[u8]), i32> {
    if depth > MAX_DEPTH {
        return Err(MAL_TLS_STATUS_PFX_MALFORMED);
    }
    let [tag, first, rest @ ..] = input else {
        return Err(MAL_TLS_STATUS_PFX_TRUNCATED);
    };
    if tag & 0x1f == 0x1f {
        return Err(MAL_TLS_STATUS_PFX_MALFORMED);
    }
    if *first == 0x80 {
        if tag & CONSTRUCTED == 0 {
            return Err(MAL_TLS_STATUS_PFX_MALFORMED);
        }
        let mut cursor = rest;
        while !cursor.starts_with(&[0, 0]) {
            cursor = element(cursor, depth + 1)?.2;
        }
        return Ok((*tag, &rest[..rest.len() - cursor.len()], &cursor[2..]));
    }
    let (length, rest) = if *first < 0x80 {
        (usize::from(*first), rest)
    } else {
        let count = usize::from(first & 0x7f);
        let digits = rest.get(..count).ok_or(MAL_TLS_STATUS_PFX_TRUNCATED)?;
        if count > 4 {
            return Err(MAL_TLS_STATUS_PFX_MALFORMED);
        }
        (
            digits
                .iter()
                .fold(0, |length, &digit| length << 8 | usize::from(digit)),
            &rest[count..],
        )
    };
    if length > rest.len() {
        return Err(MAL_TLS_STATUS_PFX_TRUNCATED);
    }
    Ok((*tag, &rest[..length], &rest[length..]))
}

/// The elements of one constructed value, in order.
struct Reader<'a> {
    input: &'a [u8],
    depth: usize,
}

impl<'a> Reader<'a> {
    fn new(input: &'a [u8], depth: usize) -> Self {
        Self { input, depth }
    }

    fn is_empty(&self) -> bool {
        self.input.is_empty()
    }

    fn next(&mut self) -> Result<(u8, &'a [u8]), i32> {
        let (tag, content, rest) = element(self.input, self.depth)?;
        self.input = rest;
        Ok((tag, content))
    }

    /// The next element whole, header included.
    fn raw(&mut self) -> Result<&'a [u8], i32> {
        let start = self.input;
        self.next()?;
        Ok(&start[..start.len() - self.input.len()])
    }

    fn expect(&mut self, tag: u8) -> Result<&'a [u8], i32> {
        match self.next()? {
            (found, content) if found == tag => Ok(content),
            _ => Err(MAL_TLS_STATUS_PFX_MALFORMED),
        }
    }

    fn optional(&mut self, tag: u8) -> Result<Option<&'a [u8]>, i32> {
        if self.input.first() == Some(&tag) {
            self.expect(tag).map(Some)
        } else {
            Ok(None)
        }
    }

    fn nested(&self, content: &'a [u8]) -> Self {
        Self::new(content, self.depth + 1)
    }

    fn sequence(&mut self) -> Result<Self, i32> {
        let content = self.expect(SEQUENCE)?;
        Ok(self.nested(content))
    }

    /// `[0] EXPLICIT`, or `None` when the next element is something else.
    fn explicit(&mut self) -> Result<Option<Self>, i32> {
        Ok(self
            .optional(CONTEXT_0 | CONSTRUCTED)?
            .map(|content| self.nested(content)))
    }

    /// An OCTET STRING, or with `implicit` its `[0] IMPLICIT` form. BER may split the content
    /// into segments under a constructed tag.
    fn octets(&mut self, implicit: bool) -> Result<Cow<'a, [u8]>, i32> {
        let base = if implicit { CONTEXT_0 } else { OCTET_STRING };
        match self.next()? {
            (tag, content) if tag == base => Ok(Cow::Borrowed(content)),
            (tag, content) if tag == base | CONSTRUCTED => {
                let mut segments = self.nested(content);
                let mut joined = Vec::new();
                while !segments.is_empty() {
                    joined.extend_from_slice(&segments.octets(false)?);
                }
                Ok(Cow::Owned(joined))
            }
            _ => Err(MAL_TLS_STATUS_PFX_MALFORMED),
        }
    }

    fn integer(&mut self) -> Result<u32, i32> {
        match self.expect(INTEGER)? {
            [first, ..] if first & 0x80 != 0 => Err(MAL_TLS_STATUS_PFX_MALFORMED),
            digits @ [_, ..] if digits.len() <= 5 => u32::try_from(
                digits
                    .iter()
                    .fold(0u64, |value, &digit| value << 8 | u64::from(digit)),
            )
            .map_err(|_| MAL_TLS_STATUS_PFX_MALFORMED),
            _ => Err(MAL_TLS_STATUS_PFX_MALFORMED),
        }
    }

    /// An `AlgorithmIdentifier`: the OID and a reader over SEQUENCE parameters, if any.
    fn algorithm(&mut self) -> Result<(&'a [u8], Option<(u8, &'a [u8])>), i32> {
        let mut algorithm = self.sequence()?;
        let oid = algorithm.expect(OBJECT_IDENTIFIER)?;
        let parameters = if algorithm.is_empty() {
            None
        } else {
            Some(algorithm.next()?)
        };
        Ok((oid, parameters))
    }

    fn parameters(&self, parameters: Option<(u8, &'a [u8])>) -> Result<Self, i32> {
        match parameters {
            Some((SEQUENCE, content)) => Ok(self.nested(content)),
            _ => Err(MAL_TLS_STATUS_PFX_MALFORMED),
        }
    }
}

/// One password candidate in both encodings PKCS#12 uses: PBKDF2 takes the passphrase bytes,
/// while the PKCS#12 KDF of the MAC and of 3DES takes a NUL-terminated big-endian BMPString.
struct Password {
    text: Vec<u8>,
    bmp: Vec<u8>,
}

/// Like OpenSSL, an empty passphrase tries an absent password before the empty one; the two
/// differ only in the BMPString terminator. Text that is not UTF-8 is widened byte by byte.
fn passwords(passphrase: &[u8]) -> Vec<Password> {
    // OpenSSL receives the passphrase as a C string.
    let passphrase = passphrase
        .split(|&byte| byte == 0)
        .next()
        .unwrap_or_default();
    if passphrase.is_empty() {
        return vec![
            Password {
                text: Vec::new(),
                bmp: Vec::new(),
            },
            Password {
                text: Vec::new(),
                bmp: vec![0, 0],
            },
        ];
    }
    let mut bmp: Vec<u8> = match core::str::from_utf8(passphrase) {
        Ok(text) => text.encode_utf16().flat_map(u16::to_be_bytes).collect(),
        Err(_) => passphrase.iter().flat_map(|&byte| [0, byte]).collect(),
    };
    bmp.extend([0, 0]);
    vec![Password {
        text: passphrase.to_vec(),
        bmp,
    }]
}

struct MacData<'a> {
    digest_algorithm: &'a [u8],
    digest: Cow<'a, [u8]>,
    salt: Cow<'a, [u8]>,
    iterations: u32,
}

fn mac_matches(mac: &MacData<'_>, data: &[u8], password: &Password) -> Result<bool, i32> {
    let (digest, algorithm) = match mac.digest_algorithm {
        SHA1 => (
            &digest::SHA1_FOR_LEGACY_USE_ONLY,
            hmac::HMAC_SHA1_FOR_LEGACY_USE_ONLY,
        ),
        SHA256 => (&digest::SHA256, hmac::HMAC_SHA256),
        SHA384 => (&digest::SHA384, hmac::HMAC_SHA384),
        SHA512 => (&digest::SHA512, hmac::HMAC_SHA512),
        _ => return Err(MAL_TLS_STATUS_PFX_UNSUPPORTED),
    };
    let key = pkcs12_kdf(
        digest,
        &password.bmp,
        &mac.salt,
        3,
        mac.iterations,
        digest.output_len(),
    )?;
    let key = hmac::Key::new(algorithm, &key);
    Ok(hmac::verify(&key, data, &mac.digest).is_ok())
}

/// The KDF of RFC 7292 Appendix B.2.
fn pkcs12_kdf(
    algorithm: &'static digest::Algorithm,
    password: &[u8],
    salt: &[u8],
    id: u8,
    iterations: u32,
    length: usize,
) -> Result<Vec<u8>, i32> {
    if iterations < 1 {
        return Err(MAL_TLS_STATUS_PFX_MALFORMED);
    }
    let (u, v) = (algorithm.output_len(), algorithm.block_len());
    let fill = |data: &[u8]| -> Vec<u8> {
        let length = data.len().div_ceil(v) * v;
        (0..length).map(|i| data[i % data.len()]).collect()
    };
    let mut input = fill(salt);
    input.extend(fill(password));
    let mut out = Vec::with_capacity(length);
    loop {
        let mut context = digest::Context::new(algorithm);
        context.update(&vec![id; v]);
        context.update(&input);
        let mut hash = context.finish();
        for _ in 1..iterations {
            hash = digest::digest(algorithm, hash.as_ref());
        }
        let hash = hash.as_ref();
        out.extend_from_slice(&hash[..u.min(length - out.len())]);
        if out.len() == length {
            return Ok(out);
        }
        // Each v-byte block of the input becomes (block + hash repeated + 1) mod 2^(8v).
        for block in input.chunks_mut(v) {
            let mut carry = 1u16;
            for k in (0..v).rev() {
                let sum = u16::from(block[k]) + u16::from(hash[k % u]) + carry;
                block[k] = sum as u8;
                carry = sum >> 8;
            }
        }
    }
}

fn cbc_decrypt<C: BlockCipherDecrypt + KeyInit>(
    key: &[u8],
    iv: &[u8],
    ciphertext: &[u8],
) -> Result<Vec<u8>, i32> {
    let decryptor =
        cbc::Decryptor::<C>::new_from_slices(key, iv).map_err(|_| MAL_TLS_STATUS_PFX_MALFORMED)?;
    let mut buffer = ciphertext.to_vec();
    let length = decryptor
        .decrypt_padded::<Pkcs7>(&mut buffer)
        .map_err(|_| MAL_TLS_STATUS_PFX_DECRYPT)?
        .len();
    buffer.truncate(length);
    Ok(buffer)
}

/// PBES2 (RFC 8018) with PBKDF2 and a CBC cipher, the combinations OpenSSL writes.
fn pbes2(mut params: Reader<'_>, ciphertext: &[u8], password: &Password) -> Result<Vec<u8>, i32> {
    let (kdf, kdf_params) = params.algorithm()?;
    let (cipher, iv) = params.algorithm()?;
    if kdf != PBKDF2 {
        return Err(MAL_TLS_STATUS_PFX_UNSUPPORTED);
    }
    let mut kdf = params.parameters(kdf_params)?;
    let salt = kdf.octets(false)?;
    let iterations = NonZeroU32::new(kdf.integer()?).ok_or(MAL_TLS_STATUS_PFX_MALFORMED)?;
    let declared_length = if kdf.input.first() == Some(&INTEGER) {
        Some(kdf.integer()?)
    } else {
        None
    };
    // The PRF defaults to HMAC-SHA1.
    let prf = match if kdf.is_empty() {
        HMAC_SHA1
    } else {
        kdf.algorithm()?.0
    } {
        HMAC_SHA1 => pbkdf2::PBKDF2_HMAC_SHA1,
        HMAC_SHA256 => pbkdf2::PBKDF2_HMAC_SHA256,
        HMAC_SHA384 => pbkdf2::PBKDF2_HMAC_SHA384,
        HMAC_SHA512 => pbkdf2::PBKDF2_HMAC_SHA512,
        _ => return Err(MAL_TLS_STATUS_PFX_UNSUPPORTED),
    };
    let key_length = match cipher {
        AES_128_CBC => 16,
        AES_192_CBC | DES_EDE3_CBC => 24,
        AES_256_CBC => 32,
        _ => return Err(MAL_TLS_STATUS_PFX_UNSUPPORTED),
    };
    if declared_length.is_some_and(|length| length as usize != key_length) {
        return Err(MAL_TLS_STATUS_PFX_MALFORMED);
    }
    let Some((OCTET_STRING, iv)) = iv else {
        return Err(MAL_TLS_STATUS_PFX_MALFORMED);
    };
    let mut key = vec![0; key_length];
    pbkdf2::derive(prf, iterations, &salt, &password.text, &mut key);
    match cipher {
        AES_128_CBC => cbc_decrypt::<aes::Aes128>(&key, iv, ciphertext),
        AES_192_CBC => cbc_decrypt::<aes::Aes192>(&key, iv, ciphertext),
        AES_256_CBC => cbc_decrypt::<aes::Aes256>(&key, iv, ciphertext),
        _ => cbc_decrypt::<des::TdesEde3>(&key, iv, ciphertext),
    }
}

/// PKCS#12 PBE (RFC 7292 Appendix C) with 3DES, whose key and IV come from the SHA-1 KDF.
fn pkcs12_pbe<C: BlockCipherDecrypt + KeyInit>(
    mut params: Reader<'_>,
    ciphertext: &[u8],
    password: &Password,
    key_length: usize,
) -> Result<Vec<u8>, i32> {
    let salt = params.octets(false)?;
    let iterations = params.integer()?;
    let derive = |id, length| {
        pkcs12_kdf(
            &digest::SHA1_FOR_LEGACY_USE_ONLY,
            &password.bmp,
            &salt,
            id,
            iterations,
            length,
        )
    };
    cbc_decrypt::<C>(&derive(1, key_length)?, &derive(2, 8)?, ciphertext)
}

/// Decrypts with the `AlgorithmIdentifier` at the front of `reader`.
fn decrypt(
    reader: &mut Reader<'_>,
    ciphertext: &[u8],
    password: &Password,
) -> Result<Vec<u8>, i32> {
    let (algorithm, params) = reader.algorithm()?;
    let supported = matches!(algorithm, PBES2 | PBE_SHA1_3DES | PBE_SHA1_2DES);
    if !supported {
        return Err(MAL_TLS_STATUS_PFX_UNSUPPORTED);
    }
    let params = reader.parameters(params)?;
    match algorithm {
        PBES2 => pbes2(params, ciphertext, password),
        PBE_SHA1_3DES => pkcs12_pbe::<des::TdesEde3>(params, ciphertext, password, 24),
        _ => pkcs12_pbe::<des::TdesEde2>(params, ciphertext, password, 16),
    }
}

#[derive(Default)]
struct Contents {
    key: Option<Vec<u8>>,
    certificates: Vec<Vec<u8>>,
}

fn read_bags(
    safe_contents: &[u8],
    password: &Password,
    contents: &mut Contents,
    depth: usize,
) -> Result<(), i32> {
    let mut bags = Reader::new(safe_contents, depth).sequence()?;
    while !bags.is_empty() {
        let mut bag = bags.sequence()?;
        let id = bag.expect(OBJECT_IDENTIFIER)?;
        let mut value = bag.explicit()?.ok_or(MAL_TLS_STATUS_PFX_MALFORMED)?;
        match id {
            // Like OpenSSL, the first private key wins.
            KEY_BAG if contents.key.is_none() => contents.key = Some(value.raw()?.to_vec()),
            SHROUDED_KEY_BAG if contents.key.is_none() => {
                let mut shrouded = value.sequence()?;
                let algorithm = shrouded.raw()?;
                let mut algorithm = shrouded.nested(algorithm);
                let ciphertext = shrouded.octets(false)?;
                contents.key = Some(decrypt(&mut algorithm, &ciphertext, password)?);
            }
            CERT_BAG => {
                let mut certificate = value.sequence()?;
                if certificate.expect(OBJECT_IDENTIFIER)? == X509_CERTIFICATE {
                    let mut der = certificate
                        .explicit()?
                        .ok_or(MAL_TLS_STATUS_PFX_MALFORMED)?;
                    contents.certificates.push(der.octets(false)?.into_owned());
                }
            }
            SAFE_CONTENTS_BAG if depth < MAX_BAG_DEPTH => {
                read_bags(value.raw()?, password, contents, depth + 1)?;
            }
            _ => {}
        }
    }
    Ok(())
}

fn read_pfx(pfx: &[u8], passphrase: &[u8]) -> Result<Contents, i32> {
    let mut pfx = Reader::new(pfx, 0).sequence()?;
    // OpenSSL does not check the version.
    pfx.expect(INTEGER)?;
    let mut auth_safe = pfx.sequence()?;
    if auth_safe.expect(OBJECT_IDENTIFIER)? != DATA {
        return Err(MAL_TLS_STATUS_PFX_UNSUPPORTED);
    }
    let auth_safe = auth_safe
        .explicit()?
        .ok_or(MAL_TLS_STATUS_PFX_MALFORMED)?
        .octets(false)?;
    let mac = if pfx.is_empty() {
        None
    } else {
        let mut mac = pfx.sequence()?;
        let mut info = mac.sequence()?;
        let digest_algorithm = info.algorithm()?.0;
        let digest = info.octets(false)?;
        let salt = mac.octets(false)?;
        let iterations = if mac.is_empty() { 1 } else { mac.integer()? };
        Some(MacData {
            digest_algorithm,
            digest,
            salt,
            iterations,
        })
    };
    let mut candidates = passwords(passphrase);
    let password = match &mac {
        None => candidates.swap_remove(0),
        Some(mac) => {
            let mut matched = None;
            for candidate in candidates {
                if mac_matches(mac, &auth_safe, &candidate)? {
                    matched = Some(candidate);
                    break;
                }
            }
            matched.ok_or(MAL_TLS_STATUS_PFX_MAC)?
        }
    };
    let mut contents = Contents::default();
    let mut infos = Reader::new(&auth_safe, 0).sequence()?;
    while !infos.is_empty() {
        let mut info = infos.sequence()?;
        let content_type = info.expect(OBJECT_IDENTIFIER)?;
        let Some(mut content) = info.explicit()? else {
            continue;
        };
        if content_type == DATA {
            read_bags(&content.octets(false)?, &password, &mut contents, 0)?;
        } else if content_type == ENCRYPTED_DATA {
            let mut encrypted = content.sequence()?;
            encrypted.expect(INTEGER)?;
            let mut info = encrypted.sequence()?;
            info.expect(OBJECT_IDENTIFIER)?;
            let algorithm = info.raw()?;
            let mut algorithm = info.nested(algorithm);
            if info.is_empty() {
                continue;
            }
            let ciphertext = info.octets(true)?;
            let plaintext = decrypt(&mut algorithm, &ciphertext, &password)?;
            read_bags(&plaintext, &password, &mut contents, 0)?;
        }
    }
    Ok(contents)
}

/// OpenSSL 3 takes the certificate whose public key matches the private key as the leaf and
/// keeps the rest, in file order, as its chain. A key rustls cannot load falls back to the
/// first certificate, so the mismatch surfaces where the configuration is built.
fn leaf_index(key: &[u8], certificates: &[Vec<u8>]) -> Option<usize> {
    let key = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(key));
    let public = rustls::crypto::ring::sign::any_supported_type(&key)
        .ok()
        .and_then(|signer| signer.public_key().map(|public| public.as_ref().to_vec()));
    let Some(public) = public else {
        return (!certificates.is_empty()).then_some(0);
    };
    certificates.iter().position(|certificate| {
        crate::x509::parse(certificate).is_some_and(|parsed| parsed.spki_tlv == public.as_slice())
    })
}

fn push_pem(out: &mut Vec<u8>, label: &[u8], der: &[u8]) {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    out.extend_from_slice(b"-----BEGIN ");
    out.extend_from_slice(label);
    out.extend_from_slice(b"-----\n");
    for line in der.chunks(48) {
        for group in line.chunks(3) {
            let bits = group.iter().enumerate().fold(0u32, |bits, (i, &byte)| {
                bits | u32::from(byte) << (16 - 8 * i)
            });
            for i in 0..4 {
                out.push(if i <= group.len() {
                    ALPHABET[(bits >> (18 - 6 * i)) as usize & 63]
                } else {
                    b'='
                });
            }
        }
        out.push(b'\n');
    }
    out.extend_from_slice(b"-----END ");
    out.extend_from_slice(label);
    out.extend_from_slice(b"-----\n");
}

/// The PKCS#8 key PEM and the certificate chain PEM, leaf first.
fn decode(pfx: &[u8], passphrase: &[u8]) -> Result<(Vec<u8>, Vec<u8>), i32> {
    let mut contents = read_pfx(pfx, passphrase)?;
    let key = contents.key.ok_or(MAL_TLS_STATUS_PFX_NO_KEY)?;
    let leaf = leaf_index(&key, &contents.certificates).ok_or(MAL_TLS_STATUS_PFX_NO_CERT)?;
    let certificate = contents.certificates.remove(leaf);
    contents.certificates.insert(0, certificate);
    let mut key_pem = Vec::new();
    push_pem(&mut key_pem, b"PRIVATE KEY", &key);
    let mut chain_pem = Vec::new();
    for certificate in &contents.certificates {
        push_pem(&mut chain_pem, b"CERTIFICATE", certificate);
    }
    Ok((key_pem, chain_pem))
}

#[no_mangle]
/// # Safety
/// Every non-null pointer must be valid for its stated length or output slot.
pub unsafe extern "C" fn mal_tls_pfx_decode(
    pfx: *const u8,
    pfx_len: usize,
    passphrase: *const u8,
    passphrase_len: usize,
    output_pem: *mut u8,
    output_len: usize,
    out_key_len: *mut usize,
) -> isize {
    let (Some(pfx), Some(passphrase), Some(destination)) = (unsafe {
        (
            input(pfx, pfx_len),
            input(passphrase, passphrase_len),
            output(output_pem, output_len),
        )
    }) else {
        return MAL_TLS_STATUS_INVALID_ARGUMENT as isize;
    };
    if out_key_len.is_null() {
        return MAL_TLS_STATUS_INVALID_ARGUMENT as isize;
    }
    match decode(pfx, passphrase) {
        Ok((key_pem, chain_pem)) => {
            let total = key_pem.len() + chain_pem.len();
            if total <= destination.len() {
                destination[..key_pem.len()].copy_from_slice(&key_pem);
                destination[key_pem.len()..total].copy_from_slice(&chain_pem);
            }
            unsafe { *out_key_len = key_pem.len() };
            total as isize
        }
        Err(status) => status as isize,
    }
}

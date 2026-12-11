//! Asymmetric keys for node:crypto and WebCrypto: RSA, EC (P-256, P-384, P-521,
//! secp256k1), Ed25519 and X25519 key import/export in PEM, DER, raw and JWK
//! components, signing, verification and key agreement.
//!
//! ring signs and verifies RSA, Ed25519 and the ECDSA curve/digest pairs it
//! implements, which are its fastest paths. RustCrypto covers the rest of EC:
//! P-521 and secp256k1, ECDSA with any SHA-2 digest, ECDH, public points derived
//! from scalars and point decompression; it also generates RSA and EC keys. The
//! PKCS#1/PKCS#8/SPKI/SEC1 framing is read and written here because ring neither
//! exports keys nor exposes RSA's CRT components. Handles are reference counted:
//! `mal_pkey_retain` shares one with another owner, such as a worker-pool job
//! signing with a key its JavaScript object may drop meanwhile, and each owner
//! releases it with `mal_pkey_free`. No Rust panic or message string crosses the ABI.

use alloc::{boxed::Box, format, sync::Arc, vec, vec::Vec};
use core::mem::{ManuallyDrop, MaybeUninit};
use once_cell::race::OnceBox;
use p256::ecdsa::signature::hazmat::{PrehashSigner, PrehashVerifier};
use p256::elliptic_curve::sec1::ToSec1Point;
use p256::elliptic_curve::Generate;
use ring::rand::{SecureRandom, SystemRandom};
use ring::signature::{self, EcdsaKeyPair, Ed25519KeyPair, KeyPair, RsaKeyPair, UnparsedPublicKey};
use rsa::pkcs1::{DecodeRsaPrivateKey, EncodeRsaPrivateKey, EncodeRsaPublicKey};
use rsa::rand_core::{TryCryptoRng, TryRng};
use rsa::traits::PublicKeyParts;
use sha2::digest::FixedOutputReset;
use sha2::Digest;
use zeroize::{Zeroize, Zeroizing};

use crate::crypto_key_encryption;

pub const MAL_PKEY_OK: i32 = 0;
pub const MAL_PKEY_INVALID_KEY: i32 = 1;
pub const MAL_PKEY_UNSUPPORTED: i32 = 2;
pub const MAL_PKEY_UNSUPPORTED_ENCRYPTION: i32 = 3;
pub const MAL_PKEY_BAD_SIGNATURE: i32 = 4;
pub const MAL_PKEY_BUFFER_TOO_SMALL: i32 = 5;
pub const MAL_PKEY_NOT_PRIVATE: i32 = 6;
pub const MAL_PKEY_INVALID_ARGUMENT: i32 = 7;
pub const MAL_PKEY_BAD_DECRYPT: i32 = 8;
pub const MAL_PKEY_PASSPHRASE_REQUIRED: i32 = 9;
pub const MAL_PKEY_DATA_TOO_LARGE_FOR_KEY_SIZE: i32 = 10;
pub const MAL_PKEY_DATA_TOO_SMALL_FOR_KEY_SIZE: i32 = 11;
pub const MAL_PKEY_DATA_TOO_LARGE_FOR_MODULUS: i32 = 12;
pub const MAL_PKEY_DATA_GREATER_THAN_MOD_LEN: i32 = 13;
pub const MAL_PKEY_DATA_TOO_SMALL: i32 = 14;
pub const MAL_PKEY_OAEP_DECODING_ERROR: i32 = 15;
pub const MAL_PKEY_INVALID_PADDING: i32 = 16;
pub const MAL_PKEY_BLOCK_TYPE_IS_NOT_01: i32 = 17;
pub const MAL_PKEY_BAD_FIXED_HEADER_DECRYPT: i32 = 18;
pub const MAL_PKEY_NULL_BEFORE_BLOCK_MISSING: i32 = 19;
pub const MAL_PKEY_BAD_PAD_BYTE_COUNT: i32 = 20;
pub const MAL_PKEY_DIGEST_TOO_BIG_FOR_RSA_KEY: i32 = 21;
pub const MAL_PKEY_KEY_SIZE_TOO_SMALL: i32 = 22;
pub const MAL_PKEY_ILLEGAL_PADDING_MODE: i32 = 23;
pub const MAL_PKEY_DIGEST_NOT_ALLOWED: i32 = 24;
pub const MAL_PKEY_PSS_SALT_TOO_SMALL: i32 = 25;
pub const MAL_PKEY_KEY_TYPE_NOT_SUPPORTED: i32 = 26;
pub const MAL_PKEY_INVALID_SALT_LENGTH: i32 = 27;
pub const MAL_PKEY_PEM_NOT_ENCRYPTED: i32 = 28;
pub const MAL_PKEY_PEM_NOT_DEK_INFO: i32 = 29;

const KIND_RSA: u32 = 1;
const KIND_EC_P256: u32 = 2;
const KIND_EC_P384: u32 = 3;
const KIND_ED25519: u32 = 4;
const KIND_EC_P521: u32 = 5;
const KIND_EC_SECP256K1: u32 = 6;
const KIND_X25519: u32 = 7;
const KIND_RSA_PSS: u32 = 8;

const FORMAT_PEM: u32 = 0;
const FORMAT_DER: u32 = 1;

const TYPE_PKCS1: u32 = 1;
const TYPE_PKCS8: u32 = 2;
const TYPE_SPKI: u32 = 3;
const TYPE_SEC1: u32 = 4;

const HASH_NONE: u32 = 0;
const HASH_SHA256: u32 = 1;
const HASH_SHA384: u32 = 2;
const HASH_SHA512: u32 = 3;
const HASH_SHA1: u32 = 4;
const HASH_SHA224: u32 = 5;

/// Runs `$body` with `$digest` bound to the RustCrypto hash that `$hash` names.
macro_rules! with_digest {
    ($hash:expr, $digest:ident => $body:expr, $otherwise:expr) => {
        match $hash {
            HASH_SHA1 => {
                type $digest = sha1::Sha1;
                $body
            }
            HASH_SHA224 => {
                type $digest = sha2::Sha224;
                $body
            }
            HASH_SHA256 => {
                type $digest = sha2::Sha256;
                $body
            }
            HASH_SHA384 => {
                type $digest = sha2::Sha384;
                $body
            }
            HASH_SHA512 => {
                type $digest = sha2::Sha512;
                $body
            }
            _ => $otherwise,
        }
    };
}

const OID_RSA: &[u8] = &[0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01];
const OID_RSA_PSS: &[u8] = &[0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0a];
const OID_MGF1: &[u8] = &[0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x08];
const OID_SHA1: &[u8] = &[0x2b, 0x0e, 0x03, 0x02, 0x1a];
const OID_SHA2_ARC: &[u8] = &[0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x02];
const OID_EC: &[u8] = &[0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01];
const OID_P256: &[u8] = &[0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07];
const OID_P384: &[u8] = &[0x2b, 0x81, 0x04, 0x00, 0x22];
const OID_P521: &[u8] = &[0x2b, 0x81, 0x04, 0x00, 0x23];
const OID_SECP256K1: &[u8] = &[0x2b, 0x81, 0x04, 0x00, 0x0a];
const OID_ED25519: &[u8] = &[0x2b, 0x65, 0x70];
const OID_X25519: &[u8] = &[0x2b, 0x65, 0x6e];

/// What an RSA key may do: anything, or only PSS signatures (an `rsa-pss` key, RFC 4055),
/// optionally restricted to one hash and a minimum salt length.
#[derive(Clone, Copy, PartialEq, Eq)]
enum RsaScheme {
    Any,
    Pss(Option<PssRestriction>),
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct PssRestriction {
    hash: u32,
    mgf1_hash: u32,
    salt: u32,
}

enum Material {
    Rsa {
        public: Vec<u8>,
        private: Option<(Vec<u8>, Option<RsaKeyPair>)>,
        scheme: RsaScheme,
    },
    Ec {
        kind: u32,
        point: Vec<u8>,
        scalar: Option<Vec<u8>>,
    },
    /// Ed25519 (the private half is the RFC 8032 seed) or X25519.
    Okp {
        kind: u32,
        public: [u8; 32],
        private: Option<[u8; 32]>,
    },
}

/// A key and the signing state derived from it. A handle is shared between threads
/// (the JavaScript thread and pool jobs), so everything here is immutable once the
/// handle is shared and the caches fill at most once.
pub struct MalPkey {
    material: Material,
    /// ring validates a key pair with a scalar multiplication before its first
    /// signature, as costly as the signature itself; a key that signs repeatedly
    /// keeps the validated pair. ECDSA has one per signature encoding: DER, then
    /// IEEE P1363.
    ecdsa: [OnceBox<Scrubbed<EcdsaKeyPair>>; 2],
    ed25519: OnceBox<Scrubbed<Ed25519KeyPair>>,
}

impl MalPkey {
    fn new(material: Material) -> Self {
        MalPkey {
            material,
            ecdsa: [OnceBox::new(), OnceBox::new()],
            ed25519: OnceBox::new(),
        }
    }
}

/// A ring key pair whose bytes are zeroed when it is dropped, as `Material` zeroes its
/// own private parts. ring's ECDSA and Ed25519 pairs hold their scalars inline and own
/// no other allocation, so clearing the value's bytes clears every secret copy.
struct Scrubbed<T>(ManuallyDrop<T>);

impl<T> core::ops::Deref for Scrubbed<T> {
    type Target = T;
    fn deref(&self) -> &T {
        &self.0
    }
}

impl<T> Drop for Scrubbed<T> {
    fn drop(&mut self) {
        unsafe {
            ManuallyDrop::drop(&mut self.0);
            let bytes = core::slice::from_raw_parts_mut(
                (&mut self.0 as *mut ManuallyDrop<T>).cast::<MaybeUninit<u8>>(),
                core::mem::size_of::<T>(),
            );
            bytes.zeroize();
        }
    }
}

impl Material {
    fn clear_private(&mut self) {
        match self {
            Material::Rsa {
                private: Some((der, _)),
                ..
            } => der.zeroize(),
            Material::Ec {
                scalar: Some(d), ..
            } => d.zeroize(),
            Material::Okp {
                private: Some(k), ..
            } => k.zeroize(),
            _ => {}
        }
    }
}

impl Drop for MalPkey {
    fn drop(&mut self) {
        self.material.clear_private();
    }
}

fn read_tlv(input: &[u8]) -> Option<(u8, &[u8], &[u8])> {
    let (&tag, rest) = input.split_first()?;
    let (&first, mut rest) = rest.split_first()?;
    let length = if first < 0x80 {
        first as usize
    } else {
        let count = (first & 0x7f) as usize;
        if count == 0 || count > 4 || rest.len() < count {
            return None;
        }
        let mut length = 0usize;
        for &b in &rest[..count] {
            length = (length << 8) | b as usize;
        }
        if length < 0x80 || (count > 1 && rest[0] == 0) {
            return None;
        }
        rest = &rest[count..];
        length
    };
    if rest.len() < length {
        return None;
    }
    Some((tag, &rest[..length], &rest[length..]))
}

fn expect(input: &[u8], tag: u8) -> Option<(&[u8], &[u8])> {
    let (found, content, rest) = read_tlv(input)?;
    (found == tag).then_some((content, rest))
}

pub(crate) fn tlv(tag: u8, content: &[u8]) -> Vec<u8> {
    let mut out = vec![tag];
    let len = content.len();
    if len < 0x80 {
        out.push(len as u8);
    } else {
        let bytes = len.to_be_bytes();
        let skip = bytes.iter().take_while(|&&b| b == 0).count();
        out.push(0x80 | (bytes.len() - skip) as u8);
        out.extend_from_slice(&bytes[skip..]);
    }
    out.extend_from_slice(content);
    out
}

pub(crate) fn seq(parts: &[&[u8]]) -> Vec<u8> {
    tlv(0x30, &parts.concat())
}

fn unsigned_integer(value: &[u8]) -> Vec<u8> {
    let trimmed = strip_zeros(value);
    let mut content = Vec::with_capacity(trimmed.len() + 1);
    if trimmed.is_empty() || trimmed[0] & 0x80 != 0 {
        content.push(0);
    }
    content.extend_from_slice(trimmed);
    tlv(0x02, &content)
}

fn strip_zeros(value: &[u8]) -> &[u8] {
    let skip = value.iter().take_while(|&&b| b == 0).count();
    &value[skip..]
}

fn bit_string(content: &[u8]) -> Vec<u8> {
    let mut body = vec![0u8];
    body.extend_from_slice(content);
    tlv(0x03, &body)
}

fn rsa_algorithm(scheme: RsaScheme) -> Vec<u8> {
    let restriction = match scheme {
        RsaScheme::Any => return seq(&[&tlv(0x06, OID_RSA), &[0x05, 0x00]]),
        RsaScheme::Pss(None) => return seq(&[&tlv(0x06, OID_RSA_PSS)]),
        RsaScheme::Pss(Some(restriction)) => restriction,
    };
    // DER leaves out the RSASSA-PSS-params fields that equal their defaults.
    let mut params = Vec::new();
    if restriction.hash != HASH_SHA1 {
        params.extend(tlv(0xa0, &hash_algorithm(restriction.hash)));
    }
    if restriction.mgf1_hash != HASH_SHA1 {
        let mgf1 = seq(&[&tlv(0x06, OID_MGF1), &hash_algorithm(restriction.mgf1_hash)]);
        params.extend(tlv(0xa1, &mgf1));
    }
    if restriction.salt != 20 {
        params.extend(tlv(0xa2, &unsigned_integer(&restriction.salt.to_be_bytes())));
    }
    seq(&[&tlv(0x06, OID_RSA_PSS), &tlv(0x30, &params)])
}

fn hash_algorithm(hash: u32) -> Vec<u8> {
    let oid = match hash {
        HASH_SHA1 => OID_SHA1.to_vec(),
        _ => {
            let last = match hash {
                HASH_SHA256 => 1,
                HASH_SHA384 => 2,
                HASH_SHA512 => 3,
                _ => 4,
            };
            [OID_SHA2_ARC, &[last]].concat()
        }
    };
    seq(&[&tlv(0x06, &oid), &[0x05, 0x00]])
}

/// The hash an AlgorithmIdentifier names.
fn algorithm_hash(field: &[u8]) -> Result<u32, i32> {
    let (algorithm, _) = expect(field, 0x30).ok_or(MAL_PKEY_INVALID_KEY)?;
    let (oid, _) = read_algorithm(algorithm).ok_or(MAL_PKEY_INVALID_KEY)?;
    match oid {
        OID_SHA1 => Ok(HASH_SHA1),
        [arc @ .., last] if arc == OID_SHA2_ARC => match last {
            1 => Ok(HASH_SHA256),
            2 => Ok(HASH_SHA384),
            3 => Ok(HASH_SHA512),
            4 => Ok(HASH_SHA224),
            _ => Err(MAL_PKEY_UNSUPPORTED),
        },
        _ => Err(MAL_PKEY_UNSUPPORTED),
    }
}

/// An `rsa-pss` key's RSASSA-PSS-params (RFC 4055 section 3.1). Without parameters the key
/// is unrestricted; a present sequence restricts it, with SHA-1, MGF1 over SHA-1 and a
/// 20-byte salt for the fields it leaves out.
fn pss_scheme(params: &[u8]) -> Result<RsaScheme, i32> {
    if params.is_empty() {
        return Ok(RsaScheme::Pss(None));
    }
    let (mut body, rest) = expect(params, 0x30).ok_or(MAL_PKEY_INVALID_KEY)?;
    if !rest.is_empty() {
        return Err(MAL_PKEY_INVALID_KEY);
    }
    let mut restriction = PssRestriction {
        hash: HASH_SHA1,
        mgf1_hash: HASH_SHA1,
        salt: 20,
    };
    if let Some((field, next)) = expect(body, 0xa0) {
        restriction.hash = algorithm_hash(field)?;
        body = next;
    }
    if let Some((field, next)) = expect(body, 0xa1) {
        let (mgf, _) = expect(field, 0x30).ok_or(MAL_PKEY_INVALID_KEY)?;
        let (oid, hash) = read_algorithm(mgf).ok_or(MAL_PKEY_INVALID_KEY)?;
        if oid != OID_MGF1 {
            return Err(MAL_PKEY_UNSUPPORTED);
        }
        restriction.mgf1_hash = algorithm_hash(hash)?;
        body = next;
    }
    if let Some((field, next)) = expect(body, 0xa2) {
        let (salt, _) = expect(field, 0x02).ok_or(MAL_PKEY_INVALID_KEY)?;
        let non_negative = salt.first().is_some_and(|&b| b & 0x80 == 0);
        if !non_negative || strip_zeros(salt).len() > 4 {
            return Err(MAL_PKEY_INVALID_KEY);
        }
        restriction.salt = salt.iter().fold(0, |acc, &b| acc << 8 | u32::from(b));
        body = next;
    }
    if let Some((field, next)) = expect(body, 0xa3) {
        if expect(field, 0x02).map(|(trailer, _)| trailer) != Some(&[1][..]) {
            return Err(MAL_PKEY_INVALID_KEY);
        }
        body = next;
    }
    if !body.is_empty() {
        return Err(MAL_PKEY_INVALID_KEY);
    }
    Ok(RsaScheme::Pss(Some(restriction)))
}

fn with_rsa_scheme(material: Material, scheme: RsaScheme) -> Material {
    match material {
        Material::Rsa {
            public, private, ..
        } => Material::Rsa {
            public,
            private,
            scheme,
        },
        other => other,
    }
}

fn ec_curve_oid(kind: u32) -> &'static [u8] {
    match kind {
        KIND_EC_P256 => OID_P256,
        KIND_EC_P384 => OID_P384,
        KIND_EC_P521 => OID_P521,
        _ => OID_SECP256K1,
    }
}

fn okp_oid(kind: u32) -> &'static [u8] {
    if kind == KIND_X25519 {
        OID_X25519
    } else {
        OID_ED25519
    }
}

fn ec_algorithm(kind: u32) -> Vec<u8> {
    seq(&[&tlv(0x06, OID_EC), &tlv(0x06, ec_curve_oid(kind))])
}

fn ec_scalar_len(kind: u32) -> usize {
    match kind {
        KIND_EC_P384 => 48,
        KIND_EC_P521 => 66,
        _ => 32,
    }
}

fn curve_from_oid(oid: &[u8]) -> Option<u32> {
    match oid {
        OID_P256 => Some(KIND_EC_P256),
        OID_P384 => Some(KIND_EC_P384),
        OID_P521 => Some(KIND_EC_P521),
        OID_SECP256K1 => Some(KIND_EC_SECP256K1),
        _ => None,
    }
}

/// Runs `$body` with `$curve` naming the RustCrypto crate for an EC kind.
macro_rules! with_curve {
    ($kind:expr, $curve:ident => $body:expr) => {
        match $kind {
            KIND_EC_P256 => {
                use p256 as $curve;
                $body
            }
            KIND_EC_P384 => {
                use p384 as $curve;
                $body
            }
            KIND_EC_P521 => {
                use p521 as $curve;
                $body
            }
            KIND_EC_SECP256K1 => {
                use k256 as $curve;
                $body
            }
            _ => Err(MAL_PKEY_UNSUPPORTED),
        }
    };
}

/// The uncompressed SEC1 encoding of a public point given in any X9.62 form;
/// rejects points off the curve and the identity.
fn ec_public_point(kind: u32, encoded: &[u8]) -> Result<Vec<u8>, i32> {
    with_curve!(kind, curve => {
        // X9.62's hybrid form (0x06/0x07, x, y) is the uncompressed point with y's parity in the tag,
        // which OpenSSL accepts and RustCrypto does not.
        let hybrid = matches!(encoded.first(), Some(0x06 | 0x07));
        let key = if hybrid {
            let mut uncompressed = encoded.to_vec();
            uncompressed[0] = 0x04;
            curve::PublicKey::from_sec1_bytes(&uncompressed)
        } else {
            curve::PublicKey::from_sec1_bytes(encoded)
        }
        .map_err(|_| MAL_PKEY_INVALID_KEY)?;
        let point = key.to_sec1_point(false).as_bytes().to_vec();
        if hybrid && encoded[0] & 1 != point[point.len() - 1] & 1 {
            return Err(MAL_PKEY_INVALID_KEY);
        }
        Ok(point)
    })
}

/// The uncompressed public point of a full-width scalar in [1, n).
fn ec_point_for_scalar(kind: u32, d: &[u8]) -> Result<Vec<u8>, i32> {
    with_curve!(kind, curve => {
        let secret = curve::SecretKey::from_slice(d).map_err(|_| MAL_PKEY_INVALID_KEY)?;
        Ok(secret.public_key().to_sec1_point(false).as_bytes().to_vec())
    })
}

/// ring's signing algorithm for a curve it implements. ring multiplies the base point
/// with precomputed tables, which the RustCrypto curve crates leave out of `no_std`
/// builds; P-256's are the ones ring's signer links anyway.
fn ring_ec_curve(kind: u32) -> Option<&'static signature::EcdsaSigningAlgorithm> {
    match kind {
        KIND_EC_P256 => Some(&signature::ECDSA_P256_SHA256_FIXED_SIGNING),
        KIND_EC_P384 => Some(&signature::ECDSA_P384_SHA384_FIXED_SIGNING),
        _ => None,
    }
}

fn ec_generate(kind: u32) -> Result<Material, i32> {
    if let Some(alg) = ring_ec_curve(kind) {
        // ring returns a fresh key only inside a PKCS#8 document, whose bytes live inline.
        let document = EcdsaKeyPair::generate_pkcs8(alg, &SystemRandom::new())
            .map(|document| Scrubbed(ManuallyDrop::new(document)))
            .map_err(|_| MAL_PKEY_INVALID_KEY)?;
        let (_, private) = pkcs8_parts(document.as_ref())?;
        let (_, scalar, point) = sec1_parts(private, Some(kind))?;
        return Ok(Material::Ec {
            kind,
            point: point.ok_or(MAL_PKEY_INVALID_KEY)?.to_vec(),
            scalar: Some(scalar.to_vec()),
        });
    }
    let mut d = with_curve!(kind, curve => {
        let secret = curve::SecretKey::try_generate_from_rng(&mut SystemRng(SystemRandom::new()))
            .map_err(|_| MAL_PKEY_INVALID_KEY)?;
        Ok(secret.to_bytes().to_vec())
    })?;
    let material = ec_from_parts(kind, &d, None);
    d.zeroize();
    material
}

/// The ECDH shared secret: the x-coordinate of d*Q, as wide as the field.
fn ec_shared_secret(kind: u32, d: &[u8], point: &[u8]) -> Result<Vec<u8>, i32> {
    with_curve!(kind, curve => {
        let secret = curve::SecretKey::from_slice(d).map_err(|_| MAL_PKEY_INVALID_KEY)?;
        let public = curve::PublicKey::from_sec1_bytes(point).map_err(|_| MAL_PKEY_INVALID_KEY)?;
        Ok(secret.diffie_hellman(&public).raw_secret_bytes().to_vec())
    })
}

fn ecdsa_sign_prehash(kind: u32, d: &[u8], digest: &[u8], p1363: bool) -> Result<Vec<u8>, i32> {
    with_curve!(kind, curve => {
        let key = curve::ecdsa::SigningKey::from_slice(d).map_err(|_| MAL_PKEY_INVALID_KEY)?;
        let sig: curve::ecdsa::Signature =
            key.sign_prehash(digest).map_err(|_| MAL_PKEY_INVALID_KEY)?;
        Ok(if p1363 {
            sig.to_bytes().to_vec()
        } else {
            sig.to_der().as_bytes().to_vec()
        })
    })
}

fn ecdsa_verify_prehash(
    kind: u32,
    point: &[u8],
    digest: &[u8],
    sig: &[u8],
    p1363: bool,
) -> Result<bool, i32> {
    with_curve!(kind, curve => {
        let key = curve::ecdsa::VerifyingKey::from_sec1_bytes(point)
            .map_err(|_| MAL_PKEY_INVALID_KEY)?;
        let parsed = if p1363 {
            curve::ecdsa::Signature::from_slice(sig)
        } else {
            curve::ecdsa::Signature::from_der(sig)
        };
        // (r, s) and (r, n - s) verify alike; secp256k1's verifier only takes the low form.
        Ok(parsed.is_ok_and(|sig| key.verify_prehash(digest, &sig.normalize_s()).is_ok()))
    })
}

fn message_digest(hash: u32, message: &[u8]) -> Option<Vec<u8>> {
    with_digest!(hash, D => Some(D::digest(message).to_vec()), None)
}

/// ring's ECDSA signing algorithm for a curve/digest pair, when it has one.
fn ring_ecdsa_signing(
    kind: u32,
    hash: u32,
    p1363: bool,
) -> Option<&'static signature::EcdsaSigningAlgorithm> {
    match (kind, hash, p1363) {
        (KIND_EC_P256, HASH_SHA256, false) => Some(&signature::ECDSA_P256_SHA256_ASN1_SIGNING),
        (KIND_EC_P256, HASH_SHA256, true) => Some(&signature::ECDSA_P256_SHA256_FIXED_SIGNING),
        (KIND_EC_P384, HASH_SHA384, false) => Some(&signature::ECDSA_P384_SHA384_ASN1_SIGNING),
        (KIND_EC_P384, HASH_SHA384, true) => Some(&signature::ECDSA_P384_SHA384_FIXED_SIGNING),
        _ => None,
    }
}

fn x25519_public(private: &[u8; 32]) -> [u8; 32] {
    x25519_dalek::x25519(*private, x25519_dalek::X25519_BASEPOINT_BYTES)
}

fn x25519_from_private(private: &[u8]) -> Result<Material, i32> {
    let private: [u8; 32] = private.try_into().map_err(|_| MAL_PKEY_INVALID_KEY)?;
    Ok(Material::Okp {
        kind: KIND_X25519,
        public: x25519_public(&private),
        private: Some(private),
    })
}

fn okp_from_private(kind: u32, private: &[u8]) -> Result<Material, i32> {
    if kind == KIND_X25519 {
        x25519_from_private(private)
    } else {
        ed25519_from_seed(private)
    }
}

/// Algorithm OID plus its (possibly absent) parameters element.
fn read_algorithm(input: &[u8]) -> Option<(&[u8], &[u8])> {
    let (oid, params) = expect(input, 0x06)?;
    Some((oid, params))
}

fn rsa_from_pkcs1_private(der: &[u8]) -> Result<Material, i32> {
    let pair = RsaKeyPair::from_der(der).ok();
    let public = if let Some(pair) = &pair {
        pair.public().as_ref().to_vec()
    } else {
        let (body, _) = expect(der, 0x30).ok_or(MAL_PKEY_INVALID_KEY)?;
        let (_, body) = expect(body, 0x02).ok_or(MAL_PKEY_INVALID_KEY)?;
        let (modulus, _) = expect(body, 0x02).ok_or(MAL_PKEY_INVALID_KEY)?;
        if strip_zeros(modulus).len() > 1024 {
            return Err(MAL_PKEY_INVALID_KEY);
        }
        let key = rsa::PrivateKey::from_pkcs1_der(der).map_err(|_| MAL_PKEY_INVALID_KEY)?;
        key.validate().map_err(|_| MAL_PKEY_INVALID_KEY)?;
        // The decoder recomputes CRT fields; validate the serialized fields too.
        let canonical = key.to_pkcs1_der().map_err(|_| MAL_PKEY_INVALID_KEY)?;
        if canonical.as_bytes() != der {
            return Err(MAL_PKEY_INVALID_KEY);
        }
        key.to_public_key()
            .to_pkcs1_der()
            .map_err(|_| MAL_PKEY_INVALID_KEY)?
            .as_bytes()
            .to_vec()
    };
    Ok(Material::Rsa {
        public,
        private: Some((der.to_vec(), pair)),
        scheme: RsaScheme::Any,
    })
}

fn rsa_from_pkcs1_public(der: &[u8]) -> Result<Material, i32> {
    let (body, rest) = expect(der, 0x30).ok_or(MAL_PKEY_INVALID_KEY)?;
    let (n, body) = expect(body, 0x02).ok_or(MAL_PKEY_INVALID_KEY)?;
    let (_e, body) = expect(body, 0x02).ok_or(MAL_PKEY_INVALID_KEY)?;
    if !rest.is_empty() || !body.is_empty() || strip_zeros(n).is_empty() {
        return Err(MAL_PKEY_INVALID_KEY);
    }
    Ok(Material::Rsa {
        public: der.to_vec(),
        private: None,
        scheme: RsaScheme::Any,
    })
}

/// A private EC key from a big-endian scalar of at most the field width; a
/// given public point must match the one the scalar derives.
fn ec_from_parts(kind: u32, scalar: &[u8], point: Option<&[u8]>) -> Result<Material, i32> {
    let size = ec_scalar_len(kind);
    if scalar.len() > size {
        return Err(MAL_PKEY_INVALID_KEY);
    }
    let mut d = vec![0u8; size - scalar.len()];
    d.extend_from_slice(scalar);
    let derived = match (point, ring_ec_curve(kind)) {
        // ring derives the point from the scalar and rejects a mismatch.
        (Some(point), Some(alg)) => ec_public_point(kind, point).and_then(|point| {
            let rng = SystemRandom::new();
            match EcdsaKeyPair::from_private_key_and_public_key(alg, &d, &point, &rng) {
                Ok(pair) => {
                    drop(Scrubbed(ManuallyDrop::new(pair)));
                    Ok(point)
                }
                Err(_) => Err(MAL_PKEY_INVALID_KEY),
            }
        }),
        _ => ec_point_for_scalar(kind, &d).and_then(|derived| match point {
            Some(point) if ec_public_point(kind, point)? != derived => Err(MAL_PKEY_INVALID_KEY),
            _ => Ok(derived),
        }),
    };
    match derived {
        Ok(point) => Ok(Material::Ec {
            kind,
            point,
            scalar: Some(d),
        }),
        Err(status) => {
            d.zeroize();
            Err(status)
        }
    }
}

/// SEC1 ECPrivateKey; `curve` comes from the PKCS#8 algorithm when wrapped.
fn ec_from_sec1(der: &[u8], curve: Option<u32>) -> Result<Material, i32> {
    let (kind, scalar, point) = sec1_parts(der, curve)?;
    ec_from_parts(kind, scalar, point)
}

/// The curve, scalar and optional public point of a SEC1 ECPrivateKey, unchecked.
fn sec1_parts(der: &[u8], curve: Option<u32>) -> Result<(u32, &[u8], Option<&[u8]>), i32> {
    let (body, _) = expect(der, 0x30).ok_or(MAL_PKEY_INVALID_KEY)?;
    let (version, body) = expect(body, 0x02).ok_or(MAL_PKEY_INVALID_KEY)?;
    if version != [1] {
        return Err(MAL_PKEY_INVALID_KEY);
    }
    let (scalar, mut body) = expect(body, 0x04).ok_or(MAL_PKEY_INVALID_KEY)?;
    let mut kind = curve;
    let mut point = None;
    while let Some((tag, content, rest)) = read_tlv(body) {
        match tag {
            0xa0 => {
                let (oid, _) = expect(content, 0x06).ok_or(MAL_PKEY_INVALID_KEY)?;
                let named = curve_from_oid(oid).ok_or(MAL_PKEY_UNSUPPORTED)?;
                if kind.is_some_and(|k| k != named) {
                    return Err(MAL_PKEY_INVALID_KEY);
                }
                kind = Some(named);
            }
            0xa1 => {
                let (bits, _) = expect(content, 0x03).ok_or(MAL_PKEY_INVALID_KEY)?;
                let (&unused, bits) = bits.split_first().ok_or(MAL_PKEY_INVALID_KEY)?;
                if unused != 0 {
                    return Err(MAL_PKEY_INVALID_KEY);
                }
                point = Some(bits);
            }
            _ => return Err(MAL_PKEY_INVALID_KEY),
        }
        body = rest;
    }
    Ok((kind.ok_or(MAL_PKEY_INVALID_KEY)?, scalar, point))
}

fn ed25519_from_seed(seed: &[u8]) -> Result<Material, i32> {
    let pair = Ed25519KeyPair::from_seed_unchecked(seed).map_err(|_| MAL_PKEY_INVALID_KEY)?;
    let mut public = [0u8; 32];
    public.copy_from_slice(pair.public_key().as_ref());
    let mut owned = [0u8; 32];
    owned.copy_from_slice(seed);
    Ok(Material::Okp {
        kind: KIND_ED25519,
        public,
        private: Some(owned),
    })
}

/// The algorithm identifier and private key octets of a PrivateKeyInfo.
fn pkcs8_parts(der: &[u8]) -> Result<(&[u8], &[u8]), i32> {
    let (body, _) = expect(der, 0x30).ok_or(MAL_PKEY_INVALID_KEY)?;
    let (version, body) = expect(body, 0x02).ok_or(MAL_PKEY_INVALID_KEY)?;
    if version != [0] && version != [1] {
        return Err(MAL_PKEY_INVALID_KEY);
    }
    let (algorithm, body) = expect(body, 0x30).ok_or(MAL_PKEY_INVALID_KEY)?;
    let (private, _) = expect(body, 0x04).ok_or(MAL_PKEY_INVALID_KEY)?;
    Ok((algorithm, private))
}

fn parse_pkcs8(der: &[u8]) -> Result<Material, i32> {
    let (algorithm, private) = pkcs8_parts(der)?;
    let (oid, params) = read_algorithm(algorithm).ok_or(MAL_PKEY_INVALID_KEY)?;
    match oid {
        OID_RSA => rsa_from_pkcs1_private(private),
        OID_RSA_PSS => {
            let scheme = pss_scheme(params)?;
            rsa_from_pkcs1_private(private).map(|material| with_rsa_scheme(material, scheme))
        }
        OID_EC => {
            let (curve, _) = expect(params, 0x06).ok_or(MAL_PKEY_INVALID_KEY)?;
            ec_from_sec1(
                private,
                Some(curve_from_oid(curve).ok_or(MAL_PKEY_UNSUPPORTED)?),
            )
        }
        OID_ED25519 | OID_X25519 => {
            let (key, _) = expect(private, 0x04).ok_or(MAL_PKEY_INVALID_KEY)?;
            if key.len() != 32 {
                return Err(MAL_PKEY_INVALID_KEY);
            }
            okp_from_private(okp_kind(oid), key)
        }
        _ => Err(MAL_PKEY_UNSUPPORTED),
    }
}

fn okp_kind(oid: &[u8]) -> u32 {
    if oid == OID_X25519 {
        KIND_X25519
    } else {
        KIND_ED25519
    }
}

fn parse_spki(der: &[u8]) -> Result<Material, i32> {
    let (body, _) = expect(der, 0x30).ok_or(MAL_PKEY_INVALID_KEY)?;
    let (algorithm, body) = expect(body, 0x30).ok_or(MAL_PKEY_INVALID_KEY)?;
    let (bits, _) = expect(body, 0x03).ok_or(MAL_PKEY_INVALID_KEY)?;
    let (&unused, key) = bits.split_first().ok_or(MAL_PKEY_INVALID_KEY)?;
    if unused != 0 {
        return Err(MAL_PKEY_INVALID_KEY);
    }
    let (oid, params) = read_algorithm(algorithm).ok_or(MAL_PKEY_INVALID_KEY)?;
    match oid {
        OID_RSA => rsa_from_pkcs1_public(key),
        OID_RSA_PSS => {
            let scheme = pss_scheme(params)?;
            rsa_from_pkcs1_public(key).map(|material| with_rsa_scheme(material, scheme))
        }
        OID_EC => {
            let (curve, _) = expect(params, 0x06).ok_or(MAL_PKEY_INVALID_KEY)?;
            let kind = curve_from_oid(curve).ok_or(MAL_PKEY_UNSUPPORTED)?;
            Ok(Material::Ec {
                kind,
                point: ec_public_point(kind, key)?,
                scalar: None,
            })
        }
        OID_ED25519 | OID_X25519 => {
            let public: [u8; 32] = key.try_into().map_err(|_| MAL_PKEY_INVALID_KEY)?;
            Ok(Material::Okp {
                kind: okp_kind(oid),
                public,
                private: None,
            })
        }
        _ => Err(MAL_PKEY_UNSUPPORTED),
    }
}

fn parse_der(der: &[u8], key_type: u32, private: bool) -> Result<Material, i32> {
    match (key_type, private) {
        (TYPE_PKCS8, true) => parse_pkcs8(der),
        (TYPE_PKCS1, true) => rsa_from_pkcs1_private(der),
        (TYPE_SEC1, true) => ec_from_sec1(der, None),
        (TYPE_SPKI, false) => parse_spki(der),
        (TYPE_PKCS1, false) => rsa_from_pkcs1_public(der),
        // A public key may also be derived from private DER.
        (TYPE_PKCS8, false) => parse_pkcs8(der),
        (TYPE_SEC1, false) => ec_from_sec1(der, None),
        _ => Err(MAL_PKEY_INVALID_ARGUMENT),
    }
}

const B64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

pub(crate) fn base64_decode(text: &[u8]) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(text.len() * 3 / 4);
    let mut acc = 0u32;
    let mut bits = 0;
    let mut padding = 0;
    for &c in text {
        let v = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            b'=' => {
                padding += 1;
                continue;
            }
            b' ' | b'\t' | b'\r' | b'\n' => continue,
            _ => return None,
        };
        if padding > 0 {
            return None;
        }
        acc = (acc << 6) | v as u32;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
        }
    }
    Some(out)
}

pub(crate) fn base64_encode_lines(data: &[u8]) -> Vec<u8> {
    let mut encoded = Vec::with_capacity(data.len() * 4 / 3 + 4);
    for chunk in data.chunks(3) {
        let b = [
            chunk[0],
            *chunk.get(1).unwrap_or(&0),
            *chunk.get(2).unwrap_or(&0),
        ];
        let n = (b[0] as u32) << 16 | (b[1] as u32) << 8 | b[2] as u32;
        encoded.push(B64[(n >> 18) as usize & 63]);
        encoded.push(B64[(n >> 12) as usize & 63]);
        encoded.push(if chunk.len() > 1 {
            B64[(n >> 6) as usize & 63]
        } else {
            b'='
        });
        encoded.push(if chunk.len() > 2 {
            B64[n as usize & 63]
        } else {
            b'='
        });
    }
    let mut out = Vec::with_capacity(encoded.len() + encoded.len() / 64 + 1);
    for line in encoded.chunks(64) {
        out.extend_from_slice(line);
        out.push(b'\n');
    }
    out
}

struct PemBlock<'a> {
    label: &'a [u8],
    headers: bool,
    body: &'a [u8],
}

fn find(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack.windows(needle.len()).position(|w| w == needle)
}

fn next_pem(text: &[u8]) -> Option<(PemBlock<'_>, &[u8])> {
    let start = find(text, b"-----BEGIN ")?;
    let after = &text[start + 11..];
    let label_end = find(after, b"-----")?;
    let label = &after[..label_end];
    let body_start = &after[label_end + 5..];
    let mut end_marker = b"-----END ".to_vec();
    end_marker.extend_from_slice(label);
    end_marker.extend_from_slice(b"-----");
    let end = find(body_start, &end_marker)?;
    let body = &body_start[..end];
    Some((
        PemBlock {
            label,
            headers: find(body, b":").is_some(),
            body,
        },
        &body_start[end + end_marker.len()..],
    ))
}

fn decrypt_pkcs8(input: &[u8], password: Option<&[u8]>) -> Result<Material, i32> {
    let encrypted =
        pkcs8::EncryptedPrivateKeyInfoRef::try_from(input).map_err(|_| MAL_PKEY_INVALID_KEY)?;
    let password = password.ok_or(MAL_PKEY_PASSPHRASE_REQUIRED)?;
    let secret = encrypted.decrypt(password).map_err(|error| match error {
        pkcs8::Error::EncryptedPrivateKey(
            pkcs8::pkcs5::Error::NoPbes1CryptSupport
            | pkcs8::pkcs5::Error::UnsupportedAlgorithm { .. },
        ) => MAL_PKEY_UNSUPPORTED,
        _ => MAL_PKEY_BAD_DECRYPT,
    })?;
    parse_der(secret.as_bytes(), TYPE_PKCS8, true)
}

fn parse_pem(text: &[u8], private: bool, password: Option<&[u8]>) -> Result<Material, i32> {
    let mut rest = text;
    while let Some((block, after)) = next_pem(rest) {
        rest = after;
        let key_type = match block.label {
            b"PRIVATE KEY" => TYPE_PKCS8,
            b"RSA PRIVATE KEY" => TYPE_PKCS1,
            b"EC PRIVATE KEY" => TYPE_SEC1,
            b"ENCRYPTED PRIVATE KEY" => {
                let mut der = base64_decode(block.body).ok_or(MAL_PKEY_INVALID_KEY)?;
                let result = decrypt_pkcs8(&der, password);
                der.zeroize();
                return result;
            }
            b"PUBLIC KEY" if !private => TYPE_SPKI,
            b"RSA PUBLIC KEY" if !private => TYPE_PKCS1,
            // Like OpenSSL's PEM_read_bio_X509, which Node tries after the public-key labels.
            b"CERTIFICATE" | b"X509 CERTIFICATE" | b"TRUSTED CERTIFICATE" if !private => {
                let der = base64_decode(block.body).ok_or(MAL_PKEY_INVALID_KEY)?;
                let certificate = crate::x509::parse(&der).ok_or(MAL_PKEY_INVALID_KEY)?;
                return parse_spki(certificate.spki_tlv);
            }
            _ => continue,
        };
        let private_block = !matches!(block.label, b"PUBLIC KEY" | b"RSA PUBLIC KEY");
        if block.headers && private_block {
            let (headers, payload) = crypto_key_encryption::split_headers(block.body);
            let mut ciphertext = base64_decode(payload).ok_or(MAL_PKEY_INVALID_KEY)?;
            let plain = crypto_key_encryption::legacy_decrypt(headers, &ciphertext, password);
            ciphertext.zeroize();
            return parse_der(&plain?, key_type, true);
        }
        if block.headers {
            return Err(MAL_PKEY_INVALID_KEY);
        }
        let mut der = base64_decode(block.body).ok_or(MAL_PKEY_INVALID_KEY)?;
        let result = parse_der(&der, key_type, private_block);
        der.zeroize();
        return result;
    }
    Err(MAL_PKEY_INVALID_KEY)
}

fn into_handle(material: Result<Material, i32>, out: *mut *mut MalPkey) -> i32 {
    match material {
        Ok(material) => {
            unsafe { *out = Arc::into_raw(Arc::new(MalPkey::new(material))).cast_mut() };
            MAL_PKEY_OK
        }
        Err(status) => status,
    }
}

unsafe fn slice<'a>(data: *const u8, len: usize) -> &'a [u8] {
    if data.is_null() || len == 0 {
        &[]
    } else {
        unsafe { core::slice::from_raw_parts(data, len) }
    }
}

/// Imports a key; `private` selects createPrivateKey semantics. A public import
/// also accepts private input and keeps only its public half.
#[no_mangle]
pub unsafe extern "C" fn mal_pkey_import(
    data: *const u8,
    len: usize,
    format: u32,
    key_type: u32,
    private: bool,
    password: *const u8,
    password_len: usize,
    out: *mut *mut MalPkey,
) -> i32 {
    if out.is_null() || (password.is_null() && password_len != 0) {
        return MAL_PKEY_INVALID_ARGUMENT;
    }
    let input = unsafe { slice(data, len) };
    let password = if password.is_null() {
        None
    } else {
        Some(unsafe { slice(password, password_len) })
    };
    let material = match format {
        FORMAT_PEM => parse_pem(input, private, password),
        FORMAT_DER
            if key_type == TYPE_PKCS8
                && pkcs8::EncryptedPrivateKeyInfoRef::try_from(input).is_ok() =>
        {
            decrypt_pkcs8(input, password)
        }
        FORMAT_DER => parse_der(input, key_type, private),
        _ => Err(MAL_PKEY_INVALID_ARGUMENT),
    };
    let material = if private {
        material
    } else {
        material.map(public_half)
    };
    into_handle(material, out)
}

fn public_half(mut material: Material) -> Material {
    material.clear_private();
    match material {
        Material::Rsa { public, scheme, .. } => Material::Rsa {
            public,
            private: None,
            scheme,
        },
        Material::Ec { kind, point, .. } => Material::Ec {
            kind,
            point,
            scalar: None,
        },
        Material::Okp { kind, public, .. } => Material::Okp {
            kind,
            public,
            private: None,
        },
    }
}

/// JWK import from raw big-endian components (absent ones have length 0):
/// RSA n,e,d,p,q,dp,dq,qi; EC x,y,d; Ed25519 and X25519 x,d (in slots 0 and 2).
#[no_mangle]
pub unsafe extern "C" fn mal_pkey_import_jwk(
    kind: u32,
    parts: *const *const u8,
    lens: *const usize,
    count: usize,
    private: bool,
    out: *mut *mut MalPkey,
) -> i32 {
    if out.is_null() || parts.is_null() || lens.is_null() || count < 8 {
        return MAL_PKEY_INVALID_ARGUMENT;
    }
    let part = |i: usize| unsafe { slice(*parts.add(i), *lens.add(i)) };
    let material = match kind {
        KIND_RSA => {
            let (n, e) = (part(0), part(1));
            if strip_zeros(n).is_empty() || strip_zeros(e).is_empty() {
                Err(MAL_PKEY_INVALID_KEY)
            } else if private {
                let fields: Vec<Vec<u8>> = (0..8).map(|i| unsigned_integer(part(i))).collect();
                if (2..8).any(|i| part(i).is_empty()) {
                    Err(MAL_PKEY_INVALID_KEY)
                } else {
                    let mut refs: Vec<&[u8]> = vec![&[0x02, 0x01, 0x00]];
                    refs.extend(fields.iter().map(|f| f.as_slice()));
                    rsa_from_pkcs1_private(&seq(&refs))
                }
            } else {
                rsa_from_pkcs1_public(&seq(&[&unsigned_integer(n), &unsigned_integer(e)]))
            }
        }
        KIND_EC_P256 | KIND_EC_P384 | KIND_EC_P521 | KIND_EC_SECP256K1 => {
            let size = ec_scalar_len(kind);
            let (x, y, d) = (part(0), part(1), part(2));
            if x.len() != size || y.len() != size {
                Err(MAL_PKEY_INVALID_KEY)
            } else {
                let point = [&[4u8][..], x, y].concat();
                if private {
                    if d.len() != size {
                        Err(MAL_PKEY_INVALID_KEY)
                    } else {
                        ec_from_parts(kind, d, Some(&point))
                    }
                } else {
                    ec_public_point(kind, &point).map(|point| Material::Ec {
                        kind,
                        point,
                        scalar: None,
                    })
                }
            }
        }
        KIND_ED25519 | KIND_X25519 => {
            let (x, d) = (part(0), part(2));
            match <[u8; 32]>::try_from(x) {
                Err(_) => Err(MAL_PKEY_INVALID_KEY),
                Ok(public) if !private => Ok(Material::Okp {
                    kind,
                    public,
                    private: None,
                }),
                Ok(public) => okp_from_private(kind, d).and_then(|material| match &material {
                    Material::Okp { public: derived, .. } if *derived == public => Ok(material),
                    _ => Err(MAL_PKEY_INVALID_KEY),
                }),
            }
        }
        _ => Err(MAL_PKEY_UNSUPPORTED),
    };
    into_handle(material, out)
}

/// ring's system randomness behind rand_core's traits, for RustCrypto key generation.
pub(crate) struct SystemRng(pub(crate) SystemRandom);

#[derive(Debug)]
pub(crate) struct SystemEntropyUnavailable;

impl core::fmt::Display for SystemEntropyUnavailable {
    fn fmt(&self, formatter: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        formatter.write_str("System entropy unavailable")
    }
}

impl core::error::Error for SystemEntropyUnavailable {}

impl TryRng for SystemRng {
    type Error = SystemEntropyUnavailable;

    fn try_next_u32(&mut self) -> Result<u32, Self::Error> {
        let mut bytes = [0; 4];
        self.try_fill_bytes(&mut bytes)?;
        Ok(u32::from_ne_bytes(bytes))
    }

    fn try_next_u64(&mut self) -> Result<u64, Self::Error> {
        let mut bytes = [0; 8];
        self.try_fill_bytes(&mut bytes)?;
        Ok(u64::from_ne_bytes(bytes))
    }

    fn try_fill_bytes(&mut self, bytes: &mut [u8]) -> Result<(), Self::Error> {
        self.0
            .fill(bytes)
            .map_err(|_| SystemEntropyUnavailable)
    }
}

impl TryCryptoRng for SystemRng {}

#[no_mangle]
pub unsafe extern "C" fn mal_pkey_generate(
    kind: u32,
    modulus_bits: u32,
    public_exponent: u32,
    out: *mut *mut MalPkey,
) -> i32 {
    if out.is_null() {
        return MAL_PKEY_INVALID_ARGUMENT;
    }
    if kind == KIND_RSA || kind == KIND_RSA_PSS {
        if public_exponent < 3 || public_exponent % 2 == 0 {
            return MAL_PKEY_INVALID_ARGUMENT;
        }
        if modulus_bits < 512 {
            return MAL_PKEY_KEY_SIZE_TOO_SMALL;
        }
        if modulus_bits > 8192 {
            return MAL_PKEY_UNSUPPORTED;
        }
        let mut rng = SystemRng(SystemRandom::new());
        let bits = modulus_bits as usize;
        // OpenSSL generates keys from 512 bits; the rsa crate's checked constructor starts at 1024.
        let key = if bits < rsa::PublicKey::MIN_SIZE {
            rsa::PrivateKey::new_with_exp_unchecked(&mut rng, bits, public_exponent.into())
        } else {
            rsa::PrivateKey::new_with_exp(&mut rng, bits, public_exponent.into())
        };
        let material = key.map_err(|_| MAL_PKEY_INVALID_KEY).and_then(|key| {
            let der = key.to_pkcs1_der().map_err(|_| MAL_PKEY_INVALID_KEY)?;
            let scheme = if kind == KIND_RSA_PSS {
                RsaScheme::Pss(None)
            } else {
                RsaScheme::Any
            };
            rsa_from_pkcs1_private(der.as_bytes()).map(|material| with_rsa_scheme(material, scheme))
        });
        return into_handle(material, out);
    }
    let rng = SystemRandom::new();
    let material = match kind {
        KIND_EC_P256 | KIND_EC_P384 | KIND_EC_P521 | KIND_EC_SECP256K1 => ec_generate(kind),
        KIND_ED25519 => Ed25519KeyPair::generate_pkcs8(&rng)
            .map_err(|_| MAL_PKEY_UNSUPPORTED)
            .and_then(|document| parse_pkcs8(document.as_ref())),
        KIND_X25519 => {
            let mut private = [0u8; 32];
            let material = rng
                .fill(&mut private)
                .map_err(|_| MAL_PKEY_UNSUPPORTED)
                .and_then(|_| {
                    // RFC 7748 clamping, as OpenSSL applies to the private key it generates.
                    private[0] &= 248;
                    private[31] &= 127;
                    private[31] |= 64;
                    x25519_from_private(&private)
                });
            private.zeroize();
            material
        }
        _ => Err(MAL_PKEY_UNSUPPORTED),
    };
    into_handle(material, out)
}

#[no_mangle]
pub unsafe extern "C" fn mal_pkey_free(key: *mut MalPkey) {
    if !key.is_null() {
        drop(unsafe { Arc::from_raw(key.cast_const()) });
    }
}

/// Shares `key` with one more owner and returns it; each owner frees it once.
#[no_mangle]
pub unsafe extern "C" fn mal_pkey_retain(key: *const MalPkey) -> *mut MalPkey {
    if !key.is_null() {
        unsafe { Arc::increment_strong_count(key) };
    }
    key.cast_mut()
}

#[no_mangle]
pub unsafe extern "C" fn mal_pkey_public(key: *const MalPkey, out: *mut *mut MalPkey) -> i32 {
    let Some(key) = (unsafe { key.as_ref() }) else {
        return MAL_PKEY_INVALID_ARGUMENT;
    };
    if out.is_null() {
        return MAL_PKEY_INVALID_ARGUMENT;
    }
    let material = match &key.material {
        Material::Rsa { public, scheme, .. } => Material::Rsa {
            public: public.clone(),
            private: None,
            scheme: *scheme,
        },
        Material::Ec { kind, point, .. } => Material::Ec {
            kind: *kind,
            point: point.clone(),
            scalar: None,
        },
        Material::Okp { kind, public, .. } => Material::Okp {
            kind: *kind,
            public: *public,
            private: None,
        },
    };
    into_handle(Ok(material), out)
}

#[no_mangle]
pub unsafe extern "C" fn mal_pkey_kind(key: *const MalPkey) -> u32 {
    match unsafe { key.as_ref() }.map(|k| &k.material) {
        Some(Material::Rsa {
            scheme: RsaScheme::Any,
            ..
        }) => KIND_RSA,
        Some(Material::Rsa { .. }) => KIND_RSA_PSS,
        Some(Material::Ec { kind, .. }) => *kind,
        Some(Material::Okp { kind, .. }) => *kind,
        None => 0,
    }
}

#[no_mangle]
pub unsafe extern "C" fn mal_pkey_is_private(key: *const MalPkey) -> bool {
    match unsafe { key.as_ref() }.map(|k| &k.material) {
        Some(Material::Rsa { private, .. }) => private.is_some(),
        Some(Material::Ec { scalar, .. }) => scalar.is_some(),
        Some(Material::Okp { private, .. }) => private.is_some(),
        None => false,
    }
}

fn rsa_public_parts(public: &[u8]) -> Option<(&[u8], &[u8])> {
    let (body, _) = expect(public, 0x30)?;
    let (n, body) = expect(body, 0x02)?;
    let (e, _) = expect(body, 0x02)?;
    Some((strip_zeros(n), strip_zeros(e)))
}

/// RSA private CRT components as stored (version, n, e, d, p, q, dp, dq, qi).
fn rsa_private_parts(der: &[u8]) -> Option<Vec<&[u8]>> {
    let (mut body, _) = expect(der, 0x30)?;
    let mut parts = Vec::with_capacity(9);
    for _ in 0..9 {
        let (value, rest) = expect(body, 0x02)?;
        parts.push(strip_zeros(value));
        body = rest;
    }
    Some(parts)
}

fn write_out(bytes: &[u8], out: *mut u8, cap: usize, written: *mut usize) -> i32 {
    if !written.is_null() {
        unsafe { *written = bytes.len() };
    }
    if out.is_null() || cap < bytes.len() {
        return MAL_PKEY_BUFFER_TOO_SMALL;
    }
    unsafe { core::ptr::copy_nonoverlapping(bytes.as_ptr(), out, bytes.len()) };
    MAL_PKEY_OK
}

/// RSA modulus length in bits, or 0 for other kinds.
#[no_mangle]
pub unsafe extern "C" fn mal_pkey_modulus_bits(key: *const MalPkey) -> u32 {
    let Some(Material::Rsa { public, .. }) = unsafe { key.as_ref() }.map(|k| &k.material) else {
        return 0;
    };
    let Some((n, _)) = rsa_public_parts(public) else {
        return 0;
    };
    if n.is_empty() {
        return 0;
    }
    (n.len() as u32 - 1) * 8 + (8 - n[0].leading_zeros())
}

/// JWK components as raw big-endian bytes. Field ids: 0 n, 1 e, 2 d, 3 p, 4 q,
/// 5 dp, 6 dq, 7 qi for RSA; 0 x, 1 y, 2 d for EC; 0 x, 2 d for Ed25519 and X25519.
/// Length-probe: a too-small buffer reports the needed size in `written`.
#[no_mangle]
pub unsafe extern "C" fn mal_pkey_jwk_field(
    key: *const MalPkey,
    field: u32,
    out: *mut u8,
    cap: usize,
    written: *mut usize,
) -> i32 {
    let Some(key) = (unsafe { key.as_ref() }) else {
        return MAL_PKEY_INVALID_ARGUMENT;
    };
    match &key.material {
        Material::Rsa {
            public, private, ..
        } => {
            let Some((n, e)) = rsa_public_parts(public) else {
                return MAL_PKEY_INVALID_KEY;
            };
            match field {
                0 => write_out(n, out, cap, written),
                1 => write_out(e, out, cap, written),
                2..=7 => {
                    let Some((der, _)) = private else {
                        return MAL_PKEY_NOT_PRIVATE;
                    };
                    let Some(parts) = rsa_private_parts(der) else {
                        return MAL_PKEY_INVALID_KEY;
                    };
                    write_out(parts[field as usize + 1], out, cap, written)
                }
                _ => MAL_PKEY_INVALID_ARGUMENT,
            }
        }
        Material::Ec {
            kind,
            point,
            scalar,
        } => {
            let size = ec_scalar_len(*kind);
            match field {
                0 => write_out(&point[1..1 + size], out, cap, written),
                1 => write_out(&point[1 + size..], out, cap, written),
                2 => match scalar {
                    Some(d) => write_out(d, out, cap, written),
                    None => MAL_PKEY_NOT_PRIVATE,
                },
                _ => MAL_PKEY_INVALID_ARGUMENT,
            }
        }
        Material::Okp {
            public, private, ..
        } => match field {
            0 => write_out(public, out, cap, written),
            2 => match private {
                Some(s) => write_out(s, out, cap, written),
                None => MAL_PKEY_NOT_PRIVATE,
            },
            _ => MAL_PKEY_INVALID_ARGUMENT,
        },
    }
}

fn export_der(
    material: &Material,
    key_type: u32,
    private: bool,
) -> Result<(Vec<u8>, &'static str), i32> {
    if !private {
        return match (material, key_type) {
            (
                Material::Rsa {
                    public,
                    scheme: RsaScheme::Any,
                    ..
                },
                TYPE_PKCS1,
            ) => Ok((public.clone(), "RSA PUBLIC KEY")),
            (Material::Rsa { public, scheme, .. }, TYPE_SPKI) => Ok((
                seq(&[&rsa_algorithm(*scheme), &bit_string(public)]),
                "PUBLIC KEY",
            )),
            (Material::Ec { kind, point, .. }, TYPE_SPKI) => Ok((
                seq(&[&ec_algorithm(*kind), &bit_string(point)]),
                "PUBLIC KEY",
            )),
            (Material::Okp { kind, public, .. }, TYPE_SPKI) => Ok((
                seq(&[&seq(&[&tlv(0x06, okp_oid(*kind))]), &bit_string(public)]),
                "PUBLIC KEY",
            )),
            _ => Err(MAL_PKEY_INVALID_ARGUMENT),
        };
    }
    let version0: &[u8] = &[0x02, 0x01, 0x00];
    match (material, key_type) {
        (
            Material::Rsa {
                private: Some((der, _)),
                scheme: RsaScheme::Any,
                ..
            },
            TYPE_PKCS1,
        ) => Ok((der.clone(), "RSA PRIVATE KEY")),
        (
            Material::Rsa {
                private: Some((der, _)),
                scheme,
                ..
            },
            TYPE_PKCS8,
        ) => Ok((
            seq(&[version0, &rsa_algorithm(*scheme), &tlv(0x04, der)]),
            "PRIVATE KEY",
        )),
        (
            Material::Ec {
                kind,
                point,
                scalar: Some(d),
            },
            TYPE_SEC1,
        ) => Ok((
            seq(&[
                &[0x02, 0x01, 0x01],
                &tlv(0x04, d),
                &tlv(0xa0, &tlv(0x06, ec_curve_oid(*kind))),
                &tlv(0xa1, &bit_string(point)),
            ]),
            "EC PRIVATE KEY",
        )),
        (
            Material::Ec {
                kind,
                point,
                scalar: Some(d),
            },
            TYPE_PKCS8,
        ) => {
            // OpenSSL leaves the curve out of the inner ECPrivateKey; the algorithm names it.
            let inner = seq(&[
                &[0x02, 0x01, 0x01],
                &tlv(0x04, d),
                &tlv(0xa1, &bit_string(point)),
            ]);
            Ok((
                seq(&[version0, &ec_algorithm(*kind), &tlv(0x04, &inner)]),
                "PRIVATE KEY",
            ))
        }
        (
            Material::Okp {
                kind,
                private: Some(k),
                ..
            },
            TYPE_PKCS8,
        ) => Ok((
            seq(&[
                version0,
                &seq(&[&tlv(0x06, okp_oid(*kind))]),
                &tlv(0x04, &tlv(0x04, k)),
            ]),
            "PRIVATE KEY",
        )),
        (Material::Rsa { private: None, .. }, _)
        | (Material::Ec { scalar: None, .. }, _)
        | (Material::Okp { private: None, .. }, _) => Err(MAL_PKEY_NOT_PRIVATE),
        _ => Err(MAL_PKEY_INVALID_ARGUMENT),
    }
}

/// Exports the private (`private`) or public half as PEM text or DER bytes.
/// Length-probe: a too-small buffer reports the needed size in `written`.
#[no_mangle]
pub unsafe extern "C" fn mal_pkey_export(
    key: *const MalPkey,
    format: u32,
    key_type: u32,
    private: bool,
    out: *mut u8,
    cap: usize,
    written: *mut usize,
) -> i32 {
    let Some(key) = (unsafe { key.as_ref() }) else {
        return MAL_PKEY_INVALID_ARGUMENT;
    };
    let (mut der, label) = match export_der(&key.material, key_type, private) {
        Ok(result) => result,
        Err(status) => return status,
    };
    let status = match format {
        FORMAT_DER => write_out(&der, out, cap, written),
        FORMAT_PEM => {
            let mut pem = format!("-----BEGIN {label}-----\n").into_bytes();
            pem.extend_from_slice(&base64_encode_lines(&der));
            pem.extend_from_slice(format!("-----END {label}-----\n").as_bytes());
            let status = write_out(&pem, out, cap, written);
            pem.iter_mut().for_each(|b| *b = 0);
            status
        }
        _ => MAL_PKEY_INVALID_ARGUMENT,
    };
    der.zeroize();
    status
}

/// Exports the private half encrypted under `password`: PKCS#8 as an
/// EncryptedPrivateKeyInfo in PEM or DER, PKCS#1 and SEC1 as legacy encrypted PEM.
/// Each call draws a fresh salt and IV, so a length probe and the fill that follows
/// produce different bytes of the same length.
#[no_mangle]
pub unsafe extern "C" fn mal_pkey_export_encrypted(
    key: *const MalPkey,
    format: u32,
    key_type: u32,
    cipher: u32,
    password: *const u8,
    password_len: usize,
    out: *mut u8,
    cap: usize,
    written: *mut usize,
) -> i32 {
    let Some(key) = (unsafe { key.as_ref() }) else {
        return MAL_PKEY_INVALID_ARGUMENT;
    };
    if password.is_null() && password_len != 0 {
        return MAL_PKEY_INVALID_ARGUMENT;
    }
    let password = unsafe { slice(password, password_len) };
    let (der, label) = match export_der(&key.material, key_type, true) {
        Ok((der, label)) => (Zeroizing::new(der), label),
        Err(status) => return status,
    };
    let encoded = if key_type == TYPE_PKCS8 {
        crypto_key_encryption::pbes2_encrypt(cipher, password, &der).map(|encrypted| {
            if format == FORMAT_DER {
                return encrypted;
            }
            let mut pem = b"-----BEGIN ENCRYPTED PRIVATE KEY-----\n".to_vec();
            pem.extend_from_slice(&base64_encode_lines(&encrypted));
            pem.extend_from_slice(b"-----END ENCRYPTED PRIVATE KEY-----\n");
            pem
        })
    } else if format == FORMAT_PEM {
        crypto_key_encryption::legacy_encrypt(cipher, password, &der).map(|(headers, encrypted)| {
            let mut pem = format!("-----BEGIN {label}-----\n{headers}").into_bytes();
            pem.extend_from_slice(&base64_encode_lines(&encrypted));
            pem.extend_from_slice(format!("-----END {label}-----\n").as_bytes());
            pem
        })
    } else {
        Err(MAL_PKEY_INVALID_ARGUMENT)
    };
    match encoded {
        Ok(bytes) => write_out(&bytes, out, cap, written),
        Err(status) => status,
    }
}

#[no_mangle]
pub unsafe extern "C" fn mal_pkey_equals(a: *const MalPkey, b: *const MalPkey) -> bool {
    let (Some(a), Some(b)) = (unsafe { a.as_ref() }, unsafe { b.as_ref() }) else {
        return false;
    };
    match (&a.material, &b.material) {
        (
            Material::Rsa {
                public: pa,
                private: sa,
                scheme: ca,
            },
            Material::Rsa {
                public: pb,
                private: sb,
                scheme: cb,
            },
        ) => pa == pb && ca == cb && sa.as_ref().map(|s| &s.0) == sb.as_ref().map(|s| &s.0),
        (
            Material::Ec {
                kind: ka,
                point: pa,
                scalar: sa,
            },
            Material::Ec {
                kind: kb,
                point: pb,
                scalar: sb,
            },
        ) => ka == kb && pa == pb && sa == sb,
        (
            Material::Okp {
                kind: ka,
                public: pa,
                private: sa,
            },
            Material::Okp {
                kind: kb,
                public: pb,
                private: sb,
            },
        ) => ka == kb && pa == pb && sa == sb,
        _ => false,
    }
}

/// p1363 r||s to a DER ECDSA-Sig-Value, for verifying with ring's ASN.1 algorithms.
fn p1363_to_der(signature: &[u8], size: usize) -> Option<Vec<u8>> {
    if signature.len() != 2 * size {
        return None;
    }
    Some(seq(&[
        &unsigned_integer(&signature[..size]),
        &unsigned_integer(&signature[size..]),
    ]))
}

const PADDING_PKCS1: u32 = 1;
const PADDING_PSS: u32 = 6;

/// Node's RSA_PSS_SALTLEN_DIGEST, and RSA_PSS_SALTLEN_MAX_SIGN, which verification reads as
/// RSA_PSS_SALTLEN_AUTO.
const PSS_SALT_DIGEST: i32 = -1;
const PSS_SALT_MAX: i32 = -2;

fn rsa_modulus_bits(public: &[u8]) -> usize {
    let n = rsa_public_parts(public).map_or(&[][..], |(n, _)| n);
    n.first()
        .map_or(0, |&top| (n.len() - 1) * 8 + (8 - top.leading_zeros() as usize))
}

/// The salt length a PSS signature uses: the digest length, the most the key allows, or an
/// explicit length of at most that.
fn pss_sign_salt(pss_salt: i32, modulus_bits: usize, digest_len: usize) -> Result<usize, i32> {
    let max = modulus_bits
        .saturating_sub(1)
        .div_ceil(8)
        .checked_sub(digest_len + 2)
        .ok_or(MAL_PKEY_DATA_TOO_LARGE_FOR_KEY_SIZE)?;
    let salt = match pss_salt {
        PSS_SALT_DIGEST => digest_len,
        PSS_SALT_MAX => max,
        explicit => usize::try_from(explicit).map_err(|_| MAL_PKEY_INVALID_ARGUMENT)?,
    };
    if salt > max {
        return Err(MAL_PKEY_DATA_TOO_LARGE_FOR_KEY_SIZE);
    }
    Ok(salt)
}

/// OpenSSL's checks for an `rsa-pss` key: PSS padding only, and for a restricted key its hash
/// and at least its salt length. A restricted key signs with no automatic salt length;
/// verification may still recover one.
fn pss_policy(
    scheme: RsaScheme,
    hash: u32,
    padding: u32,
    pss_salt: i32,
    signing: bool,
) -> Result<(), i32> {
    let RsaScheme::Pss(restriction) = scheme else {
        return Ok(());
    };
    if padding != PADDING_PSS {
        return Err(MAL_PKEY_ILLEGAL_PADDING_MODE);
    }
    let Some(restriction) = restriction else {
        return Ok(());
    };
    if hash != restriction.hash {
        return Err(MAL_PKEY_DIGEST_NOT_ALLOWED);
    }
    // The `rsa` crate's PSS masks with the message hash.
    if restriction.mgf1_hash != restriction.hash {
        return Err(MAL_PKEY_UNSUPPORTED);
    }
    let salt = match pss_salt {
        PSS_SALT_DIGEST => hash_len(hash),
        PSS_SALT_MAX if signing => return Err(MAL_PKEY_INVALID_SALT_LENGTH),
        PSS_SALT_MAX => return Ok(()),
        explicit => usize::try_from(explicit).map_err(|_| MAL_PKEY_INVALID_ARGUMENT)?,
    };
    if salt < restriction.salt as usize {
        return Err(MAL_PKEY_PSS_SALT_TOO_SMALL);
    }
    Ok(())
}

/// Restricts an `rsa-pss` key to one hash, MGF1 hash and minimum salt length.
#[no_mangle]
pub unsafe extern "C" fn mal_pkey_restrict_pss(
    key: *mut MalPkey,
    hash: u32,
    mgf1_hash: u32,
    salt: u32,
) -> i32 {
    if key.is_null() {
        return MAL_PKEY_INVALID_ARGUMENT;
    }
    // Only a handle nothing else shares yet may change: other owners rely on its
    // immutability, and may be using it on another thread.
    let mut shared = ManuallyDrop::new(unsafe { Arc::from_raw(key.cast_const()) });
    let Some(key) = Arc::get_mut(&mut shared) else {
        return MAL_PKEY_INVALID_ARGUMENT;
    };
    if hash_len(hash) == 0 || hash_len(mgf1_hash) == 0 {
        return MAL_PKEY_INVALID_ARGUMENT;
    }
    match &mut key.material {
        Material::Rsa {
            scheme: scheme @ RsaScheme::Pss(_),
            ..
        } => {
            *scheme = RsaScheme::Pss(Some(PssRestriction {
                hash,
                mgf1_hash,
                salt,
            }));
            MAL_PKEY_OK
        }
        _ => MAL_PKEY_INVALID_ARGUMENT,
    }
}

/// Reports a restricted `rsa-pss` key's parameters; false for any other key.
#[no_mangle]
pub unsafe extern "C" fn mal_pkey_pss_restriction(
    key: *const MalPkey,
    hash: *mut u32,
    mgf1_hash: *mut u32,
    salt: *mut u32,
) -> bool {
    let Some(Material::Rsa {
        scheme: RsaScheme::Pss(Some(restriction)),
        ..
    }) = (unsafe { key.as_ref() }).map(|key| &key.material)
    else {
        return false;
    };
    if hash.is_null() || mgf1_hash.is_null() || salt.is_null() {
        return false;
    }
    unsafe {
        *hash = restriction.hash;
        *mgf1_hash = restriction.mgf1_hash;
        *salt = restriction.salt;
    }
    true
}

/// ring signs 2048-bit and larger keys with SHA-2 and a digest-length PSS salt, its fastest
/// path; the `rsa` crate signs the rest: smaller keys, SHA-1 and SHA-224, and other salts.
#[allow(clippy::too_many_arguments)]
fn rsa_sign(
    public: &[u8],
    der: &[u8],
    pair: Option<&RsaKeyPair>,
    hash: u32,
    padding: u32,
    pss_salt: i32,
    message: &[u8],
    rng: &SystemRandom,
) -> Result<Vec<u8>, i32> {
    let digest_len = hash_len(hash);
    if digest_len == 0 || (padding != PADDING_PKCS1 && padding != PADDING_PSS) {
        return Err(MAL_PKEY_UNSUPPORTED);
    }
    let salt = if padding == PADDING_PSS {
        pss_sign_salt(pss_salt, rsa_modulus_bits(public), digest_len)?
    } else {
        0
    };
    let encoding: Option<&'static dyn signature::RsaEncoding> = match (padding, hash) {
        (PADDING_PKCS1, HASH_SHA256) => Some(&signature::RSA_PKCS1_SHA256),
        (PADDING_PKCS1, HASH_SHA384) => Some(&signature::RSA_PKCS1_SHA384),
        (PADDING_PKCS1, HASH_SHA512) => Some(&signature::RSA_PKCS1_SHA512),
        (PADDING_PSS, HASH_SHA256) if salt == digest_len => Some(&signature::RSA_PSS_SHA256),
        (PADDING_PSS, HASH_SHA384) if salt == digest_len => Some(&signature::RSA_PSS_SHA384),
        (PADDING_PSS, HASH_SHA512) if salt == digest_len => Some(&signature::RSA_PSS_SHA512),
        _ => None,
    };
    if let (Some(pair), Some(encoding)) = (pair, encoding) {
        let mut buffer = vec![0u8; pair.public().modulus_len()];
        pair.sign(encoding, rng, message, &mut buffer)
            .map_err(|_| MAL_PKEY_INVALID_KEY)?;
        return Ok(buffer);
    }
    let key = rsa::PrivateKey::from_pkcs1_der(der).map_err(|_| MAL_PKEY_INVALID_KEY)?;
    let digest = message_digest(hash, message).ok_or(MAL_PKEY_UNSUPPORTED)?;
    let mut rng = SystemRng(rng.clone());
    let signature = if padding == PADDING_PSS {
        with_digest!(hash, D => key.sign_with_rng(&mut rng, rsa::Pss::<D>::new_with_salt(salt), &digest),
            return Err(MAL_PKEY_UNSUPPORTED))
    } else {
        with_digest!(hash, D => key.sign_with_rng(&mut rng, rsa::Pkcs1v15Sign::new::<D>(), &digest),
            return Err(MAL_PKEY_UNSUPPORTED))
    };
    // `pss_sign_salt` already fit the PSS encoding to the key, so the only failure left is a
    // PKCS#1 DigestInfo too long for the modulus.
    signature.map_err(|_| MAL_PKEY_DIGEST_TOO_BIG_FOR_RSA_KEY)
}

/// ring verifies its algorithms; the `rsa` crate verifies the rest, including PSS signatures
/// with any salt length or with the length recovered from the signature.
fn rsa_verify(
    public: &[u8],
    hash: u32,
    padding: u32,
    pss_salt: i32,
    message: &[u8],
    sig: &[u8],
) -> Result<bool, i32> {
    let digest_len = hash_len(hash);
    if digest_len == 0 || (padding != PADDING_PKCS1 && padding != PADDING_PSS) {
        return Err(MAL_PKEY_UNSUPPORTED);
    }
    let salt_len = match pss_salt {
        PSS_SALT_DIGEST => Some(digest_len),
        PSS_SALT_MAX => None,
        explicit => Some(usize::try_from(explicit).map_err(|_| MAL_PKEY_INVALID_ARGUMENT)?),
    };
    let ring_pss = padding == PADDING_PSS && salt_len == Some(digest_len);
    let large = rsa_modulus_bits(public) >= 2048;
    let alg: Option<&'static signature::RsaParameters> = match (padding, hash, large) {
        (PADDING_PKCS1, HASH_SHA256, true) => Some(&signature::RSA_PKCS1_2048_8192_SHA256),
        (PADDING_PKCS1, HASH_SHA384, true) => Some(&signature::RSA_PKCS1_2048_8192_SHA384),
        (PADDING_PKCS1, HASH_SHA512, true) => Some(&signature::RSA_PKCS1_2048_8192_SHA512),
        (PADDING_PKCS1, HASH_SHA256, false) => {
            Some(&signature::RSA_PKCS1_1024_8192_SHA256_FOR_LEGACY_USE_ONLY)
        }
        (PADDING_PKCS1, HASH_SHA512, false) => {
            Some(&signature::RSA_PKCS1_1024_8192_SHA512_FOR_LEGACY_USE_ONLY)
        }
        (PADDING_PSS, HASH_SHA256, true) if ring_pss => Some(&signature::RSA_PSS_2048_8192_SHA256),
        (PADDING_PSS, HASH_SHA384, true) if ring_pss => Some(&signature::RSA_PSS_2048_8192_SHA384),
        (PADDING_PSS, HASH_SHA512, true) if ring_pss => Some(&signature::RSA_PSS_2048_8192_SHA512),
        _ => None,
    };
    // ring's legacy table starts at 1024 bits; smaller keys fall through to the rsa crate.
    if let Some(alg) = alg.filter(|_| rsa_modulus_bits(public) >= 1024) {
        return Ok(UnparsedPublicKey::new(alg, public).verify(message, sig).is_ok());
    }
    let key = rsa_public_key(public)?;
    let digest = message_digest(hash, message).ok_or(MAL_PKEY_UNSUPPORTED)?;
    let valid = if padding == PADDING_PSS {
        with_digest!(hash, D => key
            .verify(rsa::Pss::<D> { blinded: false, digest: D::new(), salt_len }, &digest, sig)
            .is_ok(), return Err(MAL_PKEY_UNSUPPORTED))
    } else {
        with_digest!(hash, D => key.verify(rsa::Pkcs1v15Sign::new::<D>(), &digest, sig).is_ok(),
            return Err(MAL_PKEY_UNSUPPORTED))
    };
    Ok(valid)
}

/// Signs `message`. `pss_salt` is an explicit PSS salt length or Node's digest or max sentinel.
#[no_mangle]
pub unsafe extern "C" fn mal_pkey_sign(
    key: *const MalPkey,
    hash: u32,
    padding: u32,
    pss_salt: i32,
    p1363: bool,
    message: *const u8,
    message_len: usize,
    out: *mut u8,
    cap: usize,
    written: *mut usize,
) -> i32 {
    let Some(key) = (unsafe { key.as_ref() }) else {
        return MAL_PKEY_INVALID_ARGUMENT;
    };
    let message = unsafe { slice(message, message_len) };
    let rng = SystemRandom::new();
    let signature: Vec<u8> = match &key.material {
        Material::Rsa {
            public,
            private: Some((der, pair)),
            scheme,
        } => match pss_policy(*scheme, hash, padding, pss_salt, true)
            .and_then(|()| rsa_sign(public, der, pair.as_ref(), hash, padding, pss_salt, message, &rng))
        {
            Ok(signature) => signature,
            Err(status) => return status,
        },
        Material::Ec {
            kind,
            point,
            scalar: Some(d),
        } => {
            if let Some(alg) = ring_ecdsa_signing(*kind, hash, p1363) {
                // A key has one ring algorithm per encoding: the curve fixes the digest.
                let Ok(pair) = key.ecdsa[usize::from(p1363)].get_or_try_init(|| {
                    EcdsaKeyPair::from_private_key_and_public_key(alg, d, point, &rng)
                        .map(|pair| Box::new(Scrubbed(ManuallyDrop::new(pair))))
                }) else {
                    return MAL_PKEY_INVALID_KEY;
                };
                match pair.sign(&rng, message) {
                    Ok(sig) => sig.as_ref().to_vec(),
                    Err(_) => return MAL_PKEY_INVALID_KEY,
                }
            } else {
                let Some(digest) = message_digest(hash, message) else {
                    return MAL_PKEY_UNSUPPORTED;
                };
                match ecdsa_sign_prehash(*kind, d, &digest, p1363) {
                    Ok(sig) => sig,
                    Err(status) => return status,
                }
            }
        }
        Material::Okp {
            kind: KIND_ED25519,
            public,
            private: Some(s),
        } => {
            if hash != HASH_NONE {
                return MAL_PKEY_UNSUPPORTED;
            }
            let Ok(pair) = key.ed25519.get_or_try_init(|| {
                Ed25519KeyPair::from_seed_and_public_key(s, public)
                    .map(|pair| Box::new(Scrubbed(ManuallyDrop::new(pair))))
            }) else {
                return MAL_PKEY_INVALID_KEY;
            };
            pair.sign(message).as_ref().to_vec()
        }
        Material::Okp {
            kind: KIND_X25519, ..
        } => return MAL_PKEY_UNSUPPORTED,
        _ => return MAL_PKEY_NOT_PRIVATE,
    };
    write_out(&signature, out, cap, written)
}

fn hash_len(hash: u32) -> usize {
    match hash {
        HASH_SHA256 => 32,
        HASH_SHA384 => 48,
        HASH_SHA512 => 64,
        HASH_SHA1 => 20,
        HASH_SHA224 => 28,
        _ => 0,
    }
}

/// Verifies with the public half of any key. Returns OK or BAD_SIGNATURE. `pss_salt` is an
/// explicit PSS salt length or Node's digest or auto sentinel.
#[no_mangle]
pub unsafe extern "C" fn mal_pkey_verify(
    key: *const MalPkey,
    hash: u32,
    padding: u32,
    pss_salt: i32,
    p1363: bool,
    message: *const u8,
    message_len: usize,
    sig: *const u8,
    sig_len: usize,
) -> i32 {
    let Some(key) = (unsafe { key.as_ref() }) else {
        return MAL_PKEY_INVALID_ARGUMENT;
    };
    let message = unsafe { slice(message, message_len) };
    let sig = unsafe { slice(sig, sig_len) };
    let ok = match &key.material {
        Material::Rsa { public, scheme, .. } => {
            match pss_policy(*scheme, hash, padding, pss_salt, false)
                .and_then(|()| rsa_verify(public, hash, padding, pss_salt, message, sig))
            {
                Ok(valid) => valid,
                Err(status) => return status,
            }
        }
        Material::Ec { kind, point, .. } => {
            let alg = match (*kind, hash) {
                (KIND_EC_P256, HASH_SHA256) => &signature::ECDSA_P256_SHA256_ASN1,
                (KIND_EC_P256, HASH_SHA384) => &signature::ECDSA_P256_SHA384_ASN1,
                (KIND_EC_P384, HASH_SHA256) => &signature::ECDSA_P384_SHA256_ASN1,
                (KIND_EC_P384, HASH_SHA384) => &signature::ECDSA_P384_SHA384_ASN1,
                _ => {
                    let Some(digest) = message_digest(hash, message) else {
                        return MAL_PKEY_UNSUPPORTED;
                    };
                    return match ecdsa_verify_prehash(*kind, point, &digest, sig, p1363) {
                        Ok(true) => MAL_PKEY_OK,
                        Ok(false) => MAL_PKEY_BAD_SIGNATURE,
                        Err(status) => status,
                    };
                }
            };
            let der;
            let sig = if p1363 {
                match p1363_to_der(sig, ec_scalar_len(*kind)) {
                    Some(converted) => {
                        der = converted;
                        der.as_slice()
                    }
                    None => return MAL_PKEY_BAD_SIGNATURE,
                }
            } else {
                sig
            };
            UnparsedPublicKey::new(alg, point)
                .verify(message, sig)
                .is_ok()
        }
        Material::Okp {
            kind: KIND_ED25519,
            public,
            ..
        } => {
            if hash != HASH_NONE {
                return MAL_PKEY_UNSUPPORTED;
            }
            UnparsedPublicKey::new(&signature::ED25519, public)
                .verify(message, sig)
                .is_ok()
        }
        Material::Okp { .. } => return MAL_PKEY_UNSUPPORTED,
    };
    if ok {
        MAL_PKEY_OK
    } else {
        MAL_PKEY_BAD_SIGNATURE
    }
}

/// Imports a key from its raw form: an EC public point in any X9.62 form or a
/// big-endian scalar of at most the field width, or the 32-byte Ed25519/X25519
/// public key or private key. Private imports derive the public half.
#[no_mangle]
pub unsafe extern "C" fn mal_pkey_import_raw(
    kind: u32,
    data: *const u8,
    len: usize,
    private: bool,
    out: *mut *mut MalPkey,
) -> i32 {
    if out.is_null() {
        return MAL_PKEY_INVALID_ARGUMENT;
    }
    let input = unsafe { slice(data, len) };
    let material = match (kind, private) {
        (KIND_EC_P256 | KIND_EC_P384 | KIND_EC_P521 | KIND_EC_SECP256K1, false) => {
            ec_public_point(kind, input).map(|point| Material::Ec {
                kind,
                point,
                scalar: None,
            })
        }
        (KIND_EC_P256 | KIND_EC_P384 | KIND_EC_P521 | KIND_EC_SECP256K1, true) => {
            ec_from_parts(kind, input, None)
        }
        (KIND_ED25519 | KIND_X25519, false) => <[u8; 32]>::try_from(input)
            .map(|public| Material::Okp {
                kind,
                public,
                private: None,
            })
            .map_err(|_| MAL_PKEY_INVALID_KEY),
        (KIND_ED25519 | KIND_X25519, true) => okp_from_private(kind, input),
        _ => Err(MAL_PKEY_UNSUPPORTED),
    };
    into_handle(material, out)
}

/// Key agreement: the ECDH x-coordinate (as wide as the field) or the X25519
/// shared secret. Both keys must be the same kind; an all-zero X25519 result,
/// from a small-order public key, is rejected as RFC 7748 allows.
#[no_mangle]
pub unsafe extern "C" fn mal_pkey_derive(
    private_key: *const MalPkey,
    public_key: *const MalPkey,
    out: *mut u8,
    cap: usize,
    written: *mut usize,
) -> i32 {
    let (Some(private_key), Some(public_key)) =
        (unsafe { private_key.as_ref() }, unsafe { public_key.as_ref() })
    else {
        return MAL_PKEY_INVALID_ARGUMENT;
    };
    let secret = match (&private_key.material, &public_key.material) {
        (
            Material::Ec {
                kind,
                scalar: Some(d),
                ..
            },
            Material::Ec {
                kind: peer, point, ..
            },
        ) if kind == peer => ec_shared_secret(*kind, d, point),
        (
            Material::Okp {
                kind: KIND_X25519,
                private: Some(k),
                ..
            },
            Material::Okp {
                kind: KIND_X25519,
                public,
                ..
            },
        ) => {
            let mut shared = x25519_dalek::x25519(*k, *public);
            let result = if shared.iter().all(|&b| b == 0) {
                Err(MAL_PKEY_INVALID_KEY)
            } else {
                Ok(shared.to_vec())
            };
            shared.zeroize();
            result
        }
        (Material::Ec { scalar: None, .. }, Material::Ec { .. })
        | (
            Material::Okp {
                kind: KIND_X25519,
                private: None,
                ..
            },
            Material::Okp {
                kind: KIND_X25519, ..
            },
        ) => Err(MAL_PKEY_NOT_PRIVATE),
        (Material::Ec { .. }, Material::Ec { .. })
        | (
            Material::Okp {
                kind: KIND_X25519, ..
            },
            _,
        ) => Err(MAL_PKEY_INVALID_ARGUMENT),
        _ => Err(MAL_PKEY_UNSUPPORTED),
    };
    match secret {
        Ok(mut secret) => {
            let status = write_out(&secret, out, cap, written);
            secret.zeroize();
            status
        }
        Err(status) => status,
    }
}

/// Node's RSA_NO_PADDING and RSA_PKCS1_OAEP_PADDING.
const PADDING_NONE: u32 = 3;
const PADDING_OAEP: u32 = 4;

const RSA_PUBLIC_ENCRYPT: u32 = 1;
const RSA_PRIVATE_DECRYPT: u32 = 2;
const RSA_PRIVATE_ENCRYPT: u32 = 3;
const RSA_PUBLIC_DECRYPT: u32 = 4;

fn rsa_public_key(public: &[u8]) -> Result<rsa::PublicKey, i32> {
    let (n, e) = rsa_public_parts(public).ok_or(MAL_PKEY_INVALID_KEY)?;
    // OpenSSL takes any modulus; the upper bound keeps public-key operations bounded.
    rsa::PublicKey::new_with_size_limits(
        rsa::BoxedUint::from_be_slice_vartime(n),
        rsa::BoxedUint::from_be_slice_vartime(e),
        1..=16384,
    )
    .map_err(|_| MAL_PKEY_INVALID_KEY)
}

fn rsa_private_key(material: &Material) -> Result<rsa::PrivateKey, i32> {
    let Material::Rsa { private, .. } = material else {
        return Err(MAL_PKEY_UNSUPPORTED);
    };
    let (der, _) = private.as_ref().ok_or(MAL_PKEY_NOT_PRIVATE)?;
    rsa::PrivateKey::from_pkcs1_der(der).map_err(|_| MAL_PKEY_INVALID_KEY)
}

/// The `k`-byte big-endian encoding of a value below the modulus.
fn rsa_octets(value: &rsa::BoxedUint, k: usize) -> Vec<u8> {
    let bytes = Zeroizing::new(value.to_be_bytes());
    bytes[bytes.len() - k..].to_vec()
}

/// The integer representative of a `k`-byte block, which must be below the modulus.
fn rsa_representative(key: &impl PublicKeyParts, block: &[u8]) -> Result<rsa::BoxedUint, i32> {
    let value = rsa::BoxedUint::from_be_slice(block, key.n_bits_precision())
        .map_err(|_| MAL_PKEY_DATA_TOO_LARGE_FOR_MODULUS)?;
    if &value >= key.n().as_ref() {
        return Err(MAL_PKEY_DATA_TOO_LARGE_FOR_MODULUS);
    }
    Ok(value)
}

fn rsa_raw_public(key: &rsa::PublicKey, block: &[u8]) -> Result<Vec<u8>, i32> {
    let value = rsa_representative(key, block)?;
    let result = rsa::hazmat::rsa_encrypt(key, &value).map_err(|_| MAL_PKEY_INVALID_KEY)?;
    Ok(rsa_octets(&result, key.size()))
}

/// The blinded private-key operation, with the CRT result checked against the public key.
fn rsa_raw_private(key: &rsa::PrivateKey, block: &[u8]) -> Result<Vec<u8>, i32> {
    let value = rsa_representative(key, block)?;
    let mut rng = SystemRng(SystemRandom::new());
    let result = rsa::hazmat::rsa_decrypt_and_check(key, Some(&mut rng), &value)
        .map_err(|_| MAL_PKEY_INVALID_KEY)?;
    Ok(rsa_octets(&result, key.size()))
}

/// A no-padding block: exactly the modulus length.
fn rsa_unpadded_block(input: &[u8], k: usize) -> Result<&[u8], i32> {
    match input.len().cmp(&k) {
        core::cmp::Ordering::Less => Err(MAL_PKEY_DATA_TOO_SMALL_FOR_KEY_SIZE),
        core::cmp::Ordering::Greater => Err(MAL_PKEY_DATA_TOO_LARGE_FOR_KEY_SIZE),
        core::cmp::Ordering::Equal => Ok(input),
    }
}

/// A ciphertext as OpenSSL reads it: a big-endian integer of at most the modulus length,
/// left-padded to it.
fn rsa_ciphertext(input: &[u8], k: usize) -> Result<Zeroizing<Vec<u8>>, i32> {
    if input.is_empty() {
        return Err(MAL_PKEY_DATA_TOO_SMALL);
    }
    if input.len() > k {
        return Err(MAL_PKEY_DATA_GREATER_THAN_MOD_LEN);
    }
    let mut block = Zeroizing::new(vec![0u8; k]);
    block[k - input.len()..].copy_from_slice(input);
    Ok(block)
}

fn oaep<D: Digest + FixedOutputReset>(label: &[u8]) -> rsa::Oaep<D> {
    if label.is_empty() {
        rsa::Oaep::new()
    } else {
        rsa::Oaep::new_with_label(label.to_vec())
    }
}

fn rsa_public_encrypt(
    key: &rsa::PublicKey,
    padding: u32,
    hash: u32,
    label: &[u8],
    input: &[u8],
) -> Result<Vec<u8>, i32> {
    let k = key.size();
    let mut rng = SystemRng(SystemRandom::new());
    match padding {
        PADDING_OAEP => {
            let h = hash_len(hash);
            if h == 0 {
                return Err(MAL_PKEY_UNSUPPORTED);
            }
            if k < 2 * h + 2 || input.len() > k - 2 * h - 2 {
                return Err(MAL_PKEY_DATA_TOO_LARGE_FOR_KEY_SIZE);
            }
            with_digest!(hash, D => key.encrypt(&mut rng, oaep::<D>(label), input),
                return Err(MAL_PKEY_UNSUPPORTED))
            .map_err(|_| MAL_PKEY_INVALID_KEY)
        }
        PADDING_PKCS1 => {
            if input.len() + 11 > k {
                return Err(MAL_PKEY_DATA_TOO_LARGE_FOR_KEY_SIZE);
            }
            key.encrypt(&mut rng, rsa::Pkcs1v15Encrypt, input)
                .map_err(|_| MAL_PKEY_INVALID_KEY)
        }
        PADDING_NONE => rsa_raw_public(key, rsa_unpadded_block(input, k)?),
        _ => Err(MAL_PKEY_UNSUPPORTED),
    }
}

/// PKCS#1 v1.5 decryption uses the `rsa` crate's implicit rejection (the
/// draft-irtf-cfrg-rsa-guidance construction OpenSSL also implements): invalid padding yields
/// a synthetic message derived from the key and ciphertext instead of an error, so padding
/// validity never leaks through errors or timing.
fn rsa_private_decrypt(
    key: &rsa::PrivateKey,
    padding: u32,
    hash: u32,
    label: &[u8],
    input: &[u8],
) -> Result<Vec<u8>, i32> {
    let k = key.size();
    let block = rsa_ciphertext(input, k)?;
    rsa_representative(key, &block)?;
    let mut rng = SystemRng(SystemRandom::new());
    match padding {
        PADDING_OAEP => {
            let h = hash_len(hash);
            if h == 0 {
                return Err(MAL_PKEY_UNSUPPORTED);
            }
            if k < 2 * h + 2 {
                return Err(MAL_PKEY_OAEP_DECODING_ERROR);
            }
            with_digest!(hash, D => key.decrypt_blinded(&mut rng, oaep::<D>(label), &block),
                return Err(MAL_PKEY_UNSUPPORTED))
            .map_err(|_| MAL_PKEY_OAEP_DECODING_ERROR)
        }
        PADDING_PKCS1 => key
            .decrypt_blinded(&mut rng, rsa::Pkcs1v15Encrypt, &block)
            .map_err(|_| MAL_PKEY_INVALID_KEY),
        PADDING_NONE => rsa_raw_private(key, &block),
        _ => Err(MAL_PKEY_UNSUPPORTED),
    }
}

/// PKCS#1 type-1 padding without a DigestInfo, as OpenSSL's RSA_private_encrypt applies it.
fn rsa_private_encrypt(key: &rsa::PrivateKey, padding: u32, input: &[u8]) -> Result<Vec<u8>, i32> {
    let k = key.size();
    match padding {
        PADDING_PKCS1 => {
            if input.len() + 11 > k {
                return Err(MAL_PKEY_DATA_TOO_LARGE_FOR_KEY_SIZE);
            }
            let mut block = Zeroizing::new(vec![0xffu8; k]);
            block[0] = 0;
            block[1] = 1;
            block[k - input.len() - 1] = 0;
            block[k - input.len()..].copy_from_slice(input);
            rsa_raw_private(key, &block)
        }
        PADDING_NONE => rsa_raw_private(key, rsa_unpadded_block(input, k)?),
        _ => Err(MAL_PKEY_UNSUPPORTED),
    }
}

/// Recovers a type-1 block, reporting the first defect in the order OpenSSL's
/// RSA_padding_check_PKCS1_type_1 checks them. Public data only, so this need not be
/// constant-time.
fn rsa_public_decrypt(key: &rsa::PublicKey, padding: u32, input: &[u8]) -> Result<Vec<u8>, i32> {
    let k = key.size();
    let block = rsa_ciphertext(input, k)?;
    let em = rsa_raw_public(key, &block)?;
    match padding {
        PADDING_NONE => Ok(em),
        PADDING_PKCS1 => {
            if k < 11 || em[0] != 0 {
                return Err(MAL_PKEY_INVALID_PADDING);
            }
            if em[1] != 1 {
                return Err(MAL_PKEY_BLOCK_TYPE_IS_NOT_01);
            }
            let fill = em[2..].iter().take_while(|&&b| b == 0xff).count();
            match em.get(2 + fill) {
                None => Err(MAL_PKEY_NULL_BEFORE_BLOCK_MISSING),
                Some(0) if fill < 8 => Err(MAL_PKEY_BAD_PAD_BYTE_COUNT),
                Some(0) => Ok(em[3 + fill..].to_vec()),
                Some(_) => Err(MAL_PKEY_BAD_FIXED_HEADER_DECRYPT),
            }
        }
        _ => Err(MAL_PKEY_UNSUPPORTED),
    }
}

/// node:crypto's publicEncrypt, privateDecrypt, privateEncrypt and publicDecrypt over an RSA
/// key. The output never exceeds the modulus length; decrypted output is zeroized once copied.
#[no_mangle]
pub unsafe extern "C" fn mal_pkey_rsa_crypt(
    key: *const MalPkey,
    operation: u32,
    padding: u32,
    oaep_hash: u32,
    label: *const u8,
    label_len: usize,
    input: *const u8,
    input_len: usize,
    out: *mut u8,
    cap: usize,
    written: *mut usize,
) -> i32 {
    let Some(key) = (unsafe { key.as_ref() }) else {
        return MAL_PKEY_INVALID_ARGUMENT;
    };
    let Material::Rsa { public, scheme, .. } = &key.material else {
        return MAL_PKEY_UNSUPPORTED;
    };
    if *scheme != RsaScheme::Any {
        return MAL_PKEY_KEY_TYPE_NOT_SUPPORTED;
    }
    let label = unsafe { slice(label, label_len) };
    let input = unsafe { slice(input, input_len) };
    let result = match operation {
        RSA_PUBLIC_ENCRYPT => rsa_public_key(public)
            .and_then(|key| rsa_public_encrypt(&key, padding, oaep_hash, label, input)),
        RSA_PUBLIC_DECRYPT => {
            rsa_public_key(public).and_then(|key| rsa_public_decrypt(&key, padding, input))
        }
        RSA_PRIVATE_DECRYPT => rsa_private_key(&key.material)
            .and_then(|key| rsa_private_decrypt(&key, padding, oaep_hash, label, input)),
        RSA_PRIVATE_ENCRYPT => rsa_private_key(&key.material)
            .and_then(|key| rsa_private_encrypt(&key, padding, input)),
        _ => Err(MAL_PKEY_INVALID_ARGUMENT),
    };
    match result {
        Ok(bytes) => {
            let bytes = Zeroizing::new(bytes);
            write_out(&bytes, out, cap, written)
        }
        Err(status) => status,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rsa_import_rejects_inconsistent_serialized_crt_components() {
        let key = rsa::PrivateKey::new(&mut SystemRng(SystemRandom::new()), 1024).unwrap();
        let encoded = key.to_pkcs1_der().unwrap();
        assert!(rsa_from_pkcs1_private(encoded.as_bytes()).is_ok());
        let mut corrupted = encoded.as_bytes().to_vec();
        *corrupted.last_mut().unwrap() ^= 1;
        assert!(matches!(
            rsa_from_pkcs1_private(&corrupted),
            Err(MAL_PKEY_INVALID_KEY)
        ));
    }
}

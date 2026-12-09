//! Finite-field Diffie-Hellman for node:crypto's DiffieHellman and DiffieHellmanGroup:
//! the RFC 2409/3526 MODP groups, OpenSSL's DH_check parameter codes, safe-prime
//! parameter generation, private keys and constant-time modular exponentiation. Also
//! the prime test and prime search behind checkPrime and generatePrime.
//!
//! Integers cross the ABI as unsigned big-endian bytes. Pointers are borrowed for one
//! call; no Rust panic or message string crosses the boundary.

use alloc::vec::Vec;
use crypto_bigint::modular::{BoxedMontyForm, BoxedMontyParams};
use crypto_bigint::{BoxedUint, Integer, NonZero, Odd, Resize};
use crypto_primes::hazmat::{SetBits, SmallFactorsSieveFactory};
use crypto_primes::{is_prime, random_prime, sieve_and_find, Flavor};
use ring::rand::{SecureRandom, SystemRandom};
use rsa::rand_core::UnwrapErr;
use zeroize::Zeroize;

use crate::crypto_pkey::SystemRng;

pub const MAL_DH_OK: i32 = 0;
pub const MAL_DH_INVALID: i32 = 1;
pub const MAL_DH_BUFFER_TOO_SMALL: i32 = 2;
pub const MAL_DH_ENTROPY: i32 = 3;
pub const MAL_PRIME_BITS_TOO_SMALL: i32 = 4;
pub const MAL_PRIME_DIV_BY_ZERO: i32 = 5;

// OpenSSL's DH_check codes, which node:crypto reports as `verifyError`.
const DH_CHECK_P_NOT_PRIME: i32 = 0x01;
const DH_CHECK_P_NOT_SAFE_PRIME: i32 = 0x02;
const DH_NOT_SUITABLE_GENERATOR: i32 = 0x08;
const DH_MODULUS_TOO_SMALL: i32 = 0x80;
const DH_MODULUS_TOO_LARGE: i32 = 0x100;

const DH_MIN_MODULUS_BITS: u32 = 512;
const DH_MAX_MODULUS_BITS: u32 = 10_000;
// DH_check skips the primality tests above this size and reports the prime as unusable.
const DH_CHECK_MAX_MODULUS_BITS: u32 = 32_768;

const MODP1: &str = concat!(
    "FFFFFFFFFFFFFFFFC90FDAA22168C234C4C6628B80DC1CD129024E088A67CC74",
    "020BBEA63B139B22514A08798E3404DDEF9519B3CD3A431B302B0A6DF25F1437",
    "4FE1356D6D51C245E485B576625E7EC6F44C42E9A63A3620FFFFFFFFFFFFFFFF",
);
const MODP2: &str = concat!(
    "FFFFFFFFFFFFFFFFC90FDAA22168C234C4C6628B80DC1CD129024E088A67CC74",
    "020BBEA63B139B22514A08798E3404DDEF9519B3CD3A431B302B0A6DF25F1437",
    "4FE1356D6D51C245E485B576625E7EC6F44C42E9A637ED6B0BFF5CB6F406B7ED",
    "EE386BFB5A899FA5AE9F24117C4B1FE649286651ECE65381FFFFFFFFFFFFFFFF",
);
const MODP5: &str = concat!(
    "FFFFFFFFFFFFFFFFC90FDAA22168C234C4C6628B80DC1CD129024E088A67CC74",
    "020BBEA63B139B22514A08798E3404DDEF9519B3CD3A431B302B0A6DF25F1437",
    "4FE1356D6D51C245E485B576625E7EC6F44C42E9A637ED6B0BFF5CB6F406B7ED",
    "EE386BFB5A899FA5AE9F24117C4B1FE649286651ECE45B3DC2007CB8A163BF05",
    "98DA48361C55D39A69163FA8FD24CF5F83655D23DCA3AD961C62F356208552BB",
    "9ED529077096966D670C354E4ABC9804F1746C08CA237327FFFFFFFFFFFFFFFF",
);
const MODP14: &str = concat!(
    "FFFFFFFFFFFFFFFFC90FDAA22168C234C4C6628B80DC1CD129024E088A67CC74",
    "020BBEA63B139B22514A08798E3404DDEF9519B3CD3A431B302B0A6DF25F1437",
    "4FE1356D6D51C245E485B576625E7EC6F44C42E9A637ED6B0BFF5CB6F406B7ED",
    "EE386BFB5A899FA5AE9F24117C4B1FE649286651ECE45B3DC2007CB8A163BF05",
    "98DA48361C55D39A69163FA8FD24CF5F83655D23DCA3AD961C62F356208552BB",
    "9ED529077096966D670C354E4ABC9804F1746C08CA18217C32905E462E36CE3B",
    "E39E772C180E86039B2783A2EC07A28FB5C55DF06F4C52C9DE2BCBF695581718",
    "3995497CEA956AE515D2261898FA051015728E5A8AACAA68FFFFFFFFFFFFFFFF",
);
const MODP15: &str = concat!(
    "FFFFFFFFFFFFFFFFC90FDAA22168C234C4C6628B80DC1CD129024E088A67CC74",
    "020BBEA63B139B22514A08798E3404DDEF9519B3CD3A431B302B0A6DF25F1437",
    "4FE1356D6D51C245E485B576625E7EC6F44C42E9A637ED6B0BFF5CB6F406B7ED",
    "EE386BFB5A899FA5AE9F24117C4B1FE649286651ECE45B3DC2007CB8A163BF05",
    "98DA48361C55D39A69163FA8FD24CF5F83655D23DCA3AD961C62F356208552BB",
    "9ED529077096966D670C354E4ABC9804F1746C08CA18217C32905E462E36CE3B",
    "E39E772C180E86039B2783A2EC07A28FB5C55DF06F4C52C9DE2BCBF695581718",
    "3995497CEA956AE515D2261898FA051015728E5A8AAAC42DAD33170D04507A33",
    "A85521ABDF1CBA64ECFB850458DBEF0A8AEA71575D060C7DB3970F85A6E1E4C7",
    "ABF5AE8CDB0933D71E8C94E04A25619DCEE3D2261AD2EE6BF12FFA06D98A0864",
    "D87602733EC86A64521F2B18177B200CBBE117577A615D6C770988C0BAD946E2",
    "08E24FA074E5AB3143DB5BFCE0FD108E4B82D120A93AD2CAFFFFFFFFFFFFFFFF",
);
const MODP16: &str = concat!(
    "FFFFFFFFFFFFFFFFC90FDAA22168C234C4C6628B80DC1CD129024E088A67CC74",
    "020BBEA63B139B22514A08798E3404DDEF9519B3CD3A431B302B0A6DF25F1437",
    "4FE1356D6D51C245E485B576625E7EC6F44C42E9A637ED6B0BFF5CB6F406B7ED",
    "EE386BFB5A899FA5AE9F24117C4B1FE649286651ECE45B3DC2007CB8A163BF05",
    "98DA48361C55D39A69163FA8FD24CF5F83655D23DCA3AD961C62F356208552BB",
    "9ED529077096966D670C354E4ABC9804F1746C08CA18217C32905E462E36CE3B",
    "E39E772C180E86039B2783A2EC07A28FB5C55DF06F4C52C9DE2BCBF695581718",
    "3995497CEA956AE515D2261898FA051015728E5A8AAAC42DAD33170D04507A33",
    "A85521ABDF1CBA64ECFB850458DBEF0A8AEA71575D060C7DB3970F85A6E1E4C7",
    "ABF5AE8CDB0933D71E8C94E04A25619DCEE3D2261AD2EE6BF12FFA06D98A0864",
    "D87602733EC86A64521F2B18177B200CBBE117577A615D6C770988C0BAD946E2",
    "08E24FA074E5AB3143DB5BFCE0FD108E4B82D120A92108011A723C12A787E6D7",
    "88719A10BDBA5B2699C327186AF4E23C1A946834B6150BDA2583E9CA2AD44CE8",
    "DBBBC2DB04DE8EF92E8EFC141FBECAA6287C59474E6BC05D99B2964FA090C3A2",
    "233BA186515BE7ED1F612970CEE2D7AFB81BDD762170481CD0069127D5B05AA9",
    "93B4EA988D8FDDC186FFB7DC90A6C08F4DF435C934063199FFFFFFFFFFFFFFFF",
);
const MODP17: &str = concat!(
    "FFFFFFFFFFFFFFFFC90FDAA22168C234C4C6628B80DC1CD129024E088A67CC74",
    "020BBEA63B139B22514A08798E3404DDEF9519B3CD3A431B302B0A6DF25F1437",
    "4FE1356D6D51C245E485B576625E7EC6F44C42E9A637ED6B0BFF5CB6F406B7ED",
    "EE386BFB5A899FA5AE9F24117C4B1FE649286651ECE45B3DC2007CB8A163BF05",
    "98DA48361C55D39A69163FA8FD24CF5F83655D23DCA3AD961C62F356208552BB",
    "9ED529077096966D670C354E4ABC9804F1746C08CA18217C32905E462E36CE3B",
    "E39E772C180E86039B2783A2EC07A28FB5C55DF06F4C52C9DE2BCBF695581718",
    "3995497CEA956AE515D2261898FA051015728E5A8AAAC42DAD33170D04507A33",
    "A85521ABDF1CBA64ECFB850458DBEF0A8AEA71575D060C7DB3970F85A6E1E4C7",
    "ABF5AE8CDB0933D71E8C94E04A25619DCEE3D2261AD2EE6BF12FFA06D98A0864",
    "D87602733EC86A64521F2B18177B200CBBE117577A615D6C770988C0BAD946E2",
    "08E24FA074E5AB3143DB5BFCE0FD108E4B82D120A92108011A723C12A787E6D7",
    "88719A10BDBA5B2699C327186AF4E23C1A946834B6150BDA2583E9CA2AD44CE8",
    "DBBBC2DB04DE8EF92E8EFC141FBECAA6287C59474E6BC05D99B2964FA090C3A2",
    "233BA186515BE7ED1F612970CEE2D7AFB81BDD762170481CD0069127D5B05AA9",
    "93B4EA988D8FDDC186FFB7DC90A6C08F4DF435C93402849236C3FAB4D27C7026",
    "C1D4DCB2602646DEC9751E763DBA37BDF8FF9406AD9E530EE5DB382F413001AE",
    "B06A53ED9027D831179727B0865A8918DA3EDBEBCF9B14ED44CE6CBACED4BB1B",
    "DB7F1447E6CC254B332051512BD7AF426FB8F401378CD2BF5983CA01C64B92EC",
    "F032EA15D1721D03F482D7CE6E74FEF6D55E702F46980C82B5A84031900B1C9E",
    "59E7C97FBEC7E8F323A97A7E36CC88BE0F1D45B7FF585AC54BD407B22B4154AA",
    "CC8F6D7EBF48E1D814CC5ED20F8037E0A79715EEF29BE32806A1D58BB7C5DA76",
    "F550AA3D8A1FBFF0EB19CCB1A313D55CDA56C9EC2EF29632387FE8D76E3C0468",
    "043E8F663F4860EE12BF2D5B0B7474D6E694F91E6DCC4024FFFFFFFFFFFFFFFF",
);
const MODP18: &str = concat!(
    "FFFFFFFFFFFFFFFFC90FDAA22168C234C4C6628B80DC1CD129024E088A67CC74",
    "020BBEA63B139B22514A08798E3404DDEF9519B3CD3A431B302B0A6DF25F1437",
    "4FE1356D6D51C245E485B576625E7EC6F44C42E9A637ED6B0BFF5CB6F406B7ED",
    "EE386BFB5A899FA5AE9F24117C4B1FE649286651ECE45B3DC2007CB8A163BF05",
    "98DA48361C55D39A69163FA8FD24CF5F83655D23DCA3AD961C62F356208552BB",
    "9ED529077096966D670C354E4ABC9804F1746C08CA18217C32905E462E36CE3B",
    "E39E772C180E86039B2783A2EC07A28FB5C55DF06F4C52C9DE2BCBF695581718",
    "3995497CEA956AE515D2261898FA051015728E5A8AAAC42DAD33170D04507A33",
    "A85521ABDF1CBA64ECFB850458DBEF0A8AEA71575D060C7DB3970F85A6E1E4C7",
    "ABF5AE8CDB0933D71E8C94E04A25619DCEE3D2261AD2EE6BF12FFA06D98A0864",
    "D87602733EC86A64521F2B18177B200CBBE117577A615D6C770988C0BAD946E2",
    "08E24FA074E5AB3143DB5BFCE0FD108E4B82D120A92108011A723C12A787E6D7",
    "88719A10BDBA5B2699C327186AF4E23C1A946834B6150BDA2583E9CA2AD44CE8",
    "DBBBC2DB04DE8EF92E8EFC141FBECAA6287C59474E6BC05D99B2964FA090C3A2",
    "233BA186515BE7ED1F612970CEE2D7AFB81BDD762170481CD0069127D5B05AA9",
    "93B4EA988D8FDDC186FFB7DC90A6C08F4DF435C93402849236C3FAB4D27C7026",
    "C1D4DCB2602646DEC9751E763DBA37BDF8FF9406AD9E530EE5DB382F413001AE",
    "B06A53ED9027D831179727B0865A8918DA3EDBEBCF9B14ED44CE6CBACED4BB1B",
    "DB7F1447E6CC254B332051512BD7AF426FB8F401378CD2BF5983CA01C64B92EC",
    "F032EA15D1721D03F482D7CE6E74FEF6D55E702F46980C82B5A84031900B1C9E",
    "59E7C97FBEC7E8F323A97A7E36CC88BE0F1D45B7FF585AC54BD407B22B4154AA",
    "CC8F6D7EBF48E1D814CC5ED20F8037E0A79715EEF29BE32806A1D58BB7C5DA76",
    "F550AA3D8A1FBFF0EB19CCB1A313D55CDA56C9EC2EF29632387FE8D76E3C0468",
    "043E8F663F4860EE12BF2D5B0B7474D6E694F91E6DBE115974A3926F12FEE5E4",
    "38777CB6A932DF8CD8BEC4D073B931BA3BC832B68D9DD300741FA7BF8AFC47ED",
    "2576F6936BA424663AAB639C5AE4F5683423B4742BF1C978238F16CBE39D652D",
    "E3FDB8BEFC848AD922222E04A4037C0713EB57A81A23F0C73473FC646CEA306B",
    "4BCBC8862F8385DDFA9D4B7FA2C087E879683303ED5BDD3A062B3CF5B3A278A6",
    "6D2A13F83F44F82DDF310EE074AB6A364597E899A0255DC164F31CC50846851D",
    "F9AB48195DED7EA1B1D510BD7EE74D73FAF36BC31ECFA268359046F4EB879F92",
    "4009438B481C6CD7889A002ED5EE382BC9190DA6FC026E479558E4475677E9AA",
    "9E3050E2765694DFC81F56E880B96E7160C980DD98EDD3DFFFFFFFFFFFFFFFFF",
);

/// A group Node names, in `mal_dh_group_prime` index order. OpenSSL recognises the RFC 3526
/// groups by value, skips DH_check for them and draws their private keys from a shorter
/// range (`private_bits`); the RFC 2409 groups (`private_bits` 0) get neither.
struct Group {
    prime: &'static str,
    private_bits: u32,
}

static GROUPS: [Group; 8] = [
    Group { prime: MODP1, private_bits: 0 },
    Group { prime: MODP2, private_bits: 0 },
    Group { prime: MODP5, private_bits: 200 },
    Group { prime: MODP14, private_bits: 225 },
    Group { prime: MODP15, private_bits: 275 },
    Group { prime: MODP16, private_bits: 325 },
    Group { prime: MODP17, private_bits: 375 },
    Group { prime: MODP18, private_bits: 400 },
];

fn hex_digit(digit: u8) -> u8 {
    match digit {
        b'0'..=b'9' => digit - b'0',
        _ => digit - b'A' + 10,
    }
}

fn group_prime(group: &Group) -> Vec<u8> {
    group
        .prime
        .as_bytes()
        .chunks_exact(2)
        .map(|pair| hex_digit(pair[0]) << 4 | hex_digit(pair[1]))
        .collect()
}

fn trimmed(bytes: &[u8]) -> &[u8] {
    let skip = bytes.iter().take_while(|&&byte| byte == 0).count();
    &bytes[skip..]
}

/// An integer at least one limb wide, so zero and empty inputs stay representable.
fn uint(bytes: &[u8]) -> BoxedUint {
    let bytes = trimmed(bytes);
    let bits = ((bytes.len() as u32) * 8).max(64);
    let mut padded = Vec::with_capacity(bits.div_ceil(8) as usize);
    padded.resize(bits.div_ceil(8) as usize - bytes.len(), 0);
    padded.extend_from_slice(bytes);
    let value = BoxedUint::from_be_slice(&padded, bits).unwrap_or_else(|_| BoxedUint::zero_with_precision(bits));
    padded.zeroize();
    value
}

fn bit_length(bytes: &[u8]) -> u32 {
    let bytes = trimmed(bytes);
    match bytes.first() {
        Some(first) => (bytes.len() as u32 - 1) * 8 + (8 - first.leading_zeros()),
        None => 0,
    }
}

/// The private-key length OpenSSL gives a named group, or 0 when (p, g) is not one.
fn named_private_bits(prime: &[u8], generator: &[u8]) -> u32 {
    if trimmed(generator) != [2] {
        return 0;
    }
    let prime = trimmed(prime);
    GROUPS
        .iter()
        .find(|group| group.private_bits != 0 && group.prime.len() == prime.len() * 2 && group_prime(group) == prime)
        .map_or(0, |group| group.private_bits)
}

unsafe fn slice<'a>(pointer: *const u8, length: usize) -> &'a [u8] {
    if pointer.is_null() || length == 0 {
        &[]
    } else {
        unsafe { core::slice::from_raw_parts(pointer, length) }
    }
}

/// Writes group `index`'s prime (at most 1024 bytes) to `out`.
#[no_mangle]
pub unsafe extern "C" fn mal_dh_group_prime(index: u32, out: *mut u8, out_cap: usize, written: *mut usize) -> i32 {
    let Some(group) = GROUPS.get(index as usize) else {
        return MAL_DH_INVALID;
    };
    let prime = group_prime(group);
    if out.is_null() || written.is_null() || out_cap < prime.len() {
        return MAL_DH_BUFFER_TOO_SMALL;
    }
    unsafe {
        core::ptr::copy_nonoverlapping(prime.as_ptr(), out, prime.len());
        *written = prime.len();
    }
    MAL_DH_OK
}

/// OpenSSL 3's DH_check codes for the parameters (p, g).
#[no_mangle]
pub unsafe extern "C" fn mal_dh_check(prime: *const u8, prime_len: usize, generator: *const u8, generator_len: usize) -> i32 {
    let (prime, generator) = unsafe { (slice(prime, prime_len), slice(generator, generator_len)) };
    if named_private_bits(prime, generator) != 0 {
        return 0;
    }
    let bits = bit_length(prime);
    if bits > DH_CHECK_MAX_MODULUS_BITS {
        return DH_MODULUS_TOO_LARGE | DH_CHECK_P_NOT_PRIME;
    }
    let p = uint(prime);
    let g = uint(generator);
    let mut codes = 0;
    if !bool::from(p.is_odd()) {
        codes |= DH_CHECK_P_NOT_PRIME;
    }
    let p_minus_one = p.wrapping_sub(&BoxedUint::one_with_precision(p.bits_precision()));
    let wide = p.bits_precision().max(g.bits_precision());
    // p - 1 of a zero prime is negative to OpenSSL, so every generator is too large for it.
    if g.bit_width_vartime() <= 1 || bool::from(p.is_zero()) || g.resize(wide) >= p_minus_one.clone().resize(wide) {
        codes |= DH_NOT_SUITABLE_GENERATOR;
    }
    if bits < DH_MIN_MODULUS_BITS {
        codes |= DH_MODULUS_TOO_SMALL;
    }
    if bits > DH_MAX_MODULUS_BITS {
        codes |= DH_MODULUS_TOO_LARGE;
    }
    if !is_prime(Flavor::Any, &p) {
        codes |= DH_CHECK_P_NOT_PRIME;
    } else if !is_prime(Flavor::Any, &p.shr_vartime(1).unwrap_or_else(|| BoxedUint::zero_with_precision(64))) {
        codes |= DH_CHECK_P_NOT_SAFE_PRIME;
    }
    codes
}

/// Generates a `bits`-bit safe prime for `generator` into `out` (`bits.div_ceil(8)` bytes),
/// with OpenSSL's congruences: p = 23 (mod 24) for 2, p = 59 (mod 60) for 5 and
/// p = 11 (mod 12) otherwise.
#[no_mangle]
pub unsafe extern "C" fn mal_dh_generate_prime(bits: u32, generator: u32, out: *mut u8, out_len: usize) -> i32 {
    if bits < 16 || out.is_null() || out_len != bits.div_ceil(8) as usize {
        return MAL_DH_INVALID;
    }
    let (modulus, residue) = match generator {
        2 => (24, 23),
        5 => (60, 59),
        _ => (12, 11),
    };
    let modulus = NonZero::new(BoxedUint::from(modulus as u64)).unwrap();
    // Prime search needs an infallible generator; without system entropy the process aborts.
    let mut rng = UnwrapErr(SystemRng(SystemRandom::new()));
    let prime: BoxedUint = loop {
        let candidate: BoxedUint = random_prime(&mut rng, Flavor::Safe, bits);
        let remainder = candidate.rem_vartime(&modulus);
        if remainder == BoxedUint::from(residue as u64) {
            break candidate;
        }
    };
    let bytes = prime.to_be_bytes();
    let output = unsafe { core::slice::from_raw_parts_mut(out, out_len) };
    output.copy_from_slice(&bytes[bytes.len() - out_len..]);
    MAL_DH_OK
}

/// A random private key for (p, g), as OpenSSL draws it: the named group's key length, or
/// one bit shorter than p, with the top bit set. Writes `bits.div_ceil(8)` bytes.
#[no_mangle]
pub unsafe extern "C" fn mal_dh_generate_private(
    prime: *const u8,
    prime_len: usize,
    generator: *const u8,
    generator_len: usize,
    out: *mut u8,
    out_cap: usize,
    written: *mut usize,
) -> i32 {
    let (prime, generator) = unsafe { (slice(prime, prime_len), slice(generator, generator_len)) };
    let bits = match named_private_bits(prime, generator) {
        0 => bit_length(prime).saturating_sub(1),
        named => named,
    };
    if bits == 0 || out.is_null() || written.is_null() {
        return MAL_DH_INVALID;
    }
    let length = bits.div_ceil(8) as usize;
    if out_cap < length {
        return MAL_DH_BUFFER_TOO_SMALL;
    }
    let output = unsafe { core::slice::from_raw_parts_mut(out, length) };
    if SystemRandom::new().fill(output).is_err() {
        return MAL_DH_ENTROPY;
    }
    let top = (bits - 1) % 8;
    output[0] &= ((1u16 << (top + 1)) - 1) as u8;
    output[0] |= 1 << top;
    unsafe { *written = length };
    MAL_DH_OK
}

/// `out` = base^exponent mod prime, padded to `prime_len` bytes. The exponentiation runs in
/// constant time for the exponent's width; an even or trivial prime is MAL_DH_INVALID.
#[no_mangle]
pub unsafe extern "C" fn mal_dh_mod_exp(
    prime: *const u8,
    prime_len: usize,
    base: *const u8,
    base_len: usize,
    exponent: *const u8,
    exponent_len: usize,
    out: *mut u8,
) -> i32 {
    let prime_bytes = unsafe { slice(prime, prime_len) };
    if out.is_null() || bit_length(prime_bytes) < 2 {
        return MAL_DH_INVALID;
    }
    let p = uint(prime_bytes);
    let Some(odd) = Option::<Odd<BoxedUint>>::from(Odd::new(p.clone())) else {
        return MAL_DH_INVALID;
    };
    let params = BoxedMontyParams::new(odd);
    let precision = p.bits_precision();
    let modulus = NonZero::new(p).unwrap();
    let base = uint(unsafe { slice(base, base_len) });
    let reduced = base.rem_vartime(&modulus);
    debug_assert_eq!(reduced.bits_precision(), precision);
    let mut exponent = uint(unsafe { slice(exponent, exponent_len) });
    let result = BoxedMontyForm::new(reduced, &params).pow(&exponent).retrieve();
    exponent.zeroize();
    let bytes = result.to_be_bytes();
    let output = unsafe { core::slice::from_raw_parts_mut(out, prime_len) };
    output.fill(0);
    let take = bytes.len().min(prime_len);
    output[prime_len - take..].copy_from_slice(&bytes[bytes.len() - take..]);
    MAL_DH_OK
}

/// Whether the unsigned big-endian `candidate` is prime (Baillie-PSW): 1 or 0.
#[no_mangle]
pub unsafe extern "C" fn mal_prime_check(candidate: *const u8, candidate_len: usize) -> i32 {
    let value = uint(unsafe { slice(candidate, candidate_len) });
    let small = value.bit_width_vartime() <= 1;
    i32::from(!small && is_prime(Flavor::Any, &value))
}

fn prime_search_candidate(
    random: &SystemRandom,
    bits: u32,
    safe: bool,
    add: &NonZero<BoxedUint>,
    rem: &Option<BoxedUint>,
) -> Option<BoxedUint> {
    // OpenSSL's probable_prime_dh: a random `bits`-bit number moved onto the residue class
    // rem (mod add), with rem defaulting to 1, or 3 for a safe prime.
    let precision = (bits + 1).max(add.bits_precision()).max(64).next_multiple_of(64);
    let mut bytes = alloc::vec![0u8; bits.div_ceil(8) as usize];
    random.fill(&mut bytes).ok()?;
    bytes[0] &= 0xff >> (bytes.len() as u32 * 8 - bits);
    bytes[0] |= 0x80 >> (bytes.len() as u32 * 8 - bits);
    let random = uint(&bytes).resize(precision);
    bytes.zeroize();
    let add = add.as_ref().resize(precision);
    let offset = random.rem_vartime(&NonZero::new(add.clone()).unwrap());
    let mut candidate = random.wrapping_sub(&offset);
    let rem = match rem {
        Some(rem) => rem.resize(precision),
        None => BoxedUint::from(if safe { 3u64 } else { 1u64 }).resize(precision),
    };
    candidate = candidate.wrapping_add(&rem);
    let minimum = BoxedUint::from(if safe { 5u64 } else { 3u64 }).resize(precision);
    if candidate.bit_width_vartime() < bits || candidate < minimum {
        candidate = candidate.wrapping_add(&add);
    }
    Some(candidate)
}

/// Generates a prime as OpenSSL's BN_generate_prime_ex2 does for node:crypto's
/// generatePrime: `bits` long with the top two bits set, or, with `add`, congruent to
/// `rem` (mod `add`). A safe prime p also has (p - 1) / 2 prime. Writes the unsigned
/// big-endian prime to `out` (at least `bits / 8 + 1` bytes) and its length to `written`.
/// Like OpenSSL, the search never ends when the residue class holds no prime.
#[no_mangle]
pub unsafe extern "C" fn mal_prime_generate(
    bits: u32,
    safe: bool,
    add: *const u8,
    add_len: usize,
    has_add: bool,
    rem: *const u8,
    rem_len: usize,
    has_rem: bool,
    out: *mut u8,
    out_cap: usize,
    written: *mut usize,
) -> i32 {
    if out.is_null() || written.is_null() || out_cap < (bits / 8 + 1) as usize {
        return MAL_DH_INVALID;
    }
    if bits < 2 || (!has_add && safe && bits < 6 && bits != 3) {
        return MAL_PRIME_BITS_TOO_SMALL;
    }
    let flavor = if safe { Flavor::Safe } else { Flavor::Any };
    let prime: BoxedUint = if has_add {
        let Some(add) = NonZero::new(uint(unsafe { slice(add, add_len) })).into_option() else {
            return MAL_PRIME_DIV_BY_ZERO;
        };
        let rem = has_rem.then(|| uint(unsafe { slice(rem, rem_len) }));
        let random = SystemRandom::new();
        loop {
            let Some(candidate) = prime_search_candidate(&random, bits, safe, &add, &rem) else {
                return MAL_DH_ENTROPY;
            };
            if is_prime(Flavor::Any, &candidate)
                && (!safe || is_prime(Flavor::Any, &candidate.shr_vartime(1).unwrap_or_else(|| BoxedUint::zero_with_precision(64))))
            {
                break candidate;
            }
        }
    } else if bits == 2 {
        BoxedUint::from(3u64)
    } else {
        let Ok(factory) = SmallFactorsSieveFactory::<BoxedUint>::new(flavor, bits, SetBits::TwoMsb) else {
            return MAL_PRIME_BITS_TOO_SMALL;
        };
        // Prime search needs an infallible generator; without system entropy the process aborts.
        let mut rng = UnwrapErr(SystemRng(SystemRandom::new()));
        match sieve_and_find(&mut rng, factory, |_rng, candidate| is_prime(flavor, candidate)) {
            Ok(Some(prime)) => prime,
            _ => return MAL_DH_INVALID,
        }
    };
    let bytes = prime.to_be_bytes();
    let value = trimmed(&bytes);
    if value.len() > out_cap {
        return MAL_DH_BUFFER_TOO_SMALL;
    }
    unsafe {
        core::slice::from_raw_parts_mut(out, value.len()).copy_from_slice(value);
        *written = value.len();
    }
    MAL_DH_OK
}

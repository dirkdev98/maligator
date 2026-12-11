//! Node's negotiation options (`minVersion`, `maxVersion`, `ciphers`, `ecdhCurve`, `sigalgs`,
//! `honorCipherOrder`) mapped onto what the ring provider can negotiate. A list that names
//! nothing rustls supports fails instead of falling back, so a constraint is never dropped.

use rustls::crypto::ring::{cipher_suite as cs, kx_group};
use rustls::crypto::{CryptoProvider, SupportedKxGroup};
use rustls::sign::{CertifiedKey, Signer, SigningKey};
use rustls::server::{ClientHello, ResolvesServerCert};
use rustls::{SignatureAlgorithm, SignatureScheme, SupportedCipherSuite, SupportedProtocolVersion};
use std::cell::RefCell;
use std::sync::Arc;

use super::{MAL_TLS_STATUS_BAD_CURVE, MAL_TLS_STATUS_BAD_SIGALGS, MAL_TLS_STATUS_NO_CIPHER_MATCH,
    MAL_TLS_STATUS_NO_PROTOCOLS};

/// The C view of the options. Versions use OpenSSL's numbering; zero leaves that bound open.
#[repr(C)]
pub struct MalTlsPolicy {
    pub min_version: u16,
    pub max_version: u16,
    pub ciphers: *const u8,
    pub ciphers_len: usize,
    pub groups: *const u8,
    pub groups_len: usize,
    pub sigalgs: *const u8,
    pub sigalgs_len: usize,
    pub honor_cipher_order: i32,
}

/// A resolved policy; `key` identifies it for configuration caches.
#[derive(Clone)]
pub struct Policy {
    pub versions: Vec<&'static SupportedProtocolVersion>,
    pub suites: Vec<SupportedCipherSuite>,
    pub groups: Vec<&'static dyn SupportedKxGroup>,
    pub schemes: Option<Vec<SignatureScheme>>,
    pub honor_cipher_order: Option<bool>,
    pub key: Vec<u8>,
}

impl Policy {
    pub fn provider(&self) -> CryptoProvider {
        CryptoProvider {
            cipher_suites: self.suites.clone(),
            kx_groups: self.groups.clone(),
            ..rustls::crypto::ring::default_provider()
        }
    }
}

#[derive(Clone, Copy, PartialEq)]
enum Auth { Ecdsa, Rsa }
#[derive(Clone, Copy, PartialEq)]
enum Enc { Aes128Gcm, Aes256Gcm, Chacha20 }

struct Tls12Suite {
    name: &'static str,
    suite: SupportedCipherSuite,
    auth: Auth,
    enc: Enc,
}

impl Tls12Suite {
    fn bits(&self) -> u32 {
        if self.enc == Enc::Aes128Gcm { 128 } else { 256 }
    }
}

// OpenSSL's default (strength-sorted) order of the suites rustls implements.
static TLS12_SUITES: [Tls12Suite; 6] = [
    Tls12Suite { name: "ECDHE-ECDSA-AES256-GCM-SHA384", suite: cs::TLS_ECDHE_ECDSA_WITH_AES_256_GCM_SHA384, auth: Auth::Ecdsa, enc: Enc::Aes256Gcm },
    Tls12Suite { name: "ECDHE-RSA-AES256-GCM-SHA384", suite: cs::TLS_ECDHE_RSA_WITH_AES_256_GCM_SHA384, auth: Auth::Rsa, enc: Enc::Aes256Gcm },
    Tls12Suite { name: "ECDHE-ECDSA-CHACHA20-POLY1305", suite: cs::TLS_ECDHE_ECDSA_WITH_CHACHA20_POLY1305_SHA256, auth: Auth::Ecdsa, enc: Enc::Chacha20 },
    Tls12Suite { name: "ECDHE-RSA-CHACHA20-POLY1305", suite: cs::TLS_ECDHE_RSA_WITH_CHACHA20_POLY1305_SHA256, auth: Auth::Rsa, enc: Enc::Chacha20 },
    Tls12Suite { name: "ECDHE-ECDSA-AES128-GCM-SHA256", suite: cs::TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256, auth: Auth::Ecdsa, enc: Enc::Aes128Gcm },
    Tls12Suite { name: "ECDHE-RSA-AES128-GCM-SHA256", suite: cs::TLS_ECDHE_RSA_WITH_AES_128_GCM_SHA256, auth: Auth::Rsa, enc: Enc::Aes128Gcm },
];

static TLS13_SUITES: [(&str, SupportedCipherSuite); 3] = [
    ("TLS_AES_256_GCM_SHA384", cs::TLS13_AES_256_GCM_SHA384),
    ("TLS_CHACHA20_POLY1305_SHA256", cs::TLS13_CHACHA20_POLY1305_SHA256),
    ("TLS_AES_128_GCM_SHA256", cs::TLS13_AES_128_GCM_SHA256),
];

/// The OpenSSL name of a negotiated suite, as Node's `getCipher().name` reports it.
pub fn openssl_name(suite: SupportedCipherSuite) -> Option<&'static str> {
    let id = suite.suite();
    TLS12_SUITES.iter().find(|entry| entry.suite.suite() == id).map(|entry| entry.name)
        .or_else(|| TLS13_SUITES.iter().find(|entry| entry.1.suite() == id).map(|entry| entry.0))
}

/// One alias or name of an OpenSSL cipher-string element. Unknown names match nothing, as in
/// OpenSSL, which ignores them unless the whole list then matches nothing.
fn alias_matches(name: &str, suite: &Tls12Suite) -> bool {
    if name == suite.name {
        return true;
    }
    match name {
        "ALL" | "DEFAULT" | "HIGH" | "ECDHE" | "EECDH" | "kECDHE" | "kEECDH" | "ECDH" | "AEAD"
        | "TLSv1.2" => true,
        "ECDSA" | "aECDSA" => suite.auth == Auth::Ecdsa,
        "aRSA" => suite.auth == Auth::Rsa,
        "AES" | "AESGCM" => suite.enc != Enc::Chacha20,
        "AES128" => suite.enc == Enc::Aes128Gcm,
        "AES256" => suite.enc == Enc::Aes256Gcm,
        "CHACHA20" => suite.enc == Enc::Chacha20,
        _ => false,
    }
}

/// OpenSSL's `SSL_CTX_set_cipher_list` over the TLS 1.2 suites: additions append in default
/// order, `-` removes, `!` removes for good, `+` moves to the end, and `@STRENGTH` sorts.
fn tls12_cipher_list(list: &str) -> Vec<usize> {
    let mut active: Vec<usize> = Vec::new();
    let mut killed = [false; TLS12_SUITES.len()];
    for element in list.split([':', ',', ' ', ';']).filter(|element| !element.is_empty()) {
        if element == "@STRENGTH" {
            active.sort_by_key(|&index| core::cmp::Reverse(TLS12_SUITES[index].bits()));
            continue;
        }
        if element.starts_with('@') {
            continue;
        }
        let (op, body) = match element.as_bytes()[0] {
            op @ (b'!' | b'-' | b'+') => (op, &element[1..]),
            _ => (0, element),
        };
        let matches = |index: usize| body.split('+').all(|part| alias_matches(part, &TLS12_SUITES[index]));
        match op {
            b'!' => {
                for index in 0..TLS12_SUITES.len() {
                    if matches(index) {
                        killed[index] = true;
                    }
                }
                active.retain(|&index| !killed[index]);
            }
            b'-' => active.retain(|&index| !matches(index)),
            b'+' => {
                let (moved, kept): (Vec<usize>, Vec<usize>) = active.iter().partition(|&&index| matches(index));
                active = kept;
                active.extend(moved);
            }
            _ => {
                for index in 0..TLS12_SUITES.len() {
                    if matches(index) && !killed[index] && !active.contains(&index) {
                        active.push(index);
                    }
                }
            }
        }
    }
    active
}

/// Node's `processCiphers`: `TLS_` names select the TLS 1.3 suites, everything else forms the
/// TLS 1.2 cipher list. Leaving either part out keeps that part's defaults, except that a list
/// of only `TLS_` names clears the TLS 1.2 suites as Node does.
fn cipher_suites(ciphers: &str) -> Result<Vec<SupportedCipherSuite>, i32> {
    if ciphers.is_empty() {
        let mut suites: Vec<SupportedCipherSuite> = TLS13_SUITES.iter().map(|entry| entry.1).collect();
        suites.extend(TLS12_SUITES.iter().map(|entry| entry.suite));
        return Ok(suites);
    }
    let names: Vec<&str> = ciphers.split(':').filter(|name| !name.is_empty()).collect();
    let tls13: Vec<&str> = names.iter().copied().filter(|name| name.starts_with("TLS_")).collect();
    let tls12 = names.iter().copied().filter(|name| !name.starts_with("TLS_")).collect::<Vec<_>>().join(":");
    let mut suites = Vec::new();
    if tls13.is_empty() {
        suites.extend(TLS13_SUITES.iter().map(|entry| entry.1));
    } else {
        for name in tls13 {
            if let Some(entry) = TLS13_SUITES.iter().find(|entry| entry.0 == name) {
                if !suites.iter().any(|suite: &SupportedCipherSuite| suite.suite() == entry.1.suite()) {
                    suites.push(entry.1);
                }
            }
        }
        if suites.is_empty() {
            return Err(MAL_TLS_STATUS_NO_CIPHER_MATCH);
        }
    }
    if !tls12.is_empty() {
        let selected = tls12_cipher_list(&tls12);
        if selected.is_empty() {
            return Err(MAL_TLS_STATUS_NO_CIPHER_MATCH);
        }
        suites.extend(selected.into_iter().map(|index| TLS12_SUITES[index].suite));
    }
    Ok(suites)
}

/// OpenSSL's group names, case-insensitively. Groups OpenSSL knows but ring lacks are skipped;
/// a list left with none of ring's groups cannot be honoured and fails like an unknown name.
fn kx_groups(list: &str) -> Result<Vec<&'static dyn SupportedKxGroup>, i32> {
    if list.is_empty() || list.eq_ignore_ascii_case("auto") {
        return Ok(rustls::crypto::ring::ALL_KX_GROUPS.to_vec());
    }
    let mut groups: Vec<&'static dyn SupportedKxGroup> = Vec::new();
    for name in list.split(':') {
        let lower = name.to_ascii_lowercase();
        let group: &'static dyn SupportedKxGroup = match lower.as_str() {
            "x25519" => kx_group::X25519,
            "p-256" | "prime256v1" | "secp256r1" => kx_group::SECP256R1,
            "p-384" | "secp384r1" => kx_group::SECP384R1,
            "p-521" | "secp521r1" | "x448" | "ffdhe2048" | "ffdhe3072" | "ffdhe4096" | "ffdhe6144"
            | "ffdhe8192" | "x25519mlkem768" | "secp256r1mlkem768" | "secp384r1mlkem1024"
            | "mlkem512" | "mlkem768" | "mlkem1024" => continue,
            _ => return Err(MAL_TLS_STATUS_BAD_CURVE),
        };
        if !groups.iter().any(|known| known.name() == group.name()) {
            groups.push(group);
        }
    }
    if groups.is_empty() {
        return Err(MAL_TLS_STATUS_BAD_CURVE);
    }
    Ok(groups)
}

/// OpenSSL's `sigalgs` list: TLS 1.3 scheme names or `SIG+HASH` pairs. Any unknown entry
/// fails the whole list, as `SSL_CTX_set1_sigalgs_list` does.
fn signature_schemes(list: &str) -> Result<Vec<SignatureScheme>, i32> {
    use SignatureScheme as S;
    let mut schemes = Vec::new();
    for name in list.split(':') {
        let found: &[S] = match name {
            "rsa_pkcs1_sha256" | "RSA+SHA256" => &[S::RSA_PKCS1_SHA256],
            "rsa_pkcs1_sha384" | "RSA+SHA384" => &[S::RSA_PKCS1_SHA384],
            "rsa_pkcs1_sha512" | "RSA+SHA512" => &[S::RSA_PKCS1_SHA512],
            "rsa_pkcs1_sha1" | "RSA+SHA1" => &[S::RSA_PKCS1_SHA1],
            "rsa_pss_rsae_sha256" => &[S::RSA_PSS_SHA256],
            "rsa_pss_rsae_sha384" => &[S::RSA_PSS_SHA384],
            "rsa_pss_rsae_sha512" => &[S::RSA_PSS_SHA512],
            "RSA-PSS+SHA256" | "PSS+SHA256" => &[S::RSA_PSS_SHA256],
            "RSA-PSS+SHA384" | "PSS+SHA384" => &[S::RSA_PSS_SHA384],
            "RSA-PSS+SHA512" | "PSS+SHA512" => &[S::RSA_PSS_SHA512],
            // rustls has no rsa_pss_pss_* schemes; the names stay valid, as in OpenSSL.
            "rsa_pss_pss_sha256" | "rsa_pss_pss_sha384" | "rsa_pss_pss_sha512" => &[],
            "ecdsa_secp256r1_sha256" | "ECDSA+SHA256" => &[S::ECDSA_NISTP256_SHA256],
            "ecdsa_secp384r1_sha384" | "ECDSA+SHA384" => &[S::ECDSA_NISTP384_SHA384],
            "ecdsa_secp521r1_sha512" | "ECDSA+SHA512" => &[S::ECDSA_NISTP521_SHA512],
            "ecdsa_sha1" | "ECDSA+SHA1" => &[S::ECDSA_SHA1_Legacy],
            "ed25519" | "Ed25519" => &[S::ED25519],
            "ed448" | "Ed448" => &[S::ED448],
            _ => return Err(MAL_TLS_STATUS_BAD_SIGALGS),
        };
        for scheme in found {
            if !schemes.contains(scheme) {
                schemes.push(*scheme);
            }
        }
    }
    Ok(schemes)
}

unsafe fn text<'a>(pointer: *const u8, length: usize) -> Result<&'a str, i32> {
    let bytes = unsafe { super::input(pointer, length) }.ok_or(super::MAL_TLS_STATUS_INVALID_ARGUMENT)?;
    core::str::from_utf8(bytes).map_err(|_| super::MAL_TLS_STATUS_INVALID_ARGUMENT)
}

/// Resolves the options, reporting a bad list before an unsatisfiable version range: Node
/// throws for the former while creating the context and fails the handshake for the latter.
///
/// # Safety
/// A non-null policy holds pointers valid for their stated lengths.
pub unsafe fn resolve(policy: *const MalTlsPolicy) -> Result<Policy, i32> {
    let Some(policy) = (unsafe { policy.as_ref() }) else {
        return resolve_memoized(0, 0, "", "", None, None);
    };
    let ciphers = unsafe { text(policy.ciphers, policy.ciphers_len) }?;
    let groups = unsafe { text(policy.groups, policy.groups_len) }?;
    let sigalgs = if policy.sigalgs.is_null() { None } else { Some(unsafe { text(policy.sigalgs, policy.sigalgs_len) }?) };
    let honor = match policy.honor_cipher_order { 0 => Some(false), 1 => Some(true), _ => None };
    resolve_memoized(policy.min_version, policy.max_version, ciphers, groups, sigalgs, honor)
}

type ResolveKey = (u16, u16, Box<str>, Box<str>, Option<Box<str>>, Option<bool>);

const RESOLVED_CAPACITY: usize = 8;

thread_local! {
    // An https or tls client resolves the same options for every request, once to validate
    // them and once for its configuration, and parsing Node's default cipher list dominated
    // that work. A few recent results per thread cover the options a program actually uses.
    static RESOLVED: RefCell<Vec<(ResolveKey, Result<Policy, i32>)>> = const { RefCell::new(Vec::new()) };
}

fn resolve_memoized(
    min: u16, max: u16, ciphers: &str, groups: &str, sigalgs: Option<&str>, honor: Option<bool>,
) -> Result<Policy, i32> {
    RESOLVED.with(|cache| {
        let mut cache = cache.borrow_mut();
        let hit = cache.iter().find(|((key_min, key_max, key_ciphers, key_groups, key_sigalgs, key_honor), _)| {
            *key_min == min && *key_max == max && **key_ciphers == *ciphers && **key_groups == *groups
                && key_sigalgs.as_deref() == sigalgs && *key_honor == honor
        });
        if let Some((_, result)) = hit {
            return result.clone();
        }
        let result = resolve_parts(min, max, ciphers, groups, sigalgs, honor);
        if cache.len() == RESOLVED_CAPACITY {
            drop(cache.remove(0));
        }
        cache.push(((min, max, ciphers.into(), groups.into(), sigalgs.map(Into::into), honor), result.clone()));
        result
    })
}

fn resolve_parts(
    min: u16, max: u16, ciphers: &str, groups: &str, sigalgs: Option<&str>, honor: Option<bool>,
) -> Result<Policy, i32> {
    let suites = cipher_suites(ciphers)?;
    let groups = kx_groups(groups)?;
    let schemes = sigalgs.map(signature_schemes).transpose()?;
    // OpenSSL 3 refuses TLS 1.0 and 1.1 at Node's security level, so only 1.2 and 1.3 remain.
    let low = min.max(0x0303);
    let high = if max == 0 { 0x0304 } else { max.min(0x0304) };
    let mut versions = Vec::new();
    let has = |version| suites.iter().any(|suite: &SupportedCipherSuite| suite.version().version == version);
    if low <= 0x0303 && high >= 0x0303 && has(rustls::ProtocolVersion::TLSv1_2) {
        versions.push(&rustls::version::TLS12);
    }
    if high >= 0x0304 && has(rustls::ProtocolVersion::TLSv1_3) {
        versions.push(&rustls::version::TLS13);
    }
    if versions.is_empty() {
        return Err(MAL_TLS_STATUS_NO_PROTOCOLS);
    }
    let mut key = Vec::new();
    for version in &versions {
        key.extend_from_slice(&u16::from(version.version).to_be_bytes());
    }
    key.push(0);
    for suite in &suites {
        key.extend_from_slice(&u16::from(suite.suite()).to_be_bytes());
    }
    key.push(0);
    for group in &groups {
        key.extend_from_slice(&u16::from(group.name()).to_be_bytes());
    }
    key.push(0);
    if let Some(schemes) = &schemes {
        key.push(1);
        for scheme in schemes {
            key.extend_from_slice(&u16::from(*scheme).to_be_bytes());
        }
    }
    key.push(honor.map_or(2, u8::from));
    Ok(Policy { versions, suites, groups, schemes, honor_cipher_order: honor, key })
}

#[no_mangle]
/// Validates `policy` as context creation would, without building a configuration.
///
/// # Safety
/// A non-null policy holds pointers valid for their stated lengths.
pub unsafe extern "C" fn mal_tls_policy_check(policy: *const MalTlsPolicy) -> i32 {
    match unsafe { resolve(policy) } {
        Ok(_) => super::MAL_TLS_STATUS_OK,
        Err(status) => status,
    }
}

/// Restricts the server's own signatures to the configured `sigalgs`.
#[derive(Debug)]
pub struct FilteredResolver {
    pub inner: Arc<dyn ResolvesServerCert>,
    pub schemes: Vec<SignatureScheme>,
}

#[derive(Debug)]
struct FilteredKey {
    inner: Arc<dyn SigningKey>,
    schemes: Vec<SignatureScheme>,
}

impl SigningKey for FilteredKey {
    fn choose_scheme(&self, offered: &[SignatureScheme]) -> Option<Box<dyn Signer>> {
        let allowed: Vec<SignatureScheme> =
            offered.iter().copied().filter(|scheme| self.schemes.contains(scheme)).collect();
        self.inner.choose_scheme(&allowed)
    }

    fn algorithm(&self) -> SignatureAlgorithm {
        self.inner.algorithm()
    }
}

impl ResolvesServerCert for FilteredResolver {
    fn resolve(&self, hello: ClientHello<'_>) -> Option<Arc<CertifiedKey>> {
        let certified = self.inner.resolve(hello)?;
        Some(Arc::new(CertifiedKey {
            cert: certified.cert.clone(),
            key: Arc::new(FilteredKey { inner: certified.key.clone(), schemes: self.schemes.clone() }),
            ocsp: certified.ocsp.clone(),
        }))
    }
}

/// The NamedGroup's OpenSSL name and size, as `getEphemeralKeyInfo` reports them.
pub fn group_info(group: rustls::NamedGroup) -> Option<&'static str> {
    match group {
        rustls::NamedGroup::X25519 => Some("X25519:253"),
        rustls::NamedGroup::secp256r1 => Some("prime256v1:256"),
        rustls::NamedGroup::secp384r1 => Some("secp384r1:384"),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn names(list: &str) -> Vec<&'static str> {
        tls12_cipher_list(list).into_iter().map(|index| TLS12_SUITES[index].name).collect()
    }

    #[test]
    fn cipher_list_follows_openssl_operators() {
        assert_eq!(names("ECDHE-RSA-AES128-GCM-SHA256:ECDHE-RSA-CHACHA20-POLY1305"),
            ["ECDHE-RSA-AES128-GCM-SHA256", "ECDHE-RSA-CHACHA20-POLY1305"]);
        assert_eq!(names("HIGH:!AESGCM:!aECDSA"), ["ECDHE-RSA-CHACHA20-POLY1305"]);
        assert_eq!(names("ECDHE+AESGCM:-AES256:+aRSA").len(), 2);
        assert_eq!(names("ECDHE+AESGCM:+aRSA")[3], "ECDHE-RSA-AES128-GCM-SHA256");
        assert!(names("RC4-SHA:garbage:high").is_empty());
        assert_eq!(names("AES128:AES256:@STRENGTH")[0], "ECDHE-ECDSA-AES256-GCM-SHA384");
    }

    #[test]
    fn tls13_names_select_tls13_suites_only() {
        let suites = cipher_suites("TLS_AES_128_GCM_SHA256").unwrap();
        assert_eq!(suites.len(), 1);
        assert_eq!(cipher_suites("TLS_FOO").err(), Some(MAL_TLS_STATUS_NO_CIPHER_MATCH));
        assert_eq!(cipher_suites("TLS_AES_128_GCM_SHA256:RC4-SHA").err(), Some(MAL_TLS_STATUS_NO_CIPHER_MATCH));
        assert_eq!(cipher_suites("ECDHE-RSA-AES128-GCM-SHA256").unwrap().len(), 4);
    }

    #[test]
    fn version_bounds_map_onto_rustls() {
        assert_eq!(resolve_parts(0x0301, 0, "", "", None, None).unwrap().versions.len(), 2);
        assert_eq!(resolve_parts(0, 0x0303, "", "", None, None).unwrap().versions.len(), 1);
        assert_eq!(resolve_parts(0, 0x0302, "", "", None, None).err(), Some(MAL_TLS_STATUS_NO_PROTOCOLS));
        assert_eq!(resolve_parts(0x0304, 0x0303, "", "", None, None).err(), Some(MAL_TLS_STATUS_NO_PROTOCOLS));
        assert_eq!(resolve_parts(0, 0x0302, "garbage", "", None, None).err(), Some(MAL_TLS_STATUS_NO_CIPHER_MATCH));
    }

    #[test]
    fn groups_and_sigalgs_reject_unknown_names() {
        assert_eq!(kx_groups("secp384r1:X25519").unwrap().len(), 2);
        assert_eq!(kx_groups("bogus").err(), Some(MAL_TLS_STATUS_BAD_CURVE));
        assert_eq!(kx_groups("secp521r1").err(), Some(MAL_TLS_STATUS_BAD_CURVE));
        assert_eq!(signature_schemes("rsa_pss_rsae_sha256:bogus").err(), Some(MAL_TLS_STATUS_BAD_SIGALGS));
        assert_eq!(signature_schemes("RSA-PSS+SHA256:ECDSA+SHA256").unwrap().len(), 2);
    }
}

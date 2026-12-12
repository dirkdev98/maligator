//! Bounded-buffer Rustls session primitives for both roles. Every input/output
//! pointer is borrowed only for one call; persistent state owns only Rustls objects.

use rustls::client::{ClientSessionStore, Tls12ClientSessionValue, Tls13ClientSessionValue};
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::pki_types::pem::PemObject;
use rustls::pki_types::{CertificateDer, PrivateKeyDer, ServerName, UnixTime};
use rustls::server::danger::{ClientCertVerified, ClientCertVerifier};
use rustls::server::{Accepted, Acceptor, ResolvesServerCert, WebPkiClientVerifier};
use rustls::sign::CertifiedKey;
use rustls::{
    ClientConfig, ClientConnection, Connection, DigitallySignedStruct, ProtocolVersion,
    RootCertStore, ServerConfig, ServerConnection, SignatureScheme,
};
use crate::x509::describe_certificate;
use std::cell::Cell;
use std::collections::VecDeque;
use std::io::{self, Cursor, Read, Write};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

mod pfx;
mod policy;

pub use policy::{mal_tls_policy_check, MalTlsPolicy};
use policy::Policy;

pub const MAL_TLS_STATUS_OK: i32 = 0;
pub const MAL_TLS_STATUS_INVALID_ARGUMENT: i32 = -1;
pub const MAL_TLS_STATUS_ERROR: i32 = -2;
pub const MAL_TLS_STATUS_BAD_CERT: i32 = -3;
pub const MAL_TLS_STATUS_BAD_KEY: i32 = -4;
pub const MAL_TLS_STATUS_KEY_MISMATCH: i32 = -5;
pub const MAL_TLS_STATUS_BAD_CA: i32 = -6;
pub const MAL_TLS_STATUS_NAME_MISMATCH: i32 = -7;
pub const MAL_TLS_STATUS_NO_CIPHER_MATCH: i32 = -15;
pub const MAL_TLS_STATUS_BAD_CURVE: i32 = -16;
pub const MAL_TLS_STATUS_BAD_SIGALGS: i32 = -17;
pub const MAL_TLS_STATUS_NO_PROTOCOLS: i32 = -18;

pub const MAL_TLS_INFO_ALPN: i32 = 0;
pub const MAL_TLS_INFO_PROTOCOL: i32 = 1;
pub const MAL_TLS_INFO_CIPHER: i32 = 2;
pub const MAL_TLS_INFO_SERVER_NAME: i32 = 3;
pub const MAL_TLS_INFO_PEER_CERTIFIED: i32 = 4;
pub const MAL_TLS_INFO_FAILURE: i32 = 5;
pub const MAL_TLS_INFO_AUTHORIZATION_ERROR: i32 = 6;
pub const MAL_TLS_INFO_CIPHER_STANDARD: i32 = 7;
pub const MAL_TLS_INFO_KX_GROUP: i32 = 8;

/// The handshake proves key possession. Node checks trust and identity before releasing application I/O.
#[derive(Debug)]
struct DeferredServerVerifier {
    algorithms: rustls::crypto::WebPkiSupportedAlgorithms,
}

/// Offers only the configured `sigalgs` in the client's signature_algorithms extension.
#[derive(Debug)]
struct SchemeFilter {
    inner: Arc<dyn ServerCertVerifier>,
    schemes: Vec<SignatureScheme>,
}

impl ServerCertVerifier for SchemeFilter {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        server_name: &ServerName<'_>,
        ocsp_response: &[u8],
        now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        self.inner.verify_server_cert(end_entity, intermediates, server_name, ocsp_response, now)
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        certificate: &CertificateDer<'_>,
        signature: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        self.inner.verify_tls12_signature(message, certificate, signature)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        certificate: &CertificateDer<'_>,
        signature: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        self.inner.verify_tls13_signature(message, certificate, signature)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        let mut schemes = self.inner.supported_verify_schemes();
        schemes.retain(|scheme| self.schemes.contains(scheme));
        schemes
    }
}

impl ServerCertVerifier for DeferredServerVerifier {
    fn verify_server_cert(
        &self,
        _end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        certificate: &CertificateDer<'_>,
        signature: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls12_signature(message, certificate, signature, &self.algorithms)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        certificate: &CertificateDer<'_>,
        signature: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls13_signature(message, certificate, signature, &self.algorithms)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.algorithms.supported_schemes()
    }
}

fn self_signed(certificate: &[u8]) -> bool {
    crate::x509::self_issued(certificate)
}

// OpenSSL's X509_verify_cert_error_string codes, which Node reports as authorizationError.
fn verify_code(error: &rustls::Error, chain: &[CertificateDer<'_>]) -> &'static str {
    use rustls::CertificateError as E;
    let rustls::Error::InvalidCertificate(error) = error else {
        return "UNABLE_TO_VERIFY_LEAF_SIGNATURE";
    };
    match error {
        E::UnknownIssuer => match chain {
            [leaf] if self_signed(leaf) => "DEPTH_ZERO_SELF_SIGNED_CERT",
            [_] => "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
            [.., root] if self_signed(root) => "SELF_SIGNED_CERT_IN_CHAIN",
            _ => "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
        },
        E::Expired | E::ExpiredContext { .. } => "CERT_HAS_EXPIRED",
        E::NotValidYet | E::NotValidYetContext { .. } => "CERT_NOT_YET_VALID",
        E::NotValidForName | E::NotValidForNameContext { .. } => "ERR_TLS_CERT_ALTNAME_INVALID",
        E::BadSignature => "CERT_SIGNATURE_FAILURE",
        E::Revoked => "CERT_REVOKED",
        E::InvalidPurpose | E::InvalidPurposeContext { .. } => "INVALID_PURPOSE",
        _ => "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
    }
}

pub struct MalTlsClient {
    connection: Connection,
    /// OpenSSL's reason text for the failure that ended the session, when one corresponds.
    failure: Option<&'static str>,
    /// The OpenSSL verify code for a peer certificate that ended the handshake.
    rejected: Option<&'static str>,
    /// Judges a client certificate the handshake admitted without verifying it.
    client_verifier: Option<Arc<dyn ClientCertVerifier>>,
    server_verdict: Option<Arc<ServerTrust>>,
    verdict: OnceLock<Option<&'static str>>,
    client_name: Option<ServerName<'static>>,
    agent_store: Option<Arc<AgentConnectionStore>>,
    seen_ciphertext: bool,
    peer_closed: bool,
    config_id: u64,
    record_header: [u8; 5],
    record_header_length: usize,
    record_remaining: usize,
}

impl MalTlsClient {
    /// The OpenSSL verify code for a peer that was rejected or admitted unverified, or None
    /// once it verifies.
    fn authorization_error(&self) -> Option<&'static str> {
        if self.rejected.is_some() {
            return self.rejected;
        }
        if self.connection.is_handshaking() {
            return None;
        }
        *self.verdict.get_or_init(|| self.verify_peer())
    }

    fn verify_peer(&self) -> Option<&'static str> {
        let chain = self.connection.peer_certificates().unwrap_or(&[]);
        if let Some(verifier) = &self.client_verifier {
            // Node reports a requested but absent client certificate this way.
            let Some((leaf, intermediates)) = chain.split_first() else {
                return Some("UNABLE_TO_GET_ISSUER_CERT");
            };
            return verifier
                .verify_client_cert(leaf, intermediates, UnixTime::now())
                .err()
                .map(|error| verify_code(&error, chain));
        }
        if let (Some(verifier), Some(name)) = (&self.server_verdict, &self.client_name) {
            let Some((leaf, intermediates)) = chain.split_first() else {
                return Some("UNABLE_TO_VERIFY_LEAF_SIGNATURE");
            };
            return verifier
                .verify(leaf, intermediates, name, UnixTime::now())
                .err()
                .map(|error| verify_code(&error, chain));
        }
        None
    }

    fn consumed_ciphertext(&mut self, mut bytes: &[u8]) {
        // Rustls may retain a partial record after consuming every byte in the C staging buffer.
        while !bytes.is_empty() {
            if self.record_remaining > 0 {
                let length = self.record_remaining.min(bytes.len());
                self.record_remaining -= length;
                bytes = &bytes[length..];
            } else {
                let length = (5 - self.record_header_length).min(bytes.len());
                self.record_header[self.record_header_length..self.record_header_length + length]
                    .copy_from_slice(&bytes[..length]);
                self.record_header_length += length;
                bytes = &bytes[length..];
                if self.record_header_length == 5 {
                    self.record_remaining =
                        u16::from_be_bytes([self.record_header[3], self.record_header[4]]) as usize;
                    self.record_header_length = 0;
                }
            }
        }
    }
}

thread_local! {
    /// The OpenSSL verify code for the chain `ServerTrust` last rejected on this thread. Rustls
    /// verifies inside `process_new_packets` on the caller's thread and keeps no chain after a
    /// rejection, and resumption requires the connections of one config to share its verifier,
    /// so the verdict cannot live on a per-connection verifier.
    static REJECTED: Cell<Option<&'static str>> = const { Cell::new(None) };
}

/// Judges a server certificate the way OpenSSL does for Node: by its chain to a configured
/// root, or as one of the configured certificates itself.
#[derive(Debug)]
struct ServerTrust {
    roots: RootCertStore,
    configured: Vec<CertificateDer<'static>>,
    algorithms: rustls::crypto::WebPkiSupportedAlgorithms,
    /// Node's checkServerIdentity judges the name once the handshake completes.
    node_identity: bool,
}

impl ServerTrust {
    fn verify(
        &self,
        leaf: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        name: &ServerName<'_>,
        now: UnixTime,
    ) -> Result<(), rustls::Error> {
        let cert = rustls::server::ParsedCertificate::try_from(leaf)?;
        let chained = rustls::client::verify_server_cert_signed_by_trust_anchor(
            &cert, &self.roots, intermediates, now, self.algorithms.all,
        );
        if let Err(error) = chained {
            // OpenSSL trusts a configured certificate that the peer presents as its own and
            // checks only its validity period. Webpki refuses a CA certificate as an end
            // entity, and `openssl req -x509` marks self-signed certificates as CAs by default.
            if !self.configured.iter().any(|configured| configured.as_ref() == leaf.as_ref()) {
                return Err(error);
            }
            within_validity(leaf, now)?;
        }
        if !self.node_identity {
            rustls::client::verify_server_name(&cert, name)?;
        }
        Ok(())
    }
}

impl ServerCertVerifier for ServerTrust {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        self.verify(end_entity, intermediates, server_name, now)
            .inspect_err(|error| {
                let chain: Vec<_> =
                    core::iter::once(end_entity.clone()).chain(intermediates.iter().cloned()).collect();
                REJECTED.set(Some(verify_code(error, &chain)));
            })
            .map(|()| ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        certificate: &CertificateDer<'_>,
        signature: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls12_signature(message, certificate, signature, &self.algorithms)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        certificate: &CertificateDer<'_>,
        signature: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls13_signature(message, certificate, signature, &self.algorithms)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.algorithms.supported_schemes()
    }
}

fn within_validity(certificate: &[u8], now: UnixTime) -> Result<(), rustls::Error> {
    use rustls::CertificateError as E;
    let parsed = crate::x509::parse(certificate).ok_or(rustls::Error::InvalidCertificate(E::BadEncoding))?;
    let seconds = |(tag, time): (u8, &[u8])| {
        crate::x509::time_fields(tag, time)
            .map(|(_, seconds)| seconds)
            .ok_or(rustls::Error::InvalidCertificate(E::BadEncoding))
    };
    let now = i64::try_from(now.as_secs()).unwrap_or(i64::MAX);
    if now < seconds(parsed.not_before)? {
        return Err(rustls::Error::InvalidCertificate(E::NotValidYet));
    }
    if now > seconds(parsed.not_after)? {
        return Err(rustls::Error::InvalidCertificate(E::Expired));
    }
    Ok(())
}

struct ClientPolicy {
    ca_pem: Vec<u8>,
    alpn: Vec<u8>,
    cert_pem: Vec<u8>,
    key_pem: Vec<u8>,
    insecure: bool,
    node_identity: bool,
    policy: Vec<u8>,
    config: Arc<ClientConfig>,
    /// Zero for native-only insecure connections. Node also partitions sockets by Agent policy.
    id: u64,
    deferred: Option<Arc<ServerTrust>>,
}

impl ClientPolicy {
    fn matches(&self, ca_pem: &[u8], alpn: &[u8], cert_pem: &[u8], key_pem: &[u8], insecure: bool, enable_sni: bool, node_identity: bool, policy: &Policy) -> bool {
        self.insecure == insecure
            && self.policy == policy.key
            && self.node_identity == node_identity
            && self.config.enable_sni == enable_sni
            && self.ca_pem == ca_pem
            && self.alpn == alpn
            && self.cert_pem == cert_pem
            && self.key_pem == key_pem
    }
}


type ClientIdentity = (Vec<CertificateDer<'static>>, rustls::pki_types::PrivateKeyDer<'static>);

// Node presents a client certificate only when both halves are configured.
fn client_identity(cert_pem: &[u8], key_pem: &[u8]) -> Result<Option<ClientIdentity>, i32> {
    let mut chain = Vec::new();
    if !cert_pem.is_empty() {
        for certificate in CertificateDer::pem_slice_iter(cert_pem) {
            chain.push(certificate.map_err(|_| MAL_TLS_STATUS_BAD_CERT)?);
        }
        if chain.is_empty() {
            return Err(MAL_TLS_STATUS_BAD_CERT);
        }
    }
    if key_pem.is_empty() {
        return Ok(None);
    }
    let key = PrivateKeyDer::from_pem_slice(key_pem).map_err(|_| MAL_TLS_STATUS_BAD_KEY)?;
    Ok((!chain.is_empty()).then_some((chain, key)))
}

static CONFIGS: OnceLock<Mutex<VecDeque<Arc<ClientPolicy>>>> = OnceLock::new();
static NEXT_CONFIG_ID: AtomicU64 = AtomicU64::new(1);

/// Splits a length-prefixed ALPN list (the TLS wire format) into protocol names.
fn alpn_protocols(mut wire: &[u8]) -> Result<Vec<Vec<u8>>, i32> {
    let mut protocols = Vec::new();
    while let Some((&length, rest)) = wire.split_first() {
        let length = length as usize;
        if length == 0 || length > rest.len() {
            return Err(MAL_TLS_STATUS_INVALID_ARGUMENT);
        }
        protocols.push(rest[..length].to_vec());
        wire = &rest[length..];
    }
    Ok(protocols)
}

fn client_config(
    ca_pem: &[u8],
    alpn: &[u8],
    cert_pem: &[u8],
    key_pem: &[u8],
    insecure: bool,
    enable_sni: bool,
    node_identity: bool,
    policy: &Policy,
    previous: Option<&MalTlsTicket>,
) -> Result<Arc<ClientPolicy>, i32> {
    if let Some(ticket) = previous {
        if ticket.config.matches(ca_pem, alpn, cert_pem, key_pem, insecure, enable_sni, node_identity, policy) {
            return Ok(ticket.config.clone());
        }
    }
    let cache = CONFIGS.get_or_init(|| Mutex::new(VecDeque::new()));
    {
        let entries = cache.lock().map_err(|_| MAL_TLS_STATUS_ERROR)?;
        if let Some(entry) = entries
            .iter()
            .find(|entry| entry.matches(ca_pem, alpn, cert_pem, key_pem, insecure, enable_sni, node_identity, policy))
        {
            return Ok(entry.clone());
        }
    }
    let identity = client_identity(cert_pem, key_pem)?;
    let provider = Arc::new(policy.provider());
    let mut roots = RootCertStore::empty();
    let mut configured = Vec::new();
    for certificate in CertificateDer::pem_slice_iter(ca_pem) {
        let certificate = certificate.map_err(|_| MAL_TLS_STATUS_INVALID_ARGUMENT)?;
        if roots.add(certificate.clone()).is_ok() {
            configured.push(certificate);
        }
    }
    if configured.is_empty() && !insecure && !node_identity {
        return Err(MAL_TLS_STATUS_INVALID_ARGUMENT);
    }
    let builder = ClientConfig::builder_with_provider(provider.clone())
        .with_protocol_versions(&policy.versions)
        .map_err(|_| MAL_TLS_STATUS_ERROR)?;
    let trust = Arc::new(ServerTrust {
        roots,
        configured,
        algorithms: provider.signature_verification_algorithms,
        node_identity,
    });
    let (verifier, deferred): (Arc<dyn ServerCertVerifier>, _) = if insecure || node_identity {
        let deferred = Arc::new(DeferredServerVerifier {
            algorithms: provider.signature_verification_algorithms,
        });
        (deferred, Some(trust))
    } else {
        (trust, None)
    };
    let verifier: Arc<dyn ServerCertVerifier> = match &policy.schemes {
        Some(schemes) => Arc::new(SchemeFilter { inner: verifier, schemes: schemes.clone() }),
        None => verifier,
    };
    let builder = builder.dangerous().with_custom_certificate_verifier(verifier);
    let mut config = match identity {
        Some((chain, key)) => builder
            .with_client_auth_cert(chain, key)
            .map_err(|_| MAL_TLS_STATUS_KEY_MISMATCH)?,
        None => builder.with_no_client_auth(),
    };
    config.enable_sni = enable_sni;
    config.alpn_protocols = alpn_protocols(alpn)?;
    let id = if insecure && !node_identity {
        0
    } else {
        NEXT_CONFIG_ID
            .try_update(Ordering::Relaxed, Ordering::Relaxed, |id| id.checked_add(1))
            .map_err(|_| MAL_TLS_STATUS_ERROR)?
    };
    if node_identity {
        config.resumption = rustls::client::Resumption::disabled();
    }
    let entry = Arc::new(ClientPolicy {
        ca_pem: ca_pem.to_vec(), alpn: alpn.to_vec(), cert_pem: cert_pem.to_vec(),
        key_pem: key_pem.to_vec(), insecure, node_identity, policy: policy.key.clone(), config: Arc::new(config), id, deferred,
    });
    // Exact trust bytes prevent a changed CA file from borrowing an older connection policy.
    if ca_pem.len() <= 1024 * 1024 && alpn.len() <= 255 && cert_pem.len() + key_pem.len() <= 64 * 1024 {
        let mut entries = cache.lock().map_err(|_| MAL_TLS_STATUS_ERROR)?;
        if let Some(entry) = entries
            .iter()
            .find(|entry| entry.matches(ca_pem, alpn, cert_pem, key_pem, insecure, enable_sni, node_identity, policy))
        {
            return Ok(entry.clone());
        }
        if entries.len() == 4 {
            entries.pop_front();
        }
        entries.push_back(entry.clone());
    }
    Ok(entry)
}

// A ticket becomes visible to another connection only when the Agent handles its
// socket's session event, or when a `session` Buffer names it. Rustls requires TLS 1.3
// tickets to be consumed once, so a TLS 1.3 session resumes once where OpenSSL's resumes
// as often as it is offered.
enum SessionValue {
    Tls12(Tls12ClientSessionValue),
    Tls13(Tls13ClientSessionValue),
}

pub struct MalTlsTicket {
    config: Arc<ClientPolicy>,
    name: ServerName<'static>,
    value: Mutex<Option<SessionValue>>,
}

struct AgentConnectionStore {
    config: Arc<ClientPolicy>,
    offered: Option<Arc<MalTlsTicket>>,
    issued: Mutex<VecDeque<Arc<MalTlsTicket>>>,
}

impl std::fmt::Debug for AgentConnectionStore {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("AgentConnectionStore")
    }
}

impl AgentConnectionStore {
    fn issue(&self, name: ServerName<'static>, value: SessionValue) {
        let mut issued = self.issued.lock().unwrap();
        // The Agent transport drains this queue after each bounded ciphertext read.
        issued.push_back(Arc::new(MalTlsTicket {
            config: self.config.clone(), name, value: Mutex::new(Some(value)),
        }));
    }

    fn offered(&self, name: &ServerName<'_>) -> Option<&MalTlsTicket> {
        self.offered.as_deref().filter(|ticket| &ticket.name == name)
    }
}

impl ClientSessionStore for AgentConnectionStore {
    fn set_kx_hint(&self, _: ServerName<'static>, _: rustls::NamedGroup) {}
    fn kx_hint(&self, _: &ServerName<'_>) -> Option<rustls::NamedGroup> { None }

    fn set_tls12_session(&self, name: ServerName<'static>, value: Tls12ClientSessionValue) {
        self.issue(name, SessionValue::Tls12(value));
    }
    fn tls12_session(&self, name: &ServerName<'_>) -> Option<Tls12ClientSessionValue> {
        match self.offered(name)?.value.lock().unwrap().as_ref()? {
            SessionValue::Tls12(value) => Some(value.clone()),
            _ => None,
        }
    }
    fn remove_tls12_session(&self, name: &ServerName<'static>) {
        if let Some(ticket) = self.offered(name) {
            let mut slot = ticket.value.lock().unwrap();
            if matches!(slot.as_ref(), Some(SessionValue::Tls12(_))) { *slot = None; }
        }
    }
    fn insert_tls13_ticket(&self, name: ServerName<'static>, value: Tls13ClientSessionValue) {
        self.issue(name, SessionValue::Tls13(value));
    }
    fn take_tls13_ticket(&self, name: &ServerName<'static>) -> Option<Tls13ClientSessionValue> {
        let mut slot = self.offered(name)?.value.lock().unwrap();
        if !matches!(slot.as_ref(), Some(SessionValue::Tls13(_))) { return None; }
        match slot.take() { Some(SessionValue::Tls13(value)) => Some(value), _ => None }
    }
}

#[no_mangle]
/// # Safety
/// The session is live. Each returned reference must be released with `mal_tls_ticket_free`.
pub unsafe extern "C" fn mal_tls_client_next_ticket(client: *const MalTlsClient) -> *const MalTlsTicket {
    let Some(client) = (unsafe { client.as_ref() }) else { return core::ptr::null(); };
    let Some(store) = client.agent_store.as_ref() else { return core::ptr::null(); };
    let mut issued = store.issued.lock().unwrap();
    // Rustls saves the previously offered TLS 1.2 session again after resumption.
    if client.connection.protocol_version() == Some(ProtocolVersion::TLSv1_2)
        && client.connection.handshake_kind() == Some(rustls::HandshakeKind::Resumed) {
        issued.clear();
    }
    issued.pop_front().map_or(core::ptr::null(), Arc::into_raw)
}

#[no_mangle]
/// # Safety
/// The session is null or live for this call.
pub unsafe extern "C" fn mal_tls_session_reused(client: *const MalTlsClient) -> i32 {
    unsafe { client.as_ref() }.is_some_and(|c|
        c.connection.handshake_kind() == Some(rustls::HandshakeKind::Resumed)) as i32
}

#[no_mangle]
/// # Safety
/// Releases one owned ticket reference.
pub unsafe extern "C" fn mal_tls_ticket_free(ticket: *const MalTlsTicket) {
    if !ticket.is_null() { drop(unsafe { Arc::from_raw(ticket) }); }
}

/// Sessions handed to JavaScript as opaque tokens. Rustls cannot serialize a session, so a
/// `session` Buffer names a ticket this process still holds; anything else, including a
/// token the bounded registry has since dropped, resumes nothing and handshakes in full.
struct TicketRegistry {
    salt: [u8; 8],
    serial: u64,
    entries: VecDeque<([u8; TICKET_TOKEN_LEN], Arc<MalTlsTicket>)>,
}

const TICKET_TOKEN_LEN: usize = 16;
const TICKET_REGISTRY_CAPACITY: usize = 256;
static TICKETS: OnceLock<Mutex<TicketRegistry>> = OnceLock::new();

fn ticket_registry() -> &'static Mutex<TicketRegistry> {
    TICKETS.get_or_init(|| {
        let mut salt = [0u8; 8];
        // A fixed salt would only let a forged token name a live ticket, never weaken one.
        let _ = ring::rand::SecureRandom::fill(&ring::rand::SystemRandom::new(), &mut salt);
        Mutex::new(TicketRegistry { salt, serial: 0, entries: VecDeque::new() })
    })
}

#[no_mangle]
/// Registers an owned ticket reference and writes its token. Returns the token length, or -1
/// when `output` is too small, in which case the reference is still released.
///
/// # Safety
/// `ticket` is an owned reference from `mal_tls_client_next_ticket`; `output` is valid for
/// `output_len` bytes.
pub unsafe extern "C" fn mal_tls_ticket_export(
    ticket: *const MalTlsTicket,
    output_pointer: *mut u8,
    output_len: usize,
) -> isize {
    if ticket.is_null() {
        return -1;
    }
    let ticket = unsafe { Arc::from_raw(ticket) };
    let Some(output) = (unsafe { output(output_pointer, output_len) }) else { return -1 };
    if output.len() < TICKET_TOKEN_LEN {
        return -1;
    }
    let Ok(mut registry) = ticket_registry().lock() else { return -1 };
    registry.serial += 1;
    let mut token = [0u8; TICKET_TOKEN_LEN];
    token[..8].copy_from_slice(&registry.salt);
    token[8..].copy_from_slice(&registry.serial.to_be_bytes());
    if registry.entries.len() == TICKET_REGISTRY_CAPACITY {
        registry.entries.pop_front();
    }
    registry.entries.push_back((token, ticket));
    output[..TICKET_TOKEN_LEN].copy_from_slice(&token);
    TICKET_TOKEN_LEN as isize
}

#[no_mangle]
/// Returns an owned reference to the ticket a token names, or null for any other bytes.
///
/// # Safety
/// `token` is valid for `token_len` bytes.
pub unsafe extern "C" fn mal_tls_ticket_import(token: *const u8, token_len: usize) -> *const MalTlsTicket {
    let Some(token) = (unsafe { input(token, token_len) }) else { return core::ptr::null() };
    let Ok(registry) = ticket_registry().lock() else { return core::ptr::null() };
    registry.entries.iter().find(|entry| entry.0 == token)
        .map_or(core::ptr::null(), |entry| Arc::into_raw(entry.1.clone()))
}

struct BoundedWriter<'a> {
    output: &'a mut [u8],
    produced: usize,
}

impl Write for BoundedWriter<'_> {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        let available = self.output.len().saturating_sub(self.produced);
        if available == 0 {
            return Err(io::ErrorKind::WouldBlock.into());
        }
        let selected = available.min(bytes.len());
        self.output[self.produced..self.produced + selected].copy_from_slice(&bytes[..selected]);
        self.produced += selected;
        Ok(selected)
    }

    // Rustls hands every queued record to one vectored write. The default implementation
    // takes only the first, so each 16 KiB record cost its caller a send of its own.
    fn write_vectored(&mut self, slices: &[io::IoSlice<'_>]) -> io::Result<usize> {
        let mut written = 0;
        for slice in slices {
            match self.write(slice) {
                Ok(count) => {
                    written += count;
                    if count < slice.len() {
                        break;
                    }
                }
                Err(error) if written == 0 => return Err(error),
                Err(_) => break,
            }
        }
        Ok(written)
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

unsafe fn input<'a>(pointer: *const u8, length: usize) -> Option<&'a [u8]> {
    if length == 0 {
        Some(&[])
    } else if pointer.is_null() || length > isize::MAX as usize {
        None
    } else {
        Some(unsafe { core::slice::from_raw_parts(pointer, length) })
    }
}

unsafe fn output<'a>(pointer: *mut u8, length: usize) -> Option<&'a mut [u8]> {
    if length == 0 {
        Some(&mut [])
    } else if pointer.is_null() || length > isize::MAX as usize {
        None
    } else {
        Some(unsafe { core::slice::from_raw_parts_mut(pointer, length) })
    }
}

#[no_mangle]
/// # Safety
/// Every non-null pointer must be valid for its stated length or output slot.
pub unsafe extern "C" fn mal_tls_client_config_create(
    server_name: *const u8,
    server_name_len: usize,
    ca_pem: *const u8,
    ca_pem_len: usize,
    alpn: *const u8,
    alpn_len: usize,
    cert_pem: *const u8,
    cert_pem_len: usize,
    key_pem: *const u8,
    key_pem_len: usize,
    insecure: i32,
    enable_sni: i32,
    node_identity: i32,
    agent_sessions: i32,
    policy: *const MalTlsPolicy,
    previous: *const MalTlsTicket,
    out_handle: *mut *mut MalTlsClientConfig,
) -> i32 {
    if out_handle.is_null() {
        return MAL_TLS_STATUS_INVALID_ARGUMENT;
    }
    unsafe { *out_handle = core::ptr::null_mut() };
    let Some(server_name) = (unsafe { input(server_name, server_name_len) }) else {
        return MAL_TLS_STATUS_INVALID_ARGUMENT;
    };
    let Ok(server_name) = core::str::from_utf8(server_name) else {
        return MAL_TLS_STATUS_INVALID_ARGUMENT;
    };
    let Ok(server_name) = ServerName::try_from(server_name.to_owned()) else {
        return MAL_TLS_STATUS_INVALID_ARGUMENT;
    };
    let Some(ca_pem) = (unsafe { input(ca_pem, ca_pem_len) }) else {
        return MAL_TLS_STATUS_INVALID_ARGUMENT;
    };
    let Some(alpn) = (unsafe { input(alpn, alpn_len) }) else {
        return MAL_TLS_STATUS_INVALID_ARGUMENT;
    };
    let (Some(cert_pem), Some(key_pem)) =
        (unsafe { (input(cert_pem, cert_pem_len), input(key_pem, key_pem_len)) })
    else {
        return MAL_TLS_STATUS_INVALID_ARGUMENT;
    };
    let policy = match unsafe { policy::resolve(policy) } {
        Ok(policy) => policy,
        Err(status) => return status,
    };
    let policy = match client_config(ca_pem, alpn, cert_pem, key_pem, insecure != 0, enable_sni != 0, node_identity != 0, &policy, unsafe { previous.as_ref() }) {
        Ok(policy) => policy,
        Err(status) => return status,
    };
    let offered = if unsafe { previous.as_ref() }.is_some_and(|ticket| Arc::ptr_eq(&policy, &ticket.config)) {
        unsafe { Arc::increment_strong_count(previous) };
        Some(unsafe { Arc::from_raw(previous) })
    } else { None };
    unsafe {
        *out_handle = Box::into_raw(Box::new(MalTlsClientConfig {
            policy,
            server_name,
            agent_sessions: agent_sessions != 0,
            offered,
        }))
    };
    MAL_TLS_STATUS_OK
}

#[no_mangle]
/// # Safety
/// Every non-null pointer must be valid for its stated length or output slot.
pub unsafe extern "C" fn mal_tls_client_create(
    server_name: *const u8,
    server_name_len: usize,
    ca_pem: *const u8,
    ca_pem_len: usize,
    alpn: *const u8,
    alpn_len: usize,
    cert_pem: *const u8,
    cert_pem_len: usize,
    key_pem: *const u8,
    key_pem_len: usize,
    insecure: i32,
    out_handle: *mut *mut MalTlsClient,
) -> i32 {
    if out_handle.is_null() {
        return MAL_TLS_STATUS_INVALID_ARGUMENT;
    }
    unsafe { *out_handle = core::ptr::null_mut() };
    let mut config = core::ptr::null_mut();
    let status = unsafe {
        mal_tls_client_config_create(
            server_name,
            server_name_len,
            ca_pem,
            ca_pem_len,
            alpn,
            alpn_len,
            cert_pem,
            cert_pem_len,
            key_pem,
            key_pem_len,
            insecure,
            1,
            0,
            0,
            core::ptr::null(),
            core::ptr::null(),
            &mut config,
        )
    };
    if status != MAL_TLS_STATUS_OK {
        return status;
    }
    let status = unsafe { mal_tls_client_from_config(config, out_handle) };
    unsafe { mal_tls_client_config_free(&mut config) };
    status
}

pub struct MalTlsClientConfig {
    policy: Arc<ClientPolicy>,
    server_name: ServerName<'static>,
    agent_sessions: bool,
    offered: Option<Arc<MalTlsTicket>>,
}

#[no_mangle]
/// # Safety
/// `config` is a live client policy and `out_handle` is a writable pointer slot.
/// The new session owns its policy reference independently of `config`.
pub unsafe extern "C" fn mal_tls_client_from_config(
    config: *const MalTlsClientConfig,
    out_handle: *mut *mut MalTlsClient,
) -> i32 {
    if out_handle.is_null() {
        return MAL_TLS_STATUS_INVALID_ARGUMENT;
    }
    unsafe { *out_handle = core::ptr::null_mut() };
    let Some(config) = (unsafe { config.as_ref() }) else {
        return MAL_TLS_STATUS_INVALID_ARGUMENT;
    };
    let policy = &config.policy;
    let agent_store = config.agent_sessions.then(|| Arc::new(AgentConnectionStore {
        config: config.policy.clone(), offered: config.offered.clone(), issued: Mutex::default(),
    }));
    let client = if let Some(store) = &agent_store {
        let mut client = (*policy.config).clone();
        client.resumption = rustls::client::Resumption::store(store.clone());
        Arc::new(client)
    } else { policy.config.clone() };
    let Ok(connection) = ClientConnection::new(client, config.server_name.clone())
    else {
        return MAL_TLS_STATUS_ERROR;
    };
    let session = new_session(Connection::Client(connection), policy.id, None);
    unsafe {
        (*session).agent_store = agent_store;
        (*session).server_verdict = policy.deferred.clone();
        (*session).client_name = Some(config.server_name.clone());
        *out_handle = session;
    }
    MAL_TLS_STATUS_OK
}

#[no_mangle]
/// # Safety
/// `config` is null or a writable slot containing a live client policy or null.
pub unsafe extern "C" fn mal_tls_client_config_free(config: *mut *mut MalTlsClientConfig) {
    if config.is_null() {
        return;
    }
    let pointer = unsafe { *config };
    unsafe { *config = core::ptr::null_mut() };
    if !pointer.is_null() {
        drop(unsafe { Box::from_raw(pointer) });
    }
}

fn new_session(
    connection: Connection,
    config_id: u64,
    client_verifier: Option<Arc<dyn ClientCertVerifier>>,
) -> *mut MalTlsClient {
    Box::into_raw(Box::new(MalTlsClient {
        connection,
        failure: None,
        rejected: None,
        client_verifier,
        server_verdict: None,
        verdict: OnceLock::new(),
        client_name: None,
        agent_store: None,
        seen_ciphertext: false,
        peer_closed: false,
        config_id,
        record_header: [0; 5],
        record_header_length: 0,
        record_remaining: 0,
    }))
}

pub struct MalTlsServerConfig {
    config: Arc<ServerConfig>,
    client_verifier: Option<Arc<dyn ClientCertVerifier>>,
}

/// Node's `rejectUnauthorized: false` with `requestCert`: any client certificate completes the
/// handshake, and `authorized` asks the wrapped verifier afterwards.
#[derive(Debug)]
struct DeferredClientVerifier(Arc<dyn ClientCertVerifier>);

impl ClientCertVerifier for DeferredClientVerifier {
    fn client_auth_mandatory(&self) -> bool {
        false
    }

    fn root_hint_subjects(&self) -> &[rustls::DistinguishedName] {
        self.0.root_hint_subjects()
    }

    fn verify_client_cert(
        &self,
        _end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _now: UnixTime,
    ) -> Result<ClientCertVerified, rustls::Error> {
        Ok(ClientCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        self.0.verify_tls12_signature(message, cert, dss)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        self.0.verify_tls13_signature(message, cert, dss)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.0.supported_verify_schemes()
    }
}

#[derive(Debug)]
struct EmptyClientTrust(rustls::crypto::WebPkiSupportedAlgorithms);

impl ClientCertVerifier for EmptyClientTrust {
    fn root_hint_subjects(&self) -> &[rustls::DistinguishedName] { &[] }

    fn verify_client_cert(
        &self, _: &CertificateDer<'_>, _: &[CertificateDer<'_>], _: UnixTime,
    ) -> Result<ClientCertVerified, rustls::Error> {
        Err(rustls::Error::InvalidCertificate(rustls::CertificateError::UnknownIssuer))
    }

    fn verify_tls12_signature(
        &self, message: &[u8], cert: &CertificateDer<'_>, dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls12_signature(message, cert, dss, &self.0)
    }

    fn verify_tls13_signature(
        &self, message: &[u8], cert: &CertificateDer<'_>, dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls13_signature(message, cert, dss, &self.0)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> { self.0.supported_schemes() }
}

#[derive(Debug)]
struct NoServerCertificate;

// Node accepts a context without credentials and fails each handshake instead.
impl ResolvesServerCert for NoServerCertificate {
    fn resolve(&self, _hello: rustls::server::ClientHello<'_>) -> Option<Arc<CertifiedKey>> {
        None
    }
}

fn server_config(
    cert_pem: &[u8],
    key_pem: &[u8],
    ca_pem: &[u8],
    alpn_wire: &[u8],
    request_cert: bool,
    reject_unauthorized: bool,
    policy: &Policy,
) -> Result<(ServerConfig, Option<Arc<dyn ClientCertVerifier>>), i32> {
    let provider = Arc::new(policy.provider());
    let mut deferred = None;
    let builder = ServerConfig::builder_with_provider(provider.clone())
        .with_protocol_versions(&policy.versions)
        .map_err(|_| MAL_TLS_STATUS_ERROR)?;
    let builder = if request_cert {
        let mut roots = RootCertStore::empty();
        for certificate in CertificateDer::pem_slice_iter(ca_pem) {
            let certificate = certificate.map_err(|_| MAL_TLS_STATUS_BAD_CA)?;
            roots.add(certificate).map_err(|_| MAL_TLS_STATUS_BAD_CA)?;
        }
        let verifier: Arc<dyn ClientCertVerifier> = if roots.is_empty() {
            Arc::new(EmptyClientTrust(provider.signature_verification_algorithms))
        } else {
            WebPkiClientVerifier::builder_with_provider(Arc::new(roots), provider)
                .build()
                .map_err(|_| MAL_TLS_STATUS_BAD_CA)?
        };
        if reject_unauthorized {
            builder.with_client_cert_verifier(verifier)
        } else {
            deferred = Some(verifier.clone());
            builder.with_client_cert_verifier(Arc::new(DeferredClientVerifier(verifier)))
        }
    } else {
        builder.with_no_client_auth()
    };
    let mut chain = Vec::new();
    if !cert_pem.is_empty() {
        for certificate in CertificateDer::pem_slice_iter(cert_pem) {
            chain.push(certificate.map_err(|_| MAL_TLS_STATUS_BAD_CERT)?);
        }
        if chain.is_empty() {
            return Err(MAL_TLS_STATUS_BAD_CERT);
        }
    }
    let key = if key_pem.is_empty() {
        None
    } else {
        Some(PrivateKeyDer::from_pem_slice(key_pem).map_err(|_| MAL_TLS_STATUS_BAD_KEY)?)
    };
    let mut config = match key {
        Some(key) if !chain.is_empty() => builder
            .with_single_cert(chain, key)
            .map_err(|_| MAL_TLS_STATUS_KEY_MISMATCH)?,
        _ => builder.with_cert_resolver(Arc::new(NoServerCertificate)),
    };
    config.alpn_protocols = alpn_protocols(alpn_wire)?;
    // tls.Server prefers its own cipher order unless honorCipherOrder is false.
    config.ignore_client_order = policy.honor_cipher_order.unwrap_or(true);
    // Stateless tickets resume as often as a client offers them, as OpenSSL's do.
    config.ticketer = rustls::crypto::ring::Ticketer::new().map_err(|_| MAL_TLS_STATUS_ERROR)?;
    if let Some(schemes) = &policy.schemes {
        config.cert_resolver = Arc::new(policy::FilteredResolver {
            inner: config.cert_resolver.clone(),
            schemes: schemes.clone(),
        });
    }
    Ok((config, deferred))
}

#[no_mangle]
/// # Safety
/// Every non-null pointer must be valid for its stated length or output slot.
pub unsafe extern "C" fn mal_tls_server_config_create(
    cert_pem: *const u8,
    cert_pem_len: usize,
    key_pem: *const u8,
    key_pem_len: usize,
    ca_pem: *const u8,
    ca_pem_len: usize,
    alpn_wire: *const u8,
    alpn_wire_len: usize,
    request_cert: i32,
    reject_unauthorized: i32,
    policy: *const MalTlsPolicy,
    out_config: *mut *mut MalTlsServerConfig,
) -> i32 {
    if out_config.is_null() {
        return MAL_TLS_STATUS_INVALID_ARGUMENT;
    }
    unsafe { *out_config = core::ptr::null_mut() };
    let (Some(cert), Some(key), Some(ca), Some(alpn)) = (unsafe {
        (
            input(cert_pem, cert_pem_len),
            input(key_pem, key_pem_len),
            input(ca_pem, ca_pem_len),
            input(alpn_wire, alpn_wire_len),
        )
    }) else {
        return MAL_TLS_STATUS_INVALID_ARGUMENT;
    };
    let policy = match unsafe { policy::resolve(policy) } {
        Ok(policy) => policy,
        Err(status) => return status,
    };
    match server_config(
        cert,
        key,
        ca,
        alpn,
        request_cert != 0,
        reject_unauthorized != 0,
        &policy,
    ) {
        Ok((config, client_verifier)) => {
            unsafe {
                *out_config = Box::into_raw(Box::new(MalTlsServerConfig {
                    config: Arc::new(config),
                    client_verifier,
                }))
            };
            MAL_TLS_STATUS_OK
        }
        Err(status) => status,
    }
}

#[no_mangle]
/// # Safety
/// `config` must be null or a valid slot holding a live or null configuration.
pub unsafe extern "C" fn mal_tls_server_config_free(config: *mut *mut MalTlsServerConfig) {
    if config.is_null() {
        return;
    }
    let pointer = unsafe { *config };
    unsafe { *config = core::ptr::null_mut() };
    if !pointer.is_null() {
        drop(unsafe { Box::from_raw(pointer) });
    }
}

#[no_mangle]
/// # Safety
/// `config` must point to a live configuration and `out_handle` to a writable slot.
pub unsafe extern "C" fn mal_tls_server_create(
    config: *const MalTlsServerConfig,
    out_handle: *mut *mut MalTlsClient,
) -> i32 {
    if config.is_null() || out_handle.is_null() {
        return MAL_TLS_STATUS_INVALID_ARGUMENT;
    }
    unsafe { *out_handle = core::ptr::null_mut() };
    let config = unsafe { &*config };
    let Ok(connection) = ServerConnection::new(config.config.clone()) else {
        return MAL_TLS_STATUS_ERROR;
    };
    unsafe { *out_handle = new_session(Connection::Server(connection), 0, config.client_verifier.clone()) };
    MAL_TLS_STATUS_OK
}

/// Reads a ClientHello before any configuration is chosen, so `SNICallback` can pick one.
pub struct MalTlsAcceptor {
    acceptor: Acceptor,
    accepted: Option<Accepted>,
}

#[no_mangle]
/// # Safety
/// `out` must be a writable slot.
pub unsafe extern "C" fn mal_tls_acceptor_create(out: *mut *mut MalTlsAcceptor) -> i32 {
    if out.is_null() {
        return MAL_TLS_STATUS_INVALID_ARGUMENT;
    }
    let acceptor = MalTlsAcceptor { acceptor: Acceptor::default(), accepted: None };
    unsafe { *out = Box::into_raw(Box::new(acceptor)) };
    MAL_TLS_STATUS_OK
}

#[no_mangle]
/// # Safety
/// `handle` must be live and `input` valid for `input_len` bytes.
pub unsafe extern "C" fn mal_tls_acceptor_read(
    handle: *mut MalTlsAcceptor,
    input_pointer: *const u8,
    input_len: usize,
) -> i32 {
    let (Some(handle), Some(mut bytes)) = (unsafe { handle.as_mut() }, unsafe { input(input_pointer, input_len) })
    else {
        return MAL_TLS_STATUS_INVALID_ARGUMENT;
    };
    if handle.accepted.is_some() {
        return MAL_TLS_STATUS_ERROR;
    }
    while !bytes.is_empty() {
        match handle.acceptor.read_tls(&mut bytes) {
            Ok(0) | Err(_) => return MAL_TLS_STATUS_ERROR,
            Ok(_) => {}
        }
        match handle.acceptor.accept() {
            Ok(None) => {}
            Ok(Some(accepted)) => {
                // Bytes after the ClientHello belong to the session, which a ClientHello flight never has.
                if !bytes.is_empty() {
                    return MAL_TLS_STATUS_ERROR;
                }
                handle.accepted = Some(accepted);
            }
            Err(_) => return MAL_TLS_STATUS_ERROR,
        }
    }
    MAL_TLS_STATUS_OK
}

#[no_mangle]
/// # Safety
/// `handle` must be live; `output` is valid for `output_len` bytes. Returns the server
/// name's length, -1 when the ClientHello carried none, or -2 before it is complete.
pub unsafe extern "C" fn mal_tls_acceptor_server_name(
    handle: *const MalTlsAcceptor,
    output_pointer: *mut u8,
    output_len: usize,
) -> isize {
    let Some(handle) = (unsafe { handle.as_ref() }) else {
        return -2;
    };
    let Some(accepted) = &handle.accepted else {
        return -2;
    };
    let hello = accepted.client_hello();
    let Some(name) = hello.server_name() else {
        return -1;
    };
    let Some(output) = (unsafe { output(output_pointer, output_len) }) else {
        return -2;
    };
    let length = name.len().min(output.len());
    output[..length].copy_from_slice(&name.as_bytes()[..length]);
    name.len() as isize
}

#[no_mangle]
/// # Safety
/// `handle` must be live, `config` a live configuration, and `out_handle` writable.
pub unsafe extern "C" fn mal_tls_acceptor_accept(
    handle: *mut MalTlsAcceptor,
    config: *const MalTlsServerConfig,
    out_handle: *mut *mut MalTlsClient,
) -> i32 {
    let (Some(handle), Some(config)) = (unsafe { handle.as_mut() }, unsafe { config.as_ref() }) else {
        return MAL_TLS_STATUS_INVALID_ARGUMENT;
    };
    if out_handle.is_null() {
        return MAL_TLS_STATUS_INVALID_ARGUMENT;
    }
    unsafe { *out_handle = core::ptr::null_mut() };
    let Some(accepted) = handle.accepted.take() else {
        return MAL_TLS_STATUS_ERROR;
    };
    match accepted.into_connection(config.config.clone()) {
        Ok(connection) => {
            unsafe {
                *out_handle =
                    new_session(Connection::Server(connection), 0, config.client_verifier.clone())
            };
            MAL_TLS_STATUS_OK
        }
        Err(_) => MAL_TLS_STATUS_ERROR,
    }
}

#[no_mangle]
/// # Safety
/// `handle` must be null or a valid slot holding a live or null acceptor.
pub unsafe extern "C" fn mal_tls_acceptor_free(handle: *mut *mut MalTlsAcceptor) {
    if handle.is_null() {
        return;
    }
    let pointer = unsafe { *handle };
    unsafe { *handle = core::ptr::null_mut() };
    if !pointer.is_null() {
        drop(unsafe { Box::from_raw(pointer) });
    }
}

#[no_mangle]
/// # Safety
/// `handle` must be live; `output` is valid for `output_len` bytes. Returns the
/// value length, or -1 when the session has no such value yet.
pub unsafe extern "C" fn mal_tls_session_info(
    handle: *const MalTlsClient,
    kind: i32,
    output_pointer: *mut u8,
    output_len: usize,
) -> isize {
    if handle.is_null() {
        return -1;
    }
    let connection = &unsafe { &*handle }.connection;
    let owned: String;
    let value: &[u8] = match kind {
        MAL_TLS_INFO_ALPN => match connection.alpn_protocol() {
            Some(alpn) => alpn,
            None => return -1,
        },
        MAL_TLS_INFO_PROTOCOL => match connection.protocol_version() {
            Some(ProtocolVersion::TLSv1_3) => b"TLSv1.3",
            Some(ProtocolVersion::TLSv1_2) => b"TLSv1.2",
            _ => return -1,
        },
        MAL_TLS_INFO_CIPHER => match connection.negotiated_cipher_suite().and_then(policy::openssl_name) {
            Some(name) => name.as_bytes(),
            None => return -1,
        },
        MAL_TLS_INFO_KX_GROUP => match connection
            .negotiated_key_exchange_group()
            .and_then(|group| policy::group_info(group.name()))
        {
            Some(info) => info.as_bytes(),
            None => return -1,
        },
        MAL_TLS_INFO_CIPHER_STANDARD => match connection
            .negotiated_cipher_suite()
            .and_then(|suite| suite.suite().as_str())
        {
            // OpenSSL names TLS 1.3 suites by their IANA names, which Rustls prefixes.
            Some(name) => {
                owned = name.replacen("TLS13_", "TLS_", 1);
                owned.as_bytes()
            }
            None => return -1,
        },
        MAL_TLS_INFO_SERVER_NAME => match connection {
            Connection::Server(server) => match server.server_name() {
                Some(name) => name.as_bytes(),
                None => return -1,
            },
            Connection::Client(_) => return -1,
        },
        MAL_TLS_INFO_FAILURE => match unsafe { &*handle }.failure {
            Some(reason) => reason.as_bytes(),
            None => return -1,
        },
        MAL_TLS_INFO_PEER_CERTIFIED => match unsafe { &*handle }.authorization_error() {
            None if connection.peer_certificates().is_some_and(|chain| !chain.is_empty()) => b"1",
            _ => return -1,
        },
        MAL_TLS_INFO_AUTHORIZATION_ERROR => match unsafe { &*handle }.authorization_error() {
            Some(code) => code.as_bytes(),
            None => return -1,
        },
        _ => return -1,
    };
    let Some(output) = (unsafe { output(output_pointer, output_len) }) else {
        return -1;
    };
    let length = value.len().min(output.len());
    output[..length].copy_from_slice(&value[..length]);
    value.len() as isize
}

#[no_mangle]
/// # Safety
/// A non-null handle must remain valid for the duration of the call.
pub unsafe extern "C" fn mal_tls_client_config_id(handle: *const MalTlsClient) -> u64 {
    if handle.is_null() {
        0
    } else {
        unsafe { (*handle).config_id }
    }
}

#[no_mangle]
/// # Safety
/// Both handles must point to live TLS connections.
pub unsafe extern "C" fn mal_tls_client_can_reuse(a: &MalTlsClient, b: &MalTlsClient) -> i32 {
    i32::from(a.config_id != 0 && a.config_id == b.config_id && a.client_name == b.client_name)
}

#[no_mangle]
/// # Safety
/// `config` must point to a live client policy and `client` to a live TLS connection.
pub unsafe extern "C" fn mal_tls_client_config_reuses(config: &MalTlsClientConfig, client: &MalTlsClient) -> i32 {
    i32::from(
        config.policy.id != 0
            && config.policy.id == client.config_id
            && client.client_name.as_ref() == Some(&config.server_name),
    )
}

#[no_mangle]
/// # Safety
/// A non-null handle must remain valid for the duration of the call.
pub unsafe extern "C" fn mal_tls_client_has_pending_input(handle: *const MalTlsClient) -> i32 {
    if handle.is_null() {
        return 0;
    }
    let client = unsafe { &*handle };
    i32::from(client.record_header_length != 0 || client.record_remaining != 0)
}

#[no_mangle]
/// # Safety
/// `handle` and `consumed` must be valid and uniquely borrowed; input is valid
/// for `input_len` bytes and must not overlap either output.
pub unsafe extern "C" fn mal_tls_client_read_ciphertext(
    handle: *mut MalTlsClient,
    input_pointer: *const u8,
    input_len: usize,
    consumed: *mut usize,
) -> i32 {
    if handle.is_null() || consumed.is_null() {
        return MAL_TLS_STATUS_INVALID_ARGUMENT;
    }
    unsafe { *consumed = 0 };
    let Some(input) = (unsafe { input(input_pointer, input_len) }) else {
        return MAL_TLS_STATUS_INVALID_ARGUMENT;
    };
    let client = unsafe { &mut *handle };
    let first = !client.seen_ciphertext && !input.is_empty();
    client.seen_ciphertext |= !input.is_empty();
    let mut cursor = Cursor::new(input);
    // Rustls takes at most 4 KiB per read_tls, a quarter of a full record. An established
    // session keeps feeding it until a record's plaintext is ready, so the caller drains
    // once per record instead of after every 4 KiB. A handshake stops after each step,
    // because its caller acts on every state change.
    loop {
        let start = cursor.position() as usize;
        if client.connection.read_tls(&mut cursor).is_err() {
            return MAL_TLS_STATUS_ERROR;
        }
        let end = cursor.position() as usize;
        client.consumed_ciphertext(&input[start..end]);
        unsafe { *consumed = end };
        match client.connection.process_new_packets() {
            Ok(state) => {
                client.peer_closed = state.peer_has_closed();
                if client.peer_closed
                    || state.plaintext_bytes_to_read() > 0
                    || end == start
                    || end == input.len()
                    || client.connection.is_handshaking()
                {
                    return i32::try_from(state.plaintext_bytes_to_read()).unwrap_or(MAL_TLS_STATUS_ERROR);
                }
            }
            Err(error) => {
                client.failure = failure_reason(&error, first.then_some(input));
                client.rejected = REJECTED.take();
                if matches!(error, rustls::Error::InvalidCertificate(
                    rustls::CertificateError::NotValidForName | rustls::CertificateError::NotValidForNameContext { .. }
                )) {
                    return MAL_TLS_STATUS_NAME_MISMATCH;
                }
                return MAL_TLS_STATUS_ERROR;
            }
        }
    }
}

// OpenSSL's reason strings, which Node turns into `ERR_SSL_*` codes, for the failures
// whose cause rustls reports unambiguously.
fn failure_reason(error: &rustls::Error, first_input: Option<&[u8]>) -> Option<&'static str> {
    use rustls::{AlertDescription, Error, InvalidMessage};
    match error {
        // tls_validate_record_header recognizes exactly these four request prefixes.
        Error::InvalidMessage(InvalidMessage::InvalidContentType) => first_input
            .filter(|bytes| {
                [b"GET ", b"POST", b"HEAD", b"PUT "]
                    .iter()
                    .any(|prefix| bytes.starts_with(*prefix))
            })
            .map(|_| "http request"),
        Error::AlertReceived(AlertDescription::UnknownCA) => Some("tlsv1 alert unknown ca"),
        Error::AlertReceived(AlertDescription::HandshakeFailure) => Some("ssl/tls alert handshake failure"),
        Error::AlertReceived(AlertDescription::ProtocolVersion) => Some("tlsv1 alert protocol version"),
        Error::NoCertificatesPresented => Some("peer did not return a certificate"),
        _ => None,
    }
}

#[no_mangle]
/// # Safety
/// `handle` and `consumed` must be valid and uniquely borrowed; input is valid
/// for `input_len` bytes and must not overlap either output.
pub unsafe extern "C" fn mal_tls_client_write_plaintext(
    handle: *mut MalTlsClient,
    input_pointer: *const u8,
    input_len: usize,
    consumed: *mut usize,
) -> i32 {
    if handle.is_null() || consumed.is_null() {
        return MAL_TLS_STATUS_INVALID_ARGUMENT;
    }
    unsafe { *consumed = 0 };
    let Some(input) = (unsafe { input(input_pointer, input_len) }) else {
        return MAL_TLS_STATUS_INVALID_ARGUMENT;
    };
    match unsafe { &mut *handle }.connection.writer().write(input) {
        Ok(count) => {
            unsafe { *consumed = count };
            MAL_TLS_STATUS_OK
        }
        Err(_) => MAL_TLS_STATUS_ERROR,
    }
}

#[no_mangle]
/// # Safety
/// `handle` and `produced` must be valid and uniquely borrowed; output is valid
/// for `output_len` bytes and must not overlap either pointer.
pub unsafe extern "C" fn mal_tls_client_read_plaintext(
    handle: *mut MalTlsClient,
    output_pointer: *mut u8,
    output_len: usize,
    produced: *mut usize,
) -> i32 {
    if handle.is_null() || produced.is_null() {
        return MAL_TLS_STATUS_INVALID_ARGUMENT;
    }
    unsafe { *produced = 0 };
    let Some(output) = (unsafe { output(output_pointer, output_len) }) else {
        return MAL_TLS_STATUS_INVALID_ARGUMENT;
    };
    match unsafe { &mut *handle }.connection.reader().read(output) {
        Ok(count) => {
            unsafe { *produced = count };
            MAL_TLS_STATUS_OK
        }
        Err(error) if error.kind() == io::ErrorKind::WouldBlock => MAL_TLS_STATUS_OK,
        Err(_) => MAL_TLS_STATUS_ERROR,
    }
}

#[no_mangle]
/// # Safety
/// `handle` and `produced` must be valid and uniquely borrowed; output is valid
/// for `output_len` bytes and must not overlap either pointer.
pub unsafe extern "C" fn mal_tls_client_write_ciphertext(
    handle: *mut MalTlsClient,
    output_pointer: *mut u8,
    output_len: usize,
    produced: *mut usize,
) -> i32 {
    if handle.is_null() || produced.is_null() {
        return MAL_TLS_STATUS_INVALID_ARGUMENT;
    }
    unsafe { *produced = 0 };
    let Some(output) = (unsafe { output(output_pointer, output_len) }) else {
        return MAL_TLS_STATUS_INVALID_ARGUMENT;
    };
    let mut writer = BoundedWriter {
        output,
        produced: 0,
    };
    match unsafe { &mut *handle }.connection.write_tls(&mut writer) {
        Ok(_) => {
            unsafe { *produced = writer.produced };
            MAL_TLS_STATUS_OK
        }
        Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
            unsafe { *produced = writer.produced };
            MAL_TLS_STATUS_OK
        }
        Err(_) => MAL_TLS_STATUS_ERROR,
    }
}

/// Writes `count` slices the way writev(2) does: the bytes taken, or -1 on failure.
pub type MalTlsSink =
    unsafe extern "C" fn(context: *mut core::ffi::c_void, slices: *const core::ffi::c_void, count: i32) -> isize;

struct SinkWriter {
    sink: MalTlsSink,
    context: *mut core::ffi::c_void,
}

impl Write for SinkWriter {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        self.write_vectored(&[io::IoSlice::new(bytes)])
    }

    // `IoSlice` is ABI compatible with the platform's `iovec`, so the queued records reach
    // the sink without a copy.
    fn write_vectored(&mut self, slices: &[io::IoSlice<'_>]) -> io::Result<usize> {
        let count = i32::try_from(slices.len()).unwrap_or(i32::MAX);
        let written = unsafe { (self.sink)(self.context, slices.as_ptr().cast(), count) };
        usize::try_from(written).map_err(|_| io::Error::other("TLS sink failed"))
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

#[no_mangle]
/// # Safety
/// `handle` and `sent` must be valid and uniquely borrowed, and `sink` safe to call with
/// `context` for the duration of the call.
pub unsafe extern "C" fn mal_tls_client_send_ciphertext(
    handle: *mut MalTlsClient,
    sink: Option<MalTlsSink>,
    context: *mut core::ffi::c_void,
    sent: *mut usize,
) -> i32 {
    let Some(sink) = sink else {
        return MAL_TLS_STATUS_INVALID_ARGUMENT;
    };
    if handle.is_null() || sent.is_null() {
        return MAL_TLS_STATUS_INVALID_ARGUMENT;
    }
    unsafe { *sent = 0 };
    match unsafe { &mut *handle }.connection.write_tls(&mut SinkWriter { sink, context }) {
        Ok(count) => {
            unsafe { *sent = count };
            MAL_TLS_STATUS_OK
        }
        Err(_) => MAL_TLS_STATUS_ERROR,
    }
}

#[no_mangle]
/// # Safety
/// `handle` points to a live TLS client handle exclusively borrowed for this call.
pub unsafe extern "C" fn mal_tls_client_send_close_notify(handle: *mut MalTlsClient) {
    unsafe { &mut *handle }.connection.send_close_notify();
}

#[no_mangle]
/// # Safety
/// `handle` is null or a live TLS client handle borrowed for this call.
pub unsafe extern "C" fn mal_tls_client_peer_closed(handle: *const MalTlsClient) -> i32 {
    if handle.is_null() {
        return 0;
    }
    i32::from(unsafe { &*handle }.peer_closed)
}

#[no_mangle]
/// # Safety
/// A non-null handle must point to a live `MalTlsClient`.
pub unsafe extern "C" fn mal_tls_client_is_handshaking(handle: *const MalTlsClient) -> i32 {
    if handle.is_null() {
        -1
    } else {
        unsafe { &*handle }.connection.is_handshaking() as i32
    }
}

#[no_mangle]
/// # Safety
/// A non-null handle must point to a live `MalTlsClient`.
pub unsafe extern "C" fn mal_tls_client_wants_write(handle: *const MalTlsClient) -> i32 {
    if handle.is_null() {
        -1
    } else {
        unsafe { &*handle }.connection.wants_write() as i32
    }
}

#[no_mangle]
/// # Safety
/// `handle` is null or a writable slot containing an owned live client session or null.
pub unsafe extern "C" fn mal_tls_client_free(handle: *mut *mut MalTlsClient) {
    if handle.is_null() {
        return;
    }
    let pointer = unsafe { *handle };
    unsafe { *handle = core::ptr::null_mut() };
    if !pointer.is_null() {
        drop(unsafe { Box::from_raw(pointer) });
    }
}

#[no_mangle]
/// # Safety
/// `handle` must be live; `output` is valid for `output_len` bytes. Returns the
/// indexed peer certificate's DER length, or -1 at the end of the transmitted chain.
pub unsafe extern "C" fn mal_tls_session_peer_certificate(
    handle: *const MalTlsClient,
    index: usize,
    issuer_index: *mut usize,
    output_pointer: *mut u8,
    output_len: usize,
) -> isize {
    let Some(handle) = (unsafe { handle.as_ref() }) else {
        return -1;
    };
    let chain = handle.connection.peer_certificates().unwrap_or(&[]);
    let Some(certificate) = chain.get(index) else {
        return -1;
    };
    if !issuer_index.is_null() {
        let issuer = if self_signed(certificate) {
            index
        } else {
            // TLS chains run from leaf to issuer. A peer can also send unrelated certificates.
            let issued_by_next = chain.get(index + 1).and_then(|next| {
                Some(crate::x509::parse(certificate)?.issuer_tlv == crate::x509::parse(next)?.subject_tlv)
            });
            if issued_by_next == Some(true) { index + 1 } else { usize::MAX }
        };
        unsafe { *issuer_index = issuer };
    }
    if let Some(output) = unsafe { output(output_pointer, output_len) } {
        let length = certificate.len().min(output.len());
        output[..length].copy_from_slice(&certificate[..length]);
    }
    certificate.len() as isize
}

// Node exports an RSA public key as SubjectPublicKeyInfo and an EC key as its encoded point.
fn peer_public_key(certificate: &[u8]) -> Option<&[u8]> {
    use crate::x509::{der, parse};
    let spki = parse(certificate)?.spki_tlv;
    let (0x30, body, _) = der(spki)? else { return None };
    let (0x30, algorithm, rest) = der(body)? else { return None };
    let (0x06, oid, _) = der(algorithm)? else { return None };
    match oid {
        [0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01] => Some(spki),
        [0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01] => {
            let (0x03, [0, point @ ..], _) = der(rest)? else { return None };
            Some(point)
        }
        _ => None,
    }
}

#[no_mangle]
/// # Safety
/// `der` is valid for `der_len` bytes and `output` for `output_len`. Returns the full
/// record length (see `describe_certificate`), or -1 for malformed DER.
pub unsafe extern "C" fn mal_tls_x509_describe(
    der_pointer: *const u8,
    der_len: usize,
    output_pointer: *mut u8,
    output_len: usize,
) -> isize {
    let Some(certificate) = (unsafe { input(der_pointer, der_len) }) else {
        return -1;
    };
    let Some(mut records) = describe_certificate(certificate) else {
        return -1;
    };
    if let Some(key) = peer_public_key(certificate) {
        crate::x509::push_record(&mut records, b'B', b"pubkey", key);
    }
    if let Some(output) = unsafe { output(output_pointer, output_len) } {
        let length = records.len().min(output.len());
        output[..length].copy_from_slice(&records[..length]);
    }
    records.len() as isize
}

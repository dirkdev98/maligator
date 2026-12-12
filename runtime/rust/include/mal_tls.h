/* Flat bounded-buffer TLS session ABI for both roles. The opaque handle retains Rustls state but
 * never pointers supplied by C. Available with Cargo feature `node-tls`. */
#pragma once

#include <stddef.h>
#include <stdint.h>

#include "mal_x509_records.h"

#ifdef __cplusplus
extern "C" {
#endif

#define MAL_TLS_STATUS_OK 0
#define MAL_TLS_STATUS_INVALID_ARGUMENT -1
#define MAL_TLS_STATUS_ERROR -2
#define MAL_TLS_STATUS_BAD_CERT -3
#define MAL_TLS_STATUS_BAD_KEY -4
#define MAL_TLS_STATUS_KEY_MISMATCH -5
#define MAL_TLS_STATUS_BAD_CA -6
#define MAL_TLS_STATUS_NAME_MISMATCH -7
/* PKCS#12 failures, each one OpenSSL reason Node reports. */
#define MAL_TLS_STATUS_PFX_TRUNCATED -8
#define MAL_TLS_STATUS_PFX_MALFORMED -9
#define MAL_TLS_STATUS_PFX_MAC -10
#define MAL_TLS_STATUS_PFX_UNSUPPORTED -11
#define MAL_TLS_STATUS_PFX_DECRYPT -12
#define MAL_TLS_STATUS_PFX_NO_KEY -13
#define MAL_TLS_STATUS_PFX_NO_CERT -14
/* Negotiation options rustls cannot satisfy, each one OpenSSL failure Node reports. */
#define MAL_TLS_STATUS_NO_CIPHER_MATCH -15
#define MAL_TLS_STATUS_BAD_CURVE -16
#define MAL_TLS_STATUS_BAD_SIGALGS -17
#define MAL_TLS_STATUS_NO_PROTOCOLS -18

#define MAL_TLS_INFO_ALPN 0
#define MAL_TLS_INFO_PROTOCOL 1
#define MAL_TLS_INFO_CIPHER 2
#define MAL_TLS_INFO_SERVER_NAME 3
#define MAL_TLS_INFO_PEER_CERTIFIED 4
/* OpenSSL's reason text for the failure that ended the session, when one corresponds. */
#define MAL_TLS_INFO_FAILURE 5
/* The OpenSSL verify code for a peer certificate that ended the handshake or was admitted
 * unverified (rejectUnauthorized: false). */
#define MAL_TLS_INFO_AUTHORIZATION_ERROR 6
/* The IANA name of the negotiated suite; MAL_TLS_INFO_CIPHER is its OpenSSL name. */
#define MAL_TLS_INFO_CIPHER_STANDARD 7
/* "name:bits" of the negotiated key exchange group, as getEphemeralKeyInfo reports it. */
#define MAL_TLS_INFO_KX_GROUP 8

/* Node's negotiation options. Versions use OpenSSL's numbering (0x0303 is TLS 1.2) and zero
 * leaves a bound open. `ciphers` is an OpenSSL cipher string, where `TLS_` names select TLS 1.3
 * suites; `groups` is an `ecdhCurve` list and `sigalgs` a signature algorithm list, or null for
 * the default. `honor_cipher_order` is 0 or 1, or -1 for the server default (server order).
 * A null policy selects every default. */
typedef struct MalTlsPolicy {
    uint16_t min_version;
    uint16_t max_version;
    const uint8_t *ciphers;
    size_t ciphers_len;
    const uint8_t *groups;
    size_t groups_len;
    const uint8_t *sigalgs;
    size_t sigalgs_len;
    int32_t honor_cipher_order;
} MalTlsPolicy;

typedef struct MalTlsClient MalTlsClient;
typedef struct MalTlsTicket MalTlsTicket;
typedef struct MalTlsClientConfig MalTlsClientConfig;
typedef struct MalTlsServerConfig MalTlsServerConfig;
typedef struct MalTlsAcceptor MalTlsAcceptor;

/* A missing cert or key yields a context whose handshakes fail, as Node's does.
 * `alpn_wire` is the length-prefixed ALPN list in server preference order. */
int32_t mal_tls_server_config_create(
    const uint8_t *cert_pem, size_t cert_pem_len,
    const uint8_t *key_pem, size_t key_pem_len,
    const uint8_t *ca_pem, size_t ca_pem_len,
    const uint8_t *alpn_wire, size_t alpn_wire_len,
    int32_t request_cert, int32_t reject_unauthorized, const MalTlsPolicy *policy,
    MalTlsServerConfig **out_config);
/* MAL_TLS_STATUS_OK, or the failure creating a configuration under `policy` would report.
 * Bad lists come before MAL_TLS_STATUS_NO_PROTOCOLS, which Node reports at handshake time. */
int32_t mal_tls_policy_check(const MalTlsPolicy *policy);
void mal_tls_server_config_free(MalTlsServerConfig **config);
/* The session shares the client handle's record I/O entry points. */
int32_t mal_tls_server_create(
    const MalTlsServerConfig *config, MalTlsClient **out_handle);
/* Reads a ClientHello before a configuration is chosen, as `SNICallback` requires. */
int32_t mal_tls_acceptor_create(MalTlsAcceptor **out);
int32_t mal_tls_acceptor_read(MalTlsAcceptor *handle, const uint8_t *input, size_t input_len);
/* The server name's length, -1 when the ClientHello has none, or -2 before it is complete. */
intptr_t mal_tls_acceptor_server_name(
    const MalTlsAcceptor *handle, uint8_t *output, size_t output_len);
/* Continues the handshake under `config`; the acceptor stays owned by the caller. */
int32_t mal_tls_acceptor_accept(
    MalTlsAcceptor *handle, const MalTlsServerConfig *config, MalTlsClient **out_handle);
void mal_tls_acceptor_free(MalTlsAcceptor **handle);
/* Returns the full value length (copying at most `output_len`), or -1 if absent. */
intptr_t mal_tls_session_info(
    const MalTlsClient *handle, int32_t kind, uint8_t *output, size_t output_len);

/* Indexed DER from the transmitted chain. Returns -1 at its end; optional issuer_index is SIZE_MAX without an issuer. */
intptr_t mal_tls_session_peer_certificate(
    const MalTlsClient *handle, size_t index, size_t *issuer_index, uint8_t *output, size_t output_len);
/* Decodes a PKCS#12 file into the PKCS#8 key PEM followed by the certificate chain PEM, leaf
 * first, and stores the key's length in `out_key_len`. Returns the full length, writing
 * nothing when it exceeds `output_len`, or a negative MAL_TLS_STATUS_* failure. An empty
 * passphrase also tries the absent password, as OpenSSL does. */
intptr_t mal_tls_pfx_decode(
    const uint8_t *pfx, size_t pfx_len, const uint8_t *passphrase, size_t passphrase_len,
    uint8_t *output, size_t output_len, size_t *out_key_len);
/* MalX509Record records (S subject, I issuer, F string, B Buffer) describing a DER certificate the way
 * Node's getPeerCertificate does; returns the full length or -1 for malformed DER. */
intptr_t mal_tls_x509_describe(
    const uint8_t *der, size_t der_len, uint8_t *output, size_t output_len);
int32_t mal_tls_client_create(
    const uint8_t *server_name, size_t server_name_len,
    const uint8_t *ca_pem, size_t ca_pem_len,
    const uint8_t *alpn_wire, size_t alpn_wire_len,
    const uint8_t *cert_pem, size_t cert_pem_len,
    const uint8_t *key_pem, size_t key_pem_len,
    int32_t insecure, MalTlsClient **out_handle);
/* A policy can create independent attempts before DNS or transport I/O.
 * `alpn_wire` is the length-prefixed ALPN list in client preference order. */
int32_t mal_tls_client_config_create(
    const uint8_t *server_name, size_t server_name_len,
    const uint8_t *ca_pem, size_t ca_pem_len,
    const uint8_t *alpn_wire, size_t alpn_wire_len,
    const uint8_t *cert_pem, size_t cert_pem_len,
    const uint8_t *key_pem, size_t key_pem_len,
    int32_t insecure, int32_t enable_sni, int32_t node_identity, int32_t agent_sessions,
    const MalTlsPolicy *policy, const MalTlsTicket *previous, MalTlsClientConfig **out_config);
int32_t mal_tls_client_from_config(const MalTlsClientConfig *config, MalTlsClient **out_handle);
/* Each issued ticket is owned by its caller. The config borrows previous for one call. */
const MalTlsTicket *mal_tls_client_next_ticket(const MalTlsClient *client);
void mal_tls_ticket_free(const MalTlsTicket *ticket);
/* Node's session Buffers. Export consumes an owned ticket into a bounded process registry and
 * writes its token (at most 16 bytes), returning the length or -1. Import returns an owned
 * reference to the ticket a token names, or null for unknown or evicted bytes. */
intptr_t mal_tls_ticket_export(const MalTlsTicket *ticket, uint8_t *output, size_t output_len);
const MalTlsTicket *mal_tls_ticket_import(const uint8_t *token, size_t token_len);
int32_t mal_tls_session_reused(const MalTlsClient *client);
void mal_tls_client_config_free(MalTlsClientConfig **config);
/* Returns the plaintext bytes ready to read after consuming the input prefix, or a negative status. */
int32_t mal_tls_client_read_ciphertext(
    MalTlsClient *handle, const uint8_t *input, size_t input_len,
    size_t *consumed);
int32_t mal_tls_client_write_plaintext(
    MalTlsClient *handle, const uint8_t *input, size_t input_len,
    size_t *consumed);
int32_t mal_tls_client_read_plaintext(
    MalTlsClient *handle, uint8_t *output, size_t output_len,
    size_t *produced);
int32_t mal_tls_client_write_ciphertext(
    MalTlsClient *handle, uint8_t *output, size_t output_len,
    size_t *produced);
/* Writes `count` slices the way writev(2) does, returning the bytes taken or -1. */
struct iovec;
typedef intptr_t (*MalTlsSink)(void *context, const struct iovec *slices, int32_t count);
/* Hands the queued records to `sink` in one call, without copying them, and stores the
 * bytes it took in `sent`. Rustls keeps what the sink left for the next call. Returns
 * MAL_TLS_STATUS_ERROR when the sink fails, whose context then holds the reason. */
int32_t mal_tls_client_send_ciphertext(
    MalTlsClient *handle, MalTlsSink sink, void *context, size_t *sent);
/* Queues a close_notify after the last plaintext write. Flush it before shutting down TCP writes. */
void mal_tls_client_send_close_notify(MalTlsClient *handle);
int32_t mal_tls_client_peer_closed(const MalTlsClient *handle);
/* Equal nonzero identities denote the same verified trust and ALPN policy. */
uint64_t mal_tls_client_config_id(const MalTlsClient *handle);
/* An idle connection must match both the authenticated name and the handshake policy. */
int32_t mal_tls_client_can_reuse(const MalTlsClient *a, const MalTlsClient *b);
/* mal_tls_client_can_reuse for the session `config` would create. Matching before creating it spares
 * an exchange that reuses an idle connection the key share of a ClientHello it never sends. */
int32_t mal_tls_client_config_reuses(const MalTlsClientConfig *config, const MalTlsClient *client);
int32_t mal_tls_client_has_pending_input(const MalTlsClient *handle);
int32_t mal_tls_client_is_handshaking(const MalTlsClient *handle);
int32_t mal_tls_client_wants_write(const MalTlsClient *handle);
void mal_tls_client_free(MalTlsClient **handle);

#ifdef __cplusplus
}
#endif

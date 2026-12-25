#pragma once

#include "./defaults.h"
#include "host_task.h"
#include "net.h"
#include "net_transfer.h"

#include <sys/socket.h>

typedef struct MalHost MalHost;
typedef struct MalTlsClient MalTlsClient;
typedef struct MalTlsClientConfig MalTlsClientConfig;
typedef struct MalTlsServerConfig MalTlsServerConfig;

typedef enum MalTcpProgressKind {
    MAL_TCP_CONNECTED = 1,
    MAL_TCP_SECURE_CONNECTED,
    MAL_TCP_DATA,
    MAL_TCP_WRITE_COMPLETE,
    MAL_TCP_READ_END,
    /* A listener accepted a connection, now live on `accepted` with reads paused. */
    MAL_TCP_ACCEPTED,
    /* A ClientHello awaits mal_tcp_tls_select; `bytes` holds its server name, null when absent. */
    MAL_TCP_TLS_CLIENT_HELLO,
    MAL_TCP_WRITE_SHUTDOWN,
} MalTcpProgressKind;

typedef struct MalTcpProgress {
    MalTcpProgressKind kind;
    byte *bytes;
    usize length;
    u64 write_token;
    bool decrypted;
    MalHostHandle accepted;
} MalTcpProgress;

typedef struct MalTcpTerminal {
    int error;
    /* The connect or handshake deadline set on the connection ended it. */
    bool deadline_expired;
    /* A write to the connected socket failed, rather than a read. */
    bool write_failed;
    /* OpenSSL's reason text for an EPROTO TLS failure with a known cause, else empty. */
    char tls_failure[48];
} MalTcpTerminal;

void mal_tcp_progress_free(void *data);
void mal_tcp_terminal_free(void *data);

bool mal_tcp_connect_start(
    MalHost *host, const char *numeric_host, u16 port,
    MalHostHandle *operation);
bool mal_tcp_connect_address_start(
    MalHost *host, const struct sockaddr *address, socklen_t length,
    MalHostHandle *operation);
/* The borrowed policy creates a fresh session before transport I/O can begin. */
bool mal_tcp_connect_tls_address_start(
    MalHost *host, const struct sockaddr *address, socklen_t length,
    const MalTlsClientConfig *config, MalHostHandle *operation);
/* Only bounds the TCP handshake. A completed connect or cancellation disarms it. */
void mal_tcp_set_connect_deadline(MalHost *host, MalHostHandle operation, u32 timeout_ms);
/* Ends a TLS connection with ETIMEDOUT unless its handshake completes within `timeout_ms`
 * from now. The deadline is absolute, so a peer trickling handshake bytes cannot extend it,
 * and it keeps no event loop alive on its own. */
void mal_tcp_set_handshake_deadline(MalHost *host, MalHostHandle operation, u32 timeout_ms);
/* False once the operation ended, also while its terminal is still queued. */
bool mal_tcp_is_open(MalHost *host, MalHostHandle operation);
/* The connection's descriptor, still owned by it, or -1. */
int mal_tcp_descriptor(MalHost *host, MalHostHandle operation);
/* Protocols with bounded whole-frame writes can select their own queue budget. */
void mal_tcp_set_write_limit(MalHost *host, MalHostHandle operation, usize limit);
/* Takes ownership on success. With a flushed output, a synchronous write leaves
 * completion scheduling to the caller. A zero-length TLS write waits for the ciphertext
 * from a preceding try_write. Pending writes publish MAL_TCP_WRITE_COMPLETE. */
bool mal_tcp_write_owned(MalHost *host, MalHostHandle operation, byte *bytes, usize length,
    u64 token, bool *flushed);
/* Sends from a borrowed view on an idle transport. TLS returns the plaintext sealed,
 * including records still waiting on the kernel. */
usize mal_tcp_try_write(MalHost *host, MalHostHandle operation, const byte *bytes, usize length);
typedef enum MalTcpWriteShutdown {
    MAL_TCP_SHUTDOWN_FAILED,
    MAL_TCP_SHUTDOWN_COMPLETE,
    MAL_TCP_SHUTDOWN_PENDING,
} MalTcpWriteShutdown;
/* A pending shutdown publishes MAL_TCP_WRITE_SHUTDOWN after its last record flushes. */
MalTcpWriteShutdown mal_tcp_shutdown_write(MalHost *host, MalHostHandle operation);
/* A stream consumer handles peer FIN and owns the final close after both halves end. */
void mal_tcp_report_read_end(MalHost *host, MalHostHandle operation);
bool mal_tcp_read_pause(MalHost *host, MalHostHandle operation);
bool mal_tcp_read_resume(MalHost *host, MalHostHandle operation);
void mal_tcp_set_referenced(MalHost *host, MalHostHandle operation, bool referenced);
bool mal_tcp_set_keep_alive(
    MalHost *host, MalHostHandle operation, MalNetKeepAlive options);
bool mal_tcp_set_no_delay(MalHost *host, MalHostHandle operation, bool enabled);
/* Makes each plain read reach the reader as a copy of its own size, read through a buffer that stays
 * warm. Suits a reader that keeps small slices of each chunk alive long after parsing it. */
bool mal_tcp_set_copy_reads(MalHost *host, MalHostHandle operation, bool enabled);
typedef struct MalTlsClientOptions {
    /* A client certificate is presented only with both halves configured. */
    const byte *cert_pem;
    usize cert_pem_length;
    const byte *key_pem;
    usize key_pem_length;
    bool omit_sni;
    bool node_identity;
    bool agent_sessions;
    const struct MalTlsTicket *previous;
    /* Null negotiates every default. */
    const struct MalTlsPolicy *policy;
} MalTlsClientOptions;

/* Caller owns the system and NODE_EXTRA_CA_CERTS bundle. */
int mal_tcp_tls_default_roots(byte **out, usize *length);
/* Borrowed until the connection closes. */
const MalTlsClient *mal_tcp_tls_session(MalHost *host, MalHostHandle operation);
void mal_tcp_tls_verified(MalHost *host, MalHostHandle operation);
/* Reads the ClientHello first and reports it, so the caller picks the config by server name. */
bool mal_tcp_start_tls_server_sni(MalHost *host, MalHostHandle operation);
/* Continues a reported ClientHello under `config`; false ends the connection with EPROTO. */
bool mal_tcp_tls_select(MalHost *host, MalHostHandle operation, const MalTlsServerConfig *config);
/* Prepare the TLS record layer while pre-upgrade writes finish on the raw stream. */
bool mal_tcp_wrap_tls(MalHost *host, MalHostHandle operation, const MalTlsClientConfig *client,
    const MalTlsServerConfig *server);
bool mal_tcp_activate_tls(MalHost *host, MalHostHandle operation);
void mal_tcp_tls_feed_owned(MalHost *host, MalHostHandle operation, byte *bytes, usize length);
bool mal_tcp_start_tls(
    MalHost *host, MalHostHandle operation,
    const byte *server_name, usize server_name_length,
    const byte *ca_pem, usize ca_pem_length,
    const byte *alpn, usize alpn_length, const MalTlsClientOptions *tls_options, bool insecure);
/* Starts the server role on an accepted connection; the session borrows `config`. */
bool mal_tcp_start_tls_server(
    MalHost *host, MalHostHandle operation, const MalTlsServerConfig *config);
/* mal_tls_session_info for the connection's session, or -1 without one. */
i64 mal_tcp_tls_info(
    MalHost *host, MalHostHandle operation, int kind, byte *output, usize output_length);
/* Continues a connection another protocol owned, with reads paused until mal_tcp_read_resume.
 * Takes the descriptor and everything the transport needs, and leaves `head` to the caller.
 * False closes the connection; mal_net_transfer_drop frees what is left either way. */
bool mal_tcp_adopt(MalHost *host, MalNetTransfer *transfer, MalHostHandle *operation);
/* The same for an established TLS session, whose handshake is not reported again. */
bool mal_tcp_adopt_tls(MalHost *host, MalNetTransfer *transfer, MalHostHandle *operation);
bool mal_tcp_cancel(MalHost *host, MalHostHandle operation);
/* Cancel like mal_tcp_cancel, but abort an open connection with an RST. */
bool mal_tcp_reset(MalHost *host, MalHostHandle operation);

/* Listening sockets: 0 or the bind/listen errno. Accepts arrive as MAL_TCP_ACCEPTED
 * progress on `operation`; close completes it with an OK terminal. */
int mal_tcp_listen_start(
    MalHost *host, const struct sockaddr *address, socklen_t length, int backlog, bool ipv6_only,
    MalHostHandle *operation);
bool mal_tcp_listen_endpoint(MalHost *host, MalHostHandle operation, MalNetEndpoint *out);
bool mal_tcp_listen_pause(MalHost *host, MalHostHandle operation, bool paused);
/* An unreferenced listener accepts connections but does not keep the event loop alive. */
bool mal_tcp_listen_set_referenced(MalHost *host, MalHostHandle operation, bool referenced);
bool mal_tcp_listen_close(MalHost *host, MalHostHandle operation);
bool mal_tcp_connection_endpoints(
    MalHost *host, MalHostHandle operation, MalNetEndpoint *local, MalNetEndpoint *remote);

/* An explicit CA replaces defaults; otherwise use host roots plus NODE_EXTRA_CA_CERTS. */
int mal_tcp_tls_create_client_config(
    const byte *server_name, usize server_name_length,
    const byte *ca_pem, usize ca_pem_length,
    const byte *alpn, usize alpn_length, const MalTlsClientOptions *tls_options, bool insecure,
    MalTlsClientConfig **out);
int mal_tcp_tls_create_client(
    const byte *server_name, usize server_name_length,
    const byte *ca_pem, usize ca_pem_length,
    const byte *alpn, usize alpn_length, const MalTlsClientOptions *tls_options, bool insecure,
    MalTlsClient **out);

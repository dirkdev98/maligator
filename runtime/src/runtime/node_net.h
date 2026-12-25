#pragma once

#include "vm.h"
#include "node_dns_address.h"
#include "net.h"
#include "net_transfer.h"

void mal_host_install_node_net(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count,
    const MalHostLaunchContext *launch);

typedef struct MalNodeConnectOptions {
    MalValue lookup;
    MalValue family;
    MalValue hints;
    bool multiple;
    u32 timeout_ms;
} MalNodeConnectOptions;

bool mal_node_net_keep_alive_options(MalVm *, const MalValue *, i32 argc, MalNetKeepAlive *);
bool mal_node_net_connect_options(MalVm *vm, MalValue options, bool numeric, MalNodeConnectOptions *out);
void mal_node_net_lookup(MalVm *vm, MalValue host, const MalNodeConnectOptions *options, MalValue callback);
/* Takes one lookup callback result. A socket receives lookup events as records arrive.
 * Returns zero on resolver error, cancellation or a pending JS exception. */
usize mal_node_net_read_addresses(MalVm *vm, MalValue socket, MalValue host, u16 port, bool single,
    const MalValue *args, i32 argc, MalNetAddress **out, MalValue *error);
MalValue mal_node_net_aggregate_error(MalVm *vm, MalValue errors);

bool mal_node_net_drain(MalVm *vm);
/* Whether node:net reads `socket` from a connection it owns, so every chunk the socket
 * pushes is a fresh buffer that nothing writes again. False for a stream some script
 * implements, and for a socket that is not connecting or connected yet. */
bool mal_node_net_reads_transport(MalValue socket);
/* The descriptor of the connection `socket` reads, which the socket keeps owning, or -1. */
int mal_node_net_descriptor(MalValue socket);
/* Stops reading until the program reads `socket` again, for another process that got its
 * descriptor. Nothing for a socket node:net does not read. */
void mal_node_net_stop_reading(MalValue socket);
/* Has node:net deliver each read of `socket` as a copy of its own size, for a consumer that keeps
 * small slices of each chunk; see mal_tcp_set_copy_reads. Nothing for a socket it does not read. */
void mal_node_net_copy_reads(MalValue socket);
/* A connection another protocol opened, for a socket JavaScript already knows. */
typedef struct MalNodeNetAdoption {
    MalNetTransfer *transfer;
    /* The server that accepted it, else undefined. */
    MalValue server;
    /* Called once when the connection has closed, unless null. */
    void (*closed)(void *);
    void *closed_owner;
    /* For a transfer with a TLS session, as mal_node_net_tls_identity takes them. */
    bool tls_server;
    MalValue tls_options;
    MalValue tls_hostname;
    bool tls_sni;
} MalNodeNetAdoption;

/* Makes `socket`, an object with net.Socket's prototype and stream states, the owner of the
 * transferred connection, and starts reading. The transfer's `head` stays with the caller.
 * False, with a pending exception, closes the connection. */
bool mal_node_net_adopt(MalVm *vm, MalValue socket, const MalNodeNetAdoption *from);
void mal_node_net_tls_methods(MalVm *vm, MalObject *prototype);
bool mal_node_net_tls_init_socket(MalVm *vm, MalValue socket, MalValue server, bool release_control);
void mal_node_net_install_tls(MalVm *vm);
typedef struct MalTlsClientOptions MalTlsClientOptions;
typedef struct MalTlsClientConfig MalTlsClientConfig;
/* Consumes the policy, including on failure, and configures TLS before transport I/O. */
MalValue mal_node_net_connect_tls(
    MalVm *vm, MalValue socket, MalValue options, MalTlsClientConfig *config);
/* `sni` says the client sent `hostname` as its server name. */
void mal_node_net_tls_identity(MalValue socket, MalValue options, MalValue hostname, bool sni);
typedef struct MalTlsServerConfig MalTlsServerConfig;
bool mal_node_net_wrap_tls(MalVm *vm, MalValue raw, MalValue socket, const MalTlsClientConfig *client,
    const MalTlsServerConfig *server, bool bare);
/* Rebuilds a listening TLS server's config from its `_sharedCreds`; a server not yet listening
 * reads them at listen. */
bool mal_node_net_server_refresh_tls(MalVm *vm, MalValue server);
typedef struct MalTlsServerConfig MalTlsServerConfig;
/* The most recently added `server._contexts` entry matching `name`, else undefined. */
MalValue mal_node_net_sni_match(MalVm *vm, MalValue server, const byte *name, usize length);
typedef struct MalNodeSniCache MalNodeSniCache;
/* Borrows a config until this listener's next selection. Rustls retains it for accepted connections. */
MalTlsServerConfig *mal_node_net_context_config(
    MalVm *vm, MalValue server, MalValue context, MalNodeSniCache **cache);
void mal_node_sni_cache_free(MalNodeSniCache **cache);
void mal_node_sni_cache_mark(const MalNodeSniCache *cache);
/* EventEmitter and net.Server option setup for an instance of a net.Server subclass. */
bool mal_node_net_server_init(MalVm *vm, MalValue server, MalValue options, MalValue listener);
/* Undefined until node:net is installed. */
MalValue mal_node_net_server_prototype(void);
typedef struct MalTlsServerConfig MalTlsServerConfig;
/* Builds the config a tls.Server or https.Server stored on itself; `*config` stays
 * null for a plain server. False with a pending exception. */
bool mal_node_net_tls_config(
    MalVm *vm, MalValue server, MalTlsServerConfig **config, bool *without_cert);
MalValue mal_node_net_listen_error(MalVm *vm, int error, const char *host, i32 port);

/* Start with the IPv6 wildcard. After a failed attempt, select IPv4 only when
 * the host cannot bind IPv6; a port conflict belongs to the attempted family. */
bool mal_node_net_listen_wildcard(MalNodeNetAddress *address, u16 port, int ipv6_error);
typedef struct MalNodeNetListen {
    MalValue server;
    MalValue id;
    u16 port;
    int backlog;
    bool ipv6_only;
} MalNodeNetListen;

bool mal_node_net_advance_listening_id(MalVm *vm, MalValue server, MalValue *id);
bool mal_node_net_listen_is_current(MalVm *vm, const MalNodeNetListen *listen);
void mal_node_net_throw_already_listening(MalVm *vm);
void mal_node_net_lookup_and_listen(MalVm *vm, MalValue host, const MalNodeNetListen *listen,
    MalNativeFunctionCallback callback);
/* Returns a bindable endpoint only for the current listen. Resolver errors reach the server's listeners. */
bool mal_node_net_read_listen_lookup(MalVm *vm, MalValue callee, const MalValue *args, i32 argc,
    MalNodeNetListen *listen, MalNodeNetAddress *address);
bool mal_node_net_server_uses_sni(MalVm *vm, MalValue server);

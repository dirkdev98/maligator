#pragma once

#include "vm.h"

void mal_host_install_node_tls(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count,
    const MalHostLaunchContext *launch);
/* Stores tls.Server credentials and policy on `server`, which listen turns into a config. */
bool mal_node_tls_server_setup(MalVm *vm, MalValue server, MalValue options);
MalValue mal_node_tls_server_add_context(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee);
MalValue mal_node_tls_server_set_secure_context(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee);

/** Normalize scalar TLS key credentials with Node's optional string passphrase. */
bool mal_node_tls_private_key(MalVm *vm, MalValue options, MalValue *key);

typedef struct MalTlsClient MalTlsClient;
MalValue mal_node_tls_peer_certificate(MalVm *vm, const MalTlsClient *session);
/* Snapshots the effective identity callback and rejection policy on a private options copy. */
bool mal_node_tls_identity_options(MalVm *vm, MalValue options);
/* Sets the socket's authorization state. A truthy result is the error to destroy it with. */
MalValue mal_node_tls_verify_peer(MalVm *vm, const MalTlsClient *session, MalValue socket,
    MalValue options, MalValue hostname, bool verified_identity);

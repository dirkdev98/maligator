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

bool mal_node_tls_throw_credential_error(MalVm *vm, int status);
bool mal_node_tls_pem(MalVm *vm, MalValue value, const char *name, MalValue *out);

/** Normalize scalar TLS key credentials with Node's optional string passphrase. */
bool mal_node_tls_private_key(MalVm *vm, MalValue options, MalValue *key);
/** Replace `cert` and `key` with the PEM of Node's PKCS#12 `pfx` option when it is set.
 * Node loads `pfx` after `cert` and `key`, so its identity wins. Both slots must be rooted. */
bool mal_node_tls_pfx(MalVm *vm, MalValue options, MalValue *cert, MalValue *key);

/* Decodes a context's `_malPolicy` string into a policy that borrows `bytes`. */
struct MalTlsPolicy;
bool mal_node_tls_policy_decode(const byte *bytes, usize length, struct MalTlsPolicy *policy);
/* Validates a client's negotiation options (`minVersion`, `ciphers`, ...) and stores them in
 * `out` as the string `mal_node_tls_policy_decode` reads. */
bool mal_node_tls_policy_options(MalVm *vm, MalValue options, MalValue *out);

typedef struct MalTlsClient MalTlsClient;
MalValue mal_node_tls_peer_certificate(MalVm *vm, const MalTlsClient *session, bool detailed);
void mal_node_tls_server_verdict(MalVm *vm, MalValue socket, const MalTlsClient *session);
/* Snapshots the effective identity callback and rejection policy on a private options copy. */
bool mal_node_tls_identity_options(MalVm *vm, MalValue options);
/* Sets the socket's authorization state. A truthy result is the error to destroy it with. */
MalValue mal_node_tls_verify_peer(MalVm *vm, const MalTlsClient *session, MalValue socket,
    MalValue options, MalValue hostname, bool verified_identity);

#pragma once

#include "vm.h"
#include "node_net.h"
#include "http_client.h"

/* Express-compatible node:http surface backed by the host HTTP listener. */
void mal_host_install_node_http(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count,
    const MalHostLaunchContext *launch);
void mal_host_install_node_http_without_websocket(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count, const MalHostLaunchContext *launch);
void mal_host_install_node_http_server(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count, const MalHostLaunchContext *launch);

/* Keeps the JS resolver and its result on the VM side of the host operation. */
MalValue mal_node_http_lookup(MalVm *vm, const char *hostname, u16 port, MalHostHandle operation,
    const MalNodeConnectOptions *options);
MalValue mal_node_http_lookup_error(MalValue callback);
MalValue mal_node_http_connect_error(MalVm *vm, const MalHttpClientResult *result);

bool mal_node_http_default_factory(MalValue factory, bool secure);
void mal_node_http_install_connection_factory(MalVm *, MalObject *prototype, bool secure);
MalValue mal_node_http_agent_constructor(MalVm *, MalValue, const MalValue *, i32, MalValue, MalValue);
MalValue mal_node_https_agent_name(MalVm *, MalValue, const MalValue *, i32, MalValue, MalValue);
MalValue mal_node_http_global_agent(MalVm *, MalValue constructor);

MalValue mal_node_https_request(MalVm *vm, MalValue receiver, const MalValue *args,
    i32 argc, MalValue new_target, MalValue callee);
MalValue mal_node_https_get(MalVm *vm, MalValue receiver, const MalValue *args,
    i32 argc, MalValue new_target, MalValue callee);
typedef struct MalTlsServerConfig MalTlsServerConfig;
MalValue mal_node_https_server_listen(MalVm *vm, MalValue receiver, const MalValue *args,
    i32 argc, MalValue new_target, MalValue callee);
/* False when `server` has no running TLS listener; the caller keeps `config` then. */
bool mal_node_http_server_replace_tls(MalValue server, MalTlsServerConfig *config);
/* Routes later handshakes of a listening https.Server through SNICallback/addContext. */
void mal_node_http_server_enable_sni(MalValue server);

/** Identify a live server request from its private transport ownership. */
bool mal_node_http_is_server_request(MalValue value);

#pragma once

#include "vm.h"

/* HTTPS request/get share the streamed HTTP transport with verified TLS. */
void mal_host_install_node_https(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count,
    const MalHostLaunchContext *launch);

/* Unsupported TLS constraints must fail before opening a connection. */
bool mal_node_https_validate_options(MalVm *vm, MalValue options);

struct MalTlsClient;
struct MalTlsTicket;
struct MalHttpClientProgress;
typedef struct MalNodeHttpsSessions {
    const struct MalTlsTicket *(*lookup)(MalVm *, MalValue agent, MalValue key, MalValue checker, bool *verified);
    int32_t (*reused)(const struct MalTlsClient *);
    bool (*listen)(MalVm *, MalValue socket, MalValue agent, MalValue key);
    void (*emit)(MalVm *, MalValue socket, MalValue agent, MalValue key, MalValue checker, bool verified, struct MalHttpClientProgress *);
} MalNodeHttpsSessions;
extern const MalNodeHttpsSessions mal_node_https_sessions;

#pragma once

#include <net/if.h>
#include "net.h"
#include "vm.h"

typedef struct MalNodeNetAddress {
    struct sockaddr_storage storage;
    socklen_t length;
    char text[MAL_NET_ADDRESS_MAX + IF_NAMESIZE];
} MalNodeNetAddress;

/* Returns the Node family (4, 6, or 0 for a hostname). A socket may request the
 * parsed endpoint as well, including the interface index of a scoped IPv6 literal. */
int mal_node_dns_ip_literal(MalValue value, int family, u16 port, MalNodeNetAddress *out);

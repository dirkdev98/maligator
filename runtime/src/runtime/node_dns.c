// Portions derived from Node.js lib/dns.js (MIT); see THIRD_PARTY_NOTICES.md.
#include "node_dns.h"
#include "node_dns_address.h"

#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <netdb.h>
#include <netinet/in.h>
#include <poll.h>
#include <unistd.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/random.h>
#include <sys/socket.h>

#include "array_buffer_object.h"
#include "array_object.h"
#include "ascii.h"
#include "async_context.h"
#include "blocking_work.h"
#include "bound_function_object.h"
#include "function_object.h"
#include "gc.h"
#include "heap_string.h"
#include "heap_symbol.h"
#include "host.h"
#include "intrinsics.h"
#include "net.h"
#include "node_module.h"
#include "microtask.h"
#include "object.h"
#include "posix_fs.h"
#include "builtin_promise.h"
#include "promise_object.h"
#include "utf8.h"
#include "value_ops.h"
#include "vm_ops.h"
#include "web_host_timer.h"

#define DNS_VISIBLE \
    (MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE)
#define DNS_INLINE_SERVERS 8

typedef enum NodeDnsOrder {
    NODE_DNS_ORDER_VERBATIM,
    NODE_DNS_ORDER_IPV4_FIRST,
    NODE_DNS_ORDER_IPV6_FIRST,
} NodeDnsOrder;

typedef enum NodeDnsKind {
    NODE_DNS_LOOKUP,
    NODE_DNS_LOOKUP_SERVICE,
    NODE_DNS_REVERSE,
    NODE_DNS_QUERY,
} NodeDnsKind;

typedef struct NodeDnsAddress {
    char text[INET6_ADDRSTRLEN];
    int family;
} NodeDnsAddress;

typedef struct {
    struct sockaddr_storage address;
    socklen_t length;
} NodeDnsEndpoint;

typedef struct {
    char address[INET6_ADDRSTRLEN];
    int port;
} NodeDnsServer;

/* Owned by the blocking-work pool between start and the terminal task. */
typedef struct NodeDnsJob {
    NodeDnsKind kind;
    int cancel_fd;
    char *host;
    int family;
    int flags;
    int port;
    int status;
    int system_errno;
    NodeDnsAddress *addresses;
    usize address_count;
    char name[NI_MAXHOST];
    char service[NI_MAXSERV];
    char *local_names;
    int rrtype;
    // Servers from setServers or /etc/resolv.conf, tried in order.
    NodeDnsEndpoint inline_servers[DNS_INLINE_SERVERS];
    NodeDnsEndpoint *servers;
    usize server_count;
    bool use_hosts;
    u8 *answer;
    int answer_length;
    // c-ares style code for a query that produced no usable response.
    const char *query_error;
} NodeDnsJob;

typedef struct NodeDnsPending {
    struct NodeDnsPending *next;
    MalVm *vm;
    MalHostHandle operation;
    NodeDnsKind kind;
    int cancel_fd;
    bool all;
    bool ttl;
    bool cancelled;
    NodeDnsOrder order;
    char *syscall;
    char *host;
    MalValue callback;
    MalValue promise;
    MalValue resolver;
    MalAsyncContext *async_context;
#if MAL_REALMS
    MalRealm *realm;
#endif
} NodeDnsPending;

static MAL_ISOLATE_LOCAL NodeDnsPending *dns_pending;
static MAL_ISOLATE_LOCAL bool dns_installed;
static MAL_ISOLATE_LOCAL NodeDnsOrder dns_default_order = NODE_DNS_ORDER_VERBATIM;
static MAL_ISOLATE_LOCAL NodeDnsServer *dns_servers;
static MAL_ISOLATE_LOCAL usize dns_server_count;
static MAL_ISOLATE_LOCAL bool dns_servers_loaded;
static MAL_ISOLATE_LOCAL MalVm *dns_configuration_vm;
static MAL_ISOLATE_LOCAL MalValue dns_resolver_servers_key;
static MAL_ISOLATE_LOCAL MalValue dns_default_settings;

static MalValue dns_string(MalVm *vm, const char *text) {
    MalString *string = mal_string_from_utf8(&vm->heap, (const byte *) text, strlen(text));
    if (string == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    return mal_value_from_string(string);
}

// `length` receives the UTF-8 length, which exceeds strlen() when the text holds U+0000.
static char *dns_c_string(MalVm *vm, MalValue value, usize *length) {
    byte *utf8 = mal_string_to_utf8(mal_value_to_string(value), length);
    char *text = utf8 == nullptr ? nullptr : realloc(utf8, *length + 1);
    if (text == nullptr) {
        free(utf8);
        mal_vm_throw_allocation_error(vm);
        return nullptr;
    }
    text[*length] = '\0';
    return text;
}

static void dns_received(MalVm *vm, MalValue value, char *out, usize capacity) {
    MalString *string;
    if (mal_value_is_string(value)) mal_node_inspect_string(mal_value_to_string(value), out, capacity);
    else if (mal_vm_to_string(vm, value, &string)) mal_node_inspect_string(string, out, capacity);
    else snprintf(out, capacity, "?");
}

void mal_node_dns_throw_null_bytes(MalVm *vm, const char *subject, MalValue value) {
    char received[600];
    dns_received(vm, value, received, sizeof received);
    char message[800];
    snprintf(message, sizeof message, "%s must be a string without null bytes. Received %s", subject, received);
    mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, message, "ERR_INVALID_ARG_VALUE");
}

static void dns_set(MalVm *vm, MalValue object, const char *name, MalValue value) {
    MalRootSpan root;
    mal_gc_root(&root, &value, 1);
    mal_intrinsic_define_data(vm, mal_value_to_object(object), (const byte *) name, value, DNS_VISIBLE);
    mal_gc_unroot(&root);
}

static MalValue dns_new_promise(MalVm *vm) {
    MalValue promise, resolve, reject;
    mal_promise_new_direct_capability(vm, &promise, &resolve, &reject);
    return vm->completion.kind == MAL_COMPLETION_THROW ? mal_value_new_undefined() : promise;
}

static void dns_settle_promise(MalVm *vm, MalValue promise, bool rejected, MalValue value) {
    mal_promise_settle_direct(
        vm, promise, vm->intrinsics[MAL_INTRINSIC_PROMISE_CONSTRUCTOR], rejected, value);
}

static MalValue dns_setup_failure(MalVm *vm, bool promise) {
    if (!promise || vm->completion.kind != MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;
    MalValue error = vm->completion.value;
    MalRootSpan root;
    mal_gc_root(&root, &error, 1);
    vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = MAL_VALUE_UNDEFINED};
    MalValue result = dns_new_promise(vm);
    if (mal_value_is_promise_object(result)) dns_settle_promise(vm, result, true, error);
    mal_gc_unroot(&root);
    return result;
}

static bool dns_matches_ipv4(const char *text) {
    for (u32 segment = 0; segment < 4; segment++) {
        const char *start = text;
        u32 number = 0;
        while (*text >= '0' && *text <= '9') {
            number = number * 10 + (u32) (*text++ - '0');
            if (text - start > 3) return false;
        }
        if (text == start || number > 255 || (*start == '0' && text - start > 1)) {
            return false;
        }
        if (segment == 3) return *text == '\0';
        if (*text++ != '.') return false;
    }
    return false;
}

int mal_node_dns_ip_literal(MalValue value, int family, u16 port, MalNodeNetAddress *out) {
    if (!mal_value_is_string(value)) return 0;
    MalString *string = mal_value_to_string(value);
    usize length = mal_string_length(string);
    if (!length || (family == AF_INET && length >= INET_ADDRSTRLEN)) return 0;
    const c16 *units = mal_string_code_units(string);
    char text[INET6_ADDRSTRLEN];
    usize end = 0;
    while (end < length && units[end] != '%') {
        if (end + 1 >= sizeof(text) || !units[end] || units[end] > 0x7f) return 0;
        text[end] = (char) units[end];
        end++;
    }
    text[end] = '\0';
    bool ipv6 = strchr(text, ':') != nullptr;
    if ((ipv6 && family == AF_INET) || (!ipv6 && (family == AF_INET6 || end != length))) return 0;
    // Some system inet_pton implementations accept leading zeroes in IPv4 octets.
    const char *tail = strrchr(text, ':');
    if (strchr(text, '.') != nullptr && !dns_matches_ipv4(tail != nullptr ? tail + 1 : text)) return 0;
    struct sockaddr_storage storage;
    socklen_t address_length;
    if (!mal_net_parse_ip(text, port, &storage, &address_length)) return 0;
    if (end != length) {
        if (!ipv6 || end + 1 == length) return 0;
        char zone[IF_NAMESIZE];
        usize count = length - end - 1;
        for (usize i = 0; i < count; i++) {
            c16 c = units[end + 1 + i];
            if (!((c >= '0' && c <= '9') || (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z')
                || c == '-' || c == '.' || c == ':')) return 0;
            if (i < sizeof(zone)) zone[i] = (char) c;
        }
        if (out != nullptr && count < sizeof(zone)) {
            zone[count] = '\0';
            char *rest;
            unsigned long index = strtoul(zone, &rest, 10);
            ((struct sockaddr_in6 *) &storage)->sin6_scope_id =
                *rest == '\0' && index <= UINT32_MAX ? (u32) index : if_nametoindex(zone);
        }
    }
    if (out != nullptr) {
        out->storage = storage;
        out->length = address_length;
        usize count = length < sizeof(out->text) ? length : end;
        for (usize i = 0; i < count; i++) out->text[i] = (char) units[i];
        out->text[count] = '\0';
    }
    return ipv6 ? 6 : 4;
}

static int dns_ip_family(const char *text) {
    unsigned char buffer[sizeof(struct in6_addr)];
    if (inet_pton(AF_INET, text, buffer) == 1) return 4;
    if (inet_pton(AF_INET6, text, buffer) == 1) return 6;
    return 0;
}

static void dns_error_code(int status, int system_errno, const char **code, int *errno_out) {
    switch (status) {
        case EAI_NONAME:
#if defined(EAI_NODATA) && EAI_NODATA != EAI_NONAME
        case EAI_NODATA:
#endif
            *code = "ENOTFOUND";
            *errno_out = status == EAI_NONAME ? -3008 : -3007;
            return;
        case EAI_AGAIN: *code = "EAI_AGAIN"; *errno_out = -3001; return;
        case EAI_BADFLAGS: *code = "EAI_BADFLAGS"; *errno_out = -3002; return;
        case EAI_FAIL: *code = "EAI_FAIL"; *errno_out = -3004; return;
        case EAI_FAMILY: *code = "EAI_FAMILY"; *errno_out = -3005; return;
        case EAI_MEMORY: *code = "EAI_MEMORY"; *errno_out = -3006; return;
        case EAI_SERVICE: *code = "EAI_SERVICE"; *errno_out = -3010; return;
        case EAI_SOCKTYPE: *code = "EAI_SOCKTYPE"; *errno_out = -3011; return;
        case EAI_SYSTEM:
            *code = mal_posix_fs_errno_name(system_errno);
            *errno_out = -system_errno;
            return;
        default: *code = "EAI_FAIL"; *errno_out = -3004; return;
    }
}

/* lib/internal/errors.js DNSException: "<syscall> <code>[ <hostname>]", then own errno
 * (undefined for c-ares codes), code, syscall and a non-empty hostname, in that order. */
static MalValue dns_exception_n(MalVm *vm, const char *syscall, const char *code, int errno_value,
    const char *hostname, usize hostname_length) {
    if (hostname != nullptr && hostname_length == 0) hostname = nullptr;
    usize prefix_length = strlen(syscall) + 1 + strlen(code);
    usize message_length = prefix_length + (hostname != nullptr ? 1 + hostname_length : 0);
    char *message = malloc(message_length + 1);
    if (message == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    snprintf(message, prefix_length + 1, "%s %s", syscall, code);
    if (hostname != nullptr) {
        message[prefix_length] = ' ';
        memcpy(message + prefix_length + 1, hostname, hostname_length);
    }
    MalString *text = mal_string_from_utf8(&vm->heap, (const byte *) message, message_length);
    free(message);
    if (text == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    MalValue roots[] = {mal_value_from_string(text), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (hostname != nullptr) {
        MalString *name = mal_string_from_utf8(&vm->heap, (const byte *) hostname, hostname_length);
        if (name == nullptr) {
            mal_gc_unroot(&root);
            mal_vm_throw_allocation_error(vm);
            return mal_value_new_undefined();
        }
        roots[1] = mal_value_from_string(name);
    }
    mal_vm_throw_error_value(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, roots[0]);
    roots[0] = vm->completion.value;
    vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
    if (mal_value_is_object(roots[0])) {
        dns_set(vm, roots[0], "errno", errno_value != 0 ? mal_value_from_i32(errno_value) : mal_value_new_undefined());
        dns_set(vm, roots[0], "code", dns_string(vm, code));
        dns_set(vm, roots[0], "syscall", dns_string(vm, syscall));
        if (hostname != nullptr) dns_set(vm, roots[0], "hostname", roots[1]);
    }
    MalValue error = roots[0];
    mal_gc_unroot(&root);
    return error;
}

static MalValue dns_exception(MalVm *vm, const char *syscall, const char *code, int errno_value,
    const char *hostname) {
    return dns_exception_n(vm, syscall, code, errno_value, hostname, hostname == nullptr ? 0 : strlen(hostname));
}

MalValue mal_node_dns_system_error(
    MalVm *vm, const char *syscall, int status, int system_errno, const char *hostname) {
    const char *code;
    int errno_value;
    dns_error_code(status, system_errno, &code, &errno_value);
    return dns_exception(vm, syscall, code, errno_value, hostname);
}

static NodeDnsJob *dns_job_new(void) {
    NodeDnsJob *job = calloc(1, sizeof *job);
    if (job != nullptr) job->cancel_fd = -1;
    return job;
}

static void dns_job_free(void *data) {
    NodeDnsJob *job = data;
    if (job == nullptr) return;
    mal_net_close(job->cancel_fd);
    free(job->host);
    free(job->addresses);
    free(job->local_names);
    free(job->answer);
    if (job->servers != job->inline_servers) free(job->servers);
    free(job);
}

static int dns_af(int family) {
    return family == 4 ? AF_INET : family == 6 ? AF_INET6 : AF_UNSPEC;
}

static void dns_job_getaddrinfo(NodeDnsJob *job) {
    struct addrinfo hints = {
        .ai_family = dns_af(job->family),
        .ai_socktype = SOCK_STREAM,
        .ai_flags = job->flags,
    };
    struct addrinfo *resolved = nullptr;
    errno = 0;
    job->status = getaddrinfo(job->host, nullptr, &hints, &resolved);
    job->system_errno = errno;
    if (job->status != 0) return;
    usize count = 0;
    for (struct addrinfo *entry = resolved; entry != nullptr; entry = entry->ai_next) count++;
    job->addresses = calloc(count == 0 ? 1 : count, sizeof *job->addresses);
    if (job->addresses == nullptr) {
        job->status = EAI_MEMORY;
        freeaddrinfo(resolved);
        return;
    }
    for (struct addrinfo *entry = resolved; entry != nullptr; entry = entry->ai_next) {
        NodeDnsAddress *address = &job->addresses[job->address_count];
        const void *source = nullptr;
        if (entry->ai_family == AF_INET) {
            source = &((const struct sockaddr_in *) entry->ai_addr)->sin_addr;
            address->family = 4;
        } else if (entry->ai_family == AF_INET6) {
            source = &((const struct sockaddr_in6 *) entry->ai_addr)->sin6_addr;
            address->family = 6;
        }
        if (source != nullptr
            && inet_ntop(entry->ai_family, source, address->text, sizeof address->text) != nullptr) {
            job->address_count++;
        }
    }
    freeaddrinfo(resolved);
    if (job->address_count == 0) job->status = EAI_NONAME;
}

static void dns_job_getnameinfo(NodeDnsJob *job) {
    struct sockaddr_storage storage = {0};
    socklen_t length;
    if (dns_ip_family(job->host) == 6) {
        struct sockaddr_in6 *address = (struct sockaddr_in6 *) &storage;
        address->sin6_family = AF_INET6;
        address->sin6_port = htons((u16) job->port);
        inet_pton(AF_INET6, job->host, &address->sin6_addr);
        length = sizeof *address;
    } else {
        struct sockaddr_in *address = (struct sockaddr_in *) &storage;
        address->sin_family = AF_INET;
        address->sin_port = htons((u16) job->port);
        inet_pton(AF_INET, job->host, &address->sin_addr);
        length = sizeof *address;
    }
    errno = 0;
    job->status = getnameinfo((const struct sockaddr *) &storage, length,
        job->name, sizeof job->name, job->service, sizeof job->service, 0);
    job->system_errno = errno;
}

static bool dns_load_servers(MalVm *vm);
static bool dns_configuration(MalVm *vm, MalValue settings, const byte **servers, usize *count);

static bool dns_snapshot_servers(MalVm *vm, NodeDnsJob *job, MalValue settings) {
    const byte *servers;
    usize count;
    if (!dns_configuration(vm, settings, &servers, &count)) return false;
    job->use_hosts = mal_value_is_undefined(settings);
    job->servers = job->inline_servers;
    if (count > DNS_INLINE_SERVERS) {
        job->servers = calloc(count, sizeof(NodeDnsEndpoint));
        if (job->servers == nullptr) {
            mal_vm_throw_allocation_error(vm);
            return false;
        }
    }
    for (usize i = 0; i < count; i++) {
        NodeDnsServer setting;
        memcpy(&setting, servers + i * sizeof setting, sizeof setting);
        NodeDnsEndpoint *endpoint = &job->servers[i];
        if (dns_ip_family(setting.address) == 6) {
            struct sockaddr_in6 *server = (struct sockaddr_in6 *) &endpoint->address;
            server->sin6_family = AF_INET6;
            server->sin6_port = htons((u16) setting.port);
            inet_pton(AF_INET6, setting.address, &server->sin6_addr);
            endpoint->length = sizeof *server;
        } else {
            struct sockaddr_in *server = (struct sockaddr_in *) &endpoint->address;
            server->sin_family = AF_INET;
            server->sin_port = htons((u16) setting.port);
            inet_pton(AF_INET, setting.address, &server->sin_addr);
            endpoint->length = sizeof *server;
        }
    }
    job->server_count = count;
    return true;
}

#define DNS_ANSWER_CAPACITY 65536
#define DNS_QUERY_CAPACITY 512
// c-ares defaults that Node keeps: a 2 s attempt timeout and 4 tries per server.
#define DNS_ATTEMPT_TIMEOUT_MS 2000
#define DNS_TRIES 4

/* ares_query's message: one question with RD set, no EDNS. Names use presentation
 * form, so "\." and "\DDD" escapes become label bytes. Returns 0 for EBADNAME. */
static int dns_build_query(const char *name, int type, u16 id, u8 *out) {
    u8 header[] = {(u8) (id >> 8), (u8) id, 0x01, 0x00, 0, 1, 0, 0, 0, 0, 0, 0};
    memcpy(out, header, sizeof header);
    usize used = sizeof header;
    usize label_start = used++;
    out[label_start] = 0;
    for (const char *c = name; *c != '\0'; c++) {
        u8 value = (u8) *c;
        if (value == '.') {
            if (out[label_start] == 0) {
                if (c[1] != '\0' || c != name) return 0;
                break;
            }
            if (c[1] == '\0') break;
            label_start = used++;
            out[label_start] = 0;
            continue;
        }
        if (value == '\\' && c[1] != '\0') {
            if (c[1] >= '0' && c[1] <= '9' && c[2] >= '0' && c[2] <= '9' && c[3] >= '0' && c[3] <= '9') {
                int code = (c[1] - '0') * 100 + (c[2] - '0') * 10 + (c[3] - '0');
                if (code > 255) return 0;
                value = (u8) code;
                c += 3;
            } else {
                value = (u8) *++c;
            }
        }
        if (out[label_start] == 63 || used + 6 > DNS_QUERY_CAPACITY || used - sizeof header >= 254) return 0;
        out[used++] = value;
        out[label_start]++;
    }
    if (out[label_start] != 0) out[used++] = 0;
    out[used++] = (u8) (type >> 8);
    out[used++] = (u8) type;
    out[used++] = 0;
    out[used++] = 1;
    return (int) used;
}

static int dns_socket(int family, int type) {
    int fd = socket(family, type, 0);
    if (fd >= 0) fcntl(fd, F_SETFD, FD_CLOEXEC);
    return fd;
}

typedef enum NodeDnsReply {
    NODE_DNS_REPLY_MATCH,
    NODE_DNS_REPLY_FOREIGN,
    NODE_DNS_REPLY_MALFORMED,
} NodeDnsReply;

#define NODE_DNS_MALFORMED (-2)

static int dns_poll(int fd, short events, int cancel_fd, int timeout) {
    struct pollfd pollers[] = {{.fd = fd, .events = events}, {.fd = cancel_fd, .events = POLLIN}};
    int ready;
    do {
        ready = poll(pollers, cancel_fd < 0 ? 1 : 2, timeout);
    } while (ready < 0 && errno == EINTR);
    if (ready > 0 && pollers[1].revents != 0) {
        errno = ECANCELED;
        return -1;
    }
    return ready;
}

/* As c-ares's same_questions: a reply answers this query only with our id, opcode and
 * single question, its name compared case-insensitively. A reply for another question
 * may be a stale or forged datagram that only guessed the id. Unlike c-ares, the QR bit
 * is required too, so a reflected query never counts as its own answer. */
static NodeDnsReply dns_reply_matches(
    const u8 *query, int query_length, const u8 *answer, int answer_length) {
    if (answer_length < 12 || answer[0] != query[0] || answer[1] != query[1]
        || (answer[2] & 0x80) == 0 || (answer[2] & 0x78) != (query[2] & 0x78)) {
        return NODE_DNS_REPLY_FOREIGN;
    }
    if (answer[4] != 0 || answer[5] != 1 || answer_length < query_length) {
        return NODE_DNS_REPLY_MALFORMED;
    }
    int at = 12;
    while (query[at] != 0) {
        u8 length = query[at];
        if (answer[at] != length) return NODE_DNS_REPLY_FOREIGN;
        for (int i = 1; i <= length; i++) {
            if (mal_ascii_to_lower(answer[at + i]) != mal_ascii_to_lower(query[at + i])) {
                return NODE_DNS_REPLY_FOREIGN;
            }
        }
        at += length + 1;
    }
    // The root label, type and class follow the name in both messages.
    return memcmp(answer + at, query + at, 5) == 0
        ? NODE_DNS_REPLY_MATCH : NODE_DNS_REPLY_FOREIGN;
}

/* One UDP attempt: the matching reply's length, 0 on timeout, NODE_DNS_MALFORMED for a
 * reply that cannot carry our question, or -1 with errno on failure. */
static int dns_exchange_udp(const struct sockaddr *server, socklen_t length, const u8 *query, int query_length,
    u8 *answer, int cancel_fd) {
    int fd = dns_socket(server->sa_family, SOCK_DGRAM);
    if (fd < 0) return -1;
    if (connect(fd, server, length) != 0 || send(fd, query, (usize) query_length, 0) != query_length) {
        int saved = errno;
        close(fd);
        errno = saved;
        return -1;
    }
    int result = 0;
    for (;;) {
        int ready = dns_poll(fd, POLLIN, cancel_fd, DNS_ATTEMPT_TIMEOUT_MS);
        if (ready < 0) {
            result = -1;
            break;
        }
        if (ready == 0) break;
        ssize_t received = recv(fd, answer, DNS_ANSWER_CAPACITY, 0);
        if (received < 0) {
            if (errno == EINTR) continue;
            result = -1;
            break;
        }
        // Connected UDP only accepts the server's datagrams; a foreign reply is skipped.
        NodeDnsReply reply = dns_reply_matches(query, query_length, answer, (int) received);
        if (reply == NODE_DNS_REPLY_MALFORMED) {
            result = NODE_DNS_MALFORMED;
            break;
        }
        if (reply == NODE_DNS_REPLY_MATCH) {
            result = (int) received;
            break;
        }
    }
    int saved = errno;
    close(fd);
    errno = saved;
    return result;
}

static int dns_io_all(int fd, u8 *data, usize length, bool writing, int cancel_fd) {
    while (length > 0) {
        int ready = dns_poll(fd, writing ? POLLOUT : POLLIN, cancel_fd, DNS_ATTEMPT_TIMEOUT_MS);
        if (ready <= 0) return ready;
        ssize_t done = writing ? mal_net_write(fd, data, length) : recv(fd, data, length, 0);
        if (done < 0 && (errno == EINTR || errno == EAGAIN || errno == EWOULDBLOCK)) continue;
        if (done <= 0) {
            if (done == 0) errno = ECONNRESET;
            return -1;
        }
        data += done;
        length -= (usize) done;
    }
    return 1;
}

/* A truncated UDP reply is repeated over TCP, as c-ares does. */
static int dns_exchange_tcp(const struct sockaddr *server, socklen_t length, const u8 *query, int query_length,
    u8 *answer, int cancel_fd) {
    int fd = mal_net_connect_address(server, length);
    if (fd < 0) return -1;
    u8 prefix[2] = {(u8) (query_length >> 8), (u8) query_length};
    int result = dns_poll(fd, POLLOUT, cancel_fd, DNS_ATTEMPT_TIMEOUT_MS);
    if (result > 0 && (errno = mal_net_socket_error(fd)) != 0) result = -1;
    if (result > 0) result = dns_io_all(fd, prefix, 2, true, cancel_fd);
    if (result > 0) result = dns_io_all(fd, (u8 *) query, (usize) query_length, true, cancel_fd);
    if (result > 0) result = dns_io_all(fd, prefix, 2, false, cancel_fd);
    if (result > 0) {
        usize size = (usize) (prefix[0] << 8 | prefix[1]);
        result = size < 12 ? NODE_DNS_MALFORMED : dns_io_all(fd, answer, size, false, cancel_fd);
        if (result > 0) {
            result = dns_reply_matches(query, query_length, answer, (int) size)
                    == NODE_DNS_REPLY_MATCH
                ? (int) size : NODE_DNS_MALFORMED;
        }
    }
    int saved = errno;
    close(fd);
    errno = saved;
    return result;
}

/* Query exact names without search suffixes. A server-side failure can be local
 * to one resolver, so try the remaining configured servers before reporting it. */
static void dns_job_query(NodeDnsJob *job, const char *name) {
    u8 query[DNS_QUERY_CAPACITY];
    u16 id = 0;
    if (getentropy(&id, sizeof id) != 0) id = (u16) ((uintptr_t) job >> 4);
    int query_length = dns_build_query(name, job->rrtype, id, query);
    if (query_length == 0) {
        job->query_error = "EBADNAME";
        return;
    }
    job->answer = malloc(DNS_ANSWER_CAPACITY);
    if (job->answer == nullptr) {
        job->query_error = "ENOMEM";
        return;
    }
    if (job->server_count == 0) {
        struct sockaddr_in *loopback = (struct sockaddr_in *) &job->servers[0].address;
        loopback->sin_family = AF_INET;
        loopback->sin_port = htons(53);
        loopback->sin_addr.s_addr = htonl(INADDR_LOOPBACK);
        job->servers[0].length = sizeof *loopback;
        job->server_count = 1;
    }
    bool refused = false, failed_rcode = false, malformed = false;
    int transport_error = 0;
    for (int attempt = 0; attempt < DNS_TRIES; attempt++) {
        bool timed_out = false;
        for (usize i = 0; i < job->server_count; i++) {
            const struct sockaddr *server = (const struct sockaddr *) &job->servers[i].address;
            errno = 0;
            int length = dns_exchange_udp(server, job->servers[i].length, query, query_length,
                job->answer, job->cancel_fd);
            if (length > 0 && (job->answer[2] & 0x02) != 0) {
                length = dns_exchange_tcp(server, job->servers[i].length, query, query_length,
                    job->answer, job->cancel_fd);
            }
            if (length == -1 && errno == ECANCELED) return;
            if (length == 0) timed_out = true;
            if (length == NODE_DNS_MALFORMED) malformed = true;
            else if (length < 0) {
                if (errno == ECONNREFUSED) refused = true;
                else if (transport_error == 0) transport_error = errno;
            }
            if (length <= 0) continue;
            int rcode = job->answer[3] & 0x0F;
            job->answer_length = length;
            if (rcode != 2 && rcode != 4 && rcode != 5) return;
            failed_rcode = true;
        }
        if (failed_rcode || !timed_out) break;
    }
    if (failed_rcode) return;
    job->answer_length = 0;
    if (refused) job->query_error = "ECONNREFUSED";
    else if (malformed) job->query_error = "EBADRESP";
    else if (transport_error != 0) job->system_errno = transport_error;
    else job->query_error = "ETIMEOUT";
}

static bool dns_reverse_hosts(NodeDnsJob *job, int family, const u8 *address, usize length) {
    FILE *hosts = fopen("/etc/hosts", "r");
    if (hosts == nullptr) return false;
    char *line = nullptr;
    usize capacity = 0;
    while (getline(&line, &capacity, hosts) >= 0) {
        line[strcspn(line, "#")] = '\0';
        char *rest = nullptr;
        const char *text = strtok_r(line, " \t\r\n", &rest);
        if (text == nullptr) continue;
        const char *names = rest + strspn(rest, " \t\r\n");
        u8 parsed[sizeof(struct in6_addr)];
        if (*names != '\0' && inet_pton(family, text, parsed) == 1 && memcmp(address, parsed, length) == 0) {
            memmove(line, names, strlen(names) + 1);
            job->local_names = line;
            fclose(hosts);
            return true;
        }
    }
    free(line);
    fclose(hosts);
    return false;
}

static void dns_job_reverse(NodeDnsJob *job) {
    u8 address[sizeof(struct in6_addr)];
    char name[4 * sizeof address + sizeof "ip6.arpa"];
    if (inet_pton(AF_INET6, job->host, address) == 1) {
        if (job->use_hosts && dns_reverse_hosts(job, AF_INET6, address, sizeof address)) return;
        const char digits[] = "0123456789abcdef";
        char *label = name;
        for (usize i = sizeof address; i > 0; i--) {
            u8 octet = address[i - 1];
            *label++ = digits[octet & 15];
            *label++ = '.';
            *label++ = digits[octet >> 4];
            *label++ = '.';
        }
        strcpy(label, "ip6.arpa");
    } else {
        inet_pton(AF_INET, job->host, address);
        if (job->use_hosts && dns_reverse_hosts(job, AF_INET, address, sizeof(struct in_addr))) return;
        snprintf(name, sizeof name, "%u.%u.%u.%u.in-addr.arpa",
            address[3], address[2], address[1], address[0]);
    }
    dns_job_query(job, name);
}

static void dns_job_run(void *data) {
    NodeDnsJob *job = data;
    if (job->cancel_fd >= 0 && dns_poll(-1, 0, job->cancel_fd, 0) < 0 && errno == ECANCELED) return;
    if (job->kind == NODE_DNS_LOOKUP) dns_job_getaddrinfo(job);
    else if (job->kind == NODE_DNS_QUERY) dns_job_query(job, job->host);
    else if (job->kind == NODE_DNS_REVERSE) dns_job_reverse(job);
    else dns_job_getnameinfo(job);
}

static void dns_scan_roots(MalVm *vm, void *data) {
    (void) data;
    if (vm == dns_configuration_vm) {
        mal_gc_mark_value(dns_resolver_servers_key);
        mal_gc_mark_value(dns_default_settings);
    }
    for (NodeDnsPending *state = dns_pending; state != nullptr; state = state->next) {
        if (state->vm != vm) continue;
        mal_gc_mark_value(state->callback);
        mal_gc_mark_value(state->promise);
        mal_gc_mark_value(state->resolver);
        mal_gc_mark_value(mal_async_internal_value((MalHeapHeader *) state->async_context));
    }
}

static NodeDnsPending *dns_pending_new(void) {
    NodeDnsPending *state = calloc(1, sizeof *state);
    if (state != nullptr) {
        state->cancel_fd = -1;
        state->resolver = mal_value_new_undefined();
    }
    return state;
}

static void dns_pending_free(NodeDnsPending *state) {
    mal_net_close(state->cancel_fd);
    free(state->syscall);
    free(state->host);
    free(state);
}

static bool dns_open_cancel_pipe(NodeDnsJob *job, NodeDnsPending *state) {
    int fds[2];
#ifdef __linux__
    if (pipe2(fds, O_CLOEXEC) != 0) return false;
#else
    if (pipe(fds) != 0) return false;
    if (fcntl(fds[0], F_SETFD, FD_CLOEXEC) != 0 || fcntl(fds[1], F_SETFD, FD_CLOEXEC) != 0) {
        int saved = errno;
        close(fds[0]);
        close(fds[1]);
        errno = saved;
        return false;
    }
#endif
    job->cancel_fd = fds[0];
    state->cancel_fd = fds[1];
    return true;
}

static void dns_pending_cleanup(MalVm *vm) {
    // Blocking jobs hold operation handles; host teardown releases their results.
    NodeDnsPending **link = &dns_pending;
    while (*link != nullptr) {
        NodeDnsPending *state = *link;
        if (state->vm == vm) {
            *link = state->next;
            dns_pending_free(state);
        } else {
            link = &state->next;
        }
    }
}

static MalValue dns_address_object(MalVm *vm, const NodeDnsAddress *address) {
    MalValue roots[] = {mal_value_from_object(mal_intrinsic_new_object(vm))};
    MalRootSpan root;
    mal_gc_root(&root, roots, 1);
    dns_set(vm, roots[0], "address", dns_string(vm, address->text));
    dns_set(vm, roots[0], "family", mal_value_from_i32(address->family));
    mal_gc_unroot(&root);
    return roots[0];
}

/* Reorders in place, keeping the resolver's order within each family. */
static void dns_apply_order(NodeDnsJob *job, NodeDnsOrder order) {
    if (order == NODE_DNS_ORDER_VERBATIM || job->address_count < 2) return;
    int first = order == NODE_DNS_ORDER_IPV4_FIRST ? 4 : 6;
    NodeDnsAddress *sorted = malloc(job->address_count * sizeof *sorted);
    if (sorted == nullptr) return;
    usize used = 0;
    for (int pass = 0; pass < 2; pass++) {
        for (usize i = 0; i < job->address_count; i++) {
            if ((job->addresses[i].family == first) == (pass == 0)) sorted[used++] = job->addresses[i];
        }
    }
    memcpy(job->addresses, sorted, job->address_count * sizeof *sorted);
    free(sorted);
}

/* Fills out[0..count) with the callback arguments after the error. */
static i32 dns_success_values(MalVm *vm, NodeDnsPending *state, NodeDnsJob *job, MalValue *out) {
    if (state->kind == NODE_DNS_LOOKUP_SERVICE) {
        out[0] = dns_string(vm, job->name);
        out[1] = dns_string(vm, job->service);
        return 2;
    }
    dns_apply_order(job, state->order);
    if (state->kind == NODE_DNS_LOOKUP && !state->all) {
        out[0] = dns_string(vm, job->addresses[0].text);
        out[1] = mal_value_from_i32(job->addresses[0].family);
        return 2;
    }
    MalArrayObject *list = mal_intrinsic_new_dense_array(vm, 0);
    out[0] = mal_value_from_array_object(list);
    for (usize i = 0; i < job->address_count; i++) {
        MalValue item = dns_address_object(vm, &job->addresses[i]);
        mal_array_object_store(list, mal_key_index((u32) i), item);
    }
    return 1;
}

enum {
    DNS_T_A = 1, DNS_T_NS = 2, DNS_T_CNAME = 5, DNS_T_SOA = 6, DNS_T_PTR = 12, DNS_T_MX = 15,
    DNS_T_TXT = 16, DNS_T_AAAA = 28, DNS_T_SRV = 33, DNS_T_NAPTR = 35, DNS_T_TLSA = 52, DNS_T_CAA = 257,
};
#define DNS_NAME_CAPACITY 1280

static int dns_query_type(MalString *rrtype) {
    static const struct {
        const char *name;
        int type;
    } types[] = {
        {"A", DNS_T_A}, {"AAAA", DNS_T_AAAA},
        {"CAA", DNS_T_CAA}, {"CNAME", DNS_T_CNAME}, {"MX", DNS_T_MX}, {"NAPTR", DNS_T_NAPTR},
        {"NS", DNS_T_NS}, {"PTR", DNS_T_PTR}, {"SOA", DNS_T_SOA}, {"SRV", DNS_T_SRV},
        {"TLSA", DNS_T_TLSA}, {"TXT", DNS_T_TXT},
    };
    for (usize i = 0; i < countof(types); i++) {
        if (mal_string_equals_ascii(rrtype, types[i].name)) return types[i].type;
    }
    return 0;
}

static u16 dns_u16(const u8 *data) {
    return (u16) ((data[0] << 8) | data[1]);
}

static u32 dns_u32(const u8 *data) {
    return ((u32) data[0] << 24) | ((u32) data[1] << 16) | ((u32) data[2] << 8) | data[3];
}

/* Expands a possibly compressed name at *offset into presentation form, escaping like
 * c-ares ('.' and '\\' with a backslash, other unprintable bytes as \DDD). */
static bool dns_read_name(const u8 *message, usize length, usize *offset, char *out) {
    usize position = *offset;
    usize used = 0;
    bool jumped = false;
    for (u32 hops = 0;; hops++) {
        if (position >= length || hops > 128) return false;
        u8 label = message[position];
        if ((label & 0xC0) == 0xC0) {
            if (position + 1 >= length) return false;
            if (!jumped) *offset = position + 2;
            jumped = true;
            position = (usize) ((label & 0x3F) << 8) | message[position + 1];
            continue;
        }
        if ((label & 0xC0) != 0) return false;
        position++;
        if (label == 0) break;
        if (position + label > length) return false;
        if (used > 0) out[used++] = '.';
        for (u32 i = 0; i < label; i++) {
            u8 c = message[position + i];
            if (used + 5 >= DNS_NAME_CAPACITY) return false;
            if (c == '.' || c == '\\') {
                out[used++] = '\\';
                out[used++] = (char) c;
            } else if (c < 0x21 || c > 0x7e) {
                used += (usize) snprintf(out + used, 5, "\\%03u", c);
            } else {
                out[used++] = (char) c;
            }
        }
        position += label;
    }
    if (!jumped) *offset = position;
    out[used] = '\0';
    return true;
}

static MalValue dns_latin1(MalVm *vm, const u8 *bytes, usize length) {
    MalString *string = mal_string_new_latin1_copy(&vm->heap, bytes, length);
    if (string == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    return mal_value_from_string(string);
}

static MalValue dns_number(u32 value) {
    return value <= INT32_MAX ? mal_value_from_i32((i32) value) : mal_value_from_f64((f64) value);
}

/* One <character-string>: a length byte and that many bytes. */
static bool dns_character_string(const u8 *rdata, usize rdlength, usize *offset, const u8 **text,
    usize *text_length) {
    if (*offset >= rdlength || *offset + 1 + rdata[*offset] > rdlength) return false;
    *text_length = rdata[*offset];
    *text = rdata + *offset + 1;
    *offset += 1 + *text_length;
    return true;
}

/* Builds one Node result value for an answer record (cares_wrap.cc result shapes). */
static bool dns_record_value(MalVm *vm, const u8 *message, usize length, usize rdata_offset,
    u16 rdlength, int type, MalValue *out) {
    const u8 *rdata = message + rdata_offset;
    char name[DNS_NAME_CAPACITY];
    usize offset = rdata_offset;
    switch (type) {
    case DNS_T_CNAME:
    case DNS_T_NS:
    case DNS_T_PTR:
        if (!dns_read_name(message, length, &offset, name)) return false;
        *out = dns_string(vm, name);
        return true;
    case DNS_T_MX:
        if (rdlength < 3) return false;
        offset += 2;
        if (!dns_read_name(message, length, &offset, name)) return false;
        *out = mal_value_from_object(mal_intrinsic_new_object(vm));
        dns_set(vm, *out, "exchange", dns_string(vm, name));
        dns_set(vm, *out, "priority", mal_value_from_i32(dns_u16(rdata)));
        dns_set(vm, *out, "type", dns_string(vm, "MX"));
        return true;
    case DNS_T_SRV:
        if (rdlength < 7) return false;
        offset += 6;
        if (!dns_read_name(message, length, &offset, name)) return false;
        *out = mal_value_from_object(mal_intrinsic_new_object(vm));
        dns_set(vm, *out, "name", dns_string(vm, name));
        dns_set(vm, *out, "port", mal_value_from_i32(dns_u16(rdata + 4)));
        dns_set(vm, *out, "priority", mal_value_from_i32(dns_u16(rdata)));
        dns_set(vm, *out, "weight", mal_value_from_i32(dns_u16(rdata + 2)));
        dns_set(vm, *out, "type", dns_string(vm, "SRV"));
        return true;
    case DNS_T_TXT: {
        *out = mal_value_from_array_object(mal_intrinsic_new_dense_array(vm, 0));
        usize position = 0;
        u32 index = 0;
        while (position < rdlength) {
            const u8 *text;
            usize text_length;
            if (!dns_character_string(rdata, rdlength, &position, &text, &text_length)) return false;
            MalValue chunk = dns_latin1(vm, text, text_length);
            mal_array_object_store(mal_value_to_array_object(*out), mal_key_index(index++), chunk);
        }
        return true;
    }
    case DNS_T_SOA: {
        char hostmaster[DNS_NAME_CAPACITY];
        if (!dns_read_name(message, length, &offset, name)
            || !dns_read_name(message, length, &offset, hostmaster)
            || offset + 20 > rdata_offset + rdlength) {
            return false;
        }
        const u8 *numbers = message + offset;
        *out = mal_value_from_object(mal_intrinsic_new_object(vm));
        dns_set(vm, *out, "nsname", dns_string(vm, name));
        dns_set(vm, *out, "hostmaster", dns_string(vm, hostmaster));
        dns_set(vm, *out, "serial", dns_number(dns_u32(numbers)));
        dns_set(vm, *out, "refresh", dns_number(dns_u32(numbers + 4)));
        dns_set(vm, *out, "retry", dns_number(dns_u32(numbers + 8)));
        dns_set(vm, *out, "expire", dns_number(dns_u32(numbers + 12)));
        dns_set(vm, *out, "minttl", dns_number(dns_u32(numbers + 16)));
        dns_set(vm, *out, "type", mal_value_new_undefined());
        return true;
    }
    case DNS_T_NAPTR: {
        if (rdlength < 4) return false;
        usize position = 4;
        const u8 *texts[3];
        usize lengths[3];
        for (int i = 0; i < 3; i++) {
            if (!dns_character_string(rdata, rdlength, &position, &texts[i], &lengths[i])) return false;
        }
        offset = rdata_offset + position;
        if (!dns_read_name(message, length, &offset, name)) return false;
        *out = mal_value_from_object(mal_intrinsic_new_object(vm));
        static const char *const keys[] = {"flags", "service", "regexp"};
        for (int i = 0; i < 3; i++) dns_set(vm, *out, keys[i], dns_latin1(vm, texts[i], lengths[i]));
        dns_set(vm, *out, "replacement", dns_string(vm, name));
        dns_set(vm, *out, "order", mal_value_from_i32(dns_u16(rdata)));
        dns_set(vm, *out, "preference", mal_value_from_i32(dns_u16(rdata + 2)));
        dns_set(vm, *out, "type", mal_value_new_undefined());
        return true;
    }
    case DNS_T_CAA: {
        if (rdlength < 2 || 2u + rdata[1] > rdlength || rdata[1] == 0) return false;
        char tag[256];
        memcpy(tag, rdata + 2, rdata[1]);
        tag[rdata[1]] = '\0';
        *out = mal_value_from_object(mal_intrinsic_new_object(vm));
        dns_set(vm, *out, "critical", mal_value_from_i32(rdata[0]));
        dns_set(vm, *out, "type", dns_string(vm, "CAA"));
        usize value_offset = 2u + rdata[1];
        dns_set(vm, *out, tag, dns_latin1(vm, rdata + value_offset, rdlength - value_offset));
        return true;
    }
    case DNS_T_TLSA: {
        if (rdlength < 3) return false;
        *out = mal_value_from_object(mal_intrinsic_new_object(vm));
        dns_set(vm, *out, "certUsage", mal_value_from_i32(rdata[0]));
        dns_set(vm, *out, "selector", mal_value_from_i32(rdata[1]));
        dns_set(vm, *out, "match", mal_value_from_i32(rdata[2]));
        MalArrayBufferObject *data = mal_array_buffer_object_new(&vm->heap,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_BUFFER_PROTOTYPE]),
            (u32) (rdlength - 3), (u32) (rdlength - 3), false, false);
        if (data == nullptr) {
            mal_vm_throw_allocation_error(vm);
            return true;
        }
        if (rdlength > 3) memcpy(data->data, rdata + 3, rdlength - 3);
        dns_set(vm, *out, "data", mal_value_from_object(&data->object));
        return true;
    }
    default:
        return false;
    }
}

/* Parses a query response into the callback value, or names its c-ares error code. */
static i32 dns_query_values(MalVm *vm, NodeDnsJob *job, bool with_ttl, MalValue *out, const char **code) {
    if (job->local_names != nullptr) {
        MalArrayObject *list = mal_intrinsic_new_dense_array(vm, 0);
        out[0] = mal_value_from_array_object(list);
        u32 index = 0;
        char *rest = nullptr;
        for (char *name = strtok_r(job->local_names, " \t\r\n", &rest); name != nullptr;
            name = strtok_r(nullptr, " \t\r\n", &rest)) {
            mal_array_object_store(list, mal_key_index(index++), dns_string(vm, name));
            if (vm->completion.kind == MAL_COMPLETION_THROW) return 0;
        }
        *code = nullptr;
        return 1;
    }
    const u8 *message = job->answer;
    usize length = (usize) job->answer_length;
    *code = "EBADRESP";
    if (length < 12) return 0;
    switch (message[3] & 0x0F) {
    case 0: break;
    case 1: *code = "EFORMERR"; return 0;
    case 2: *code = "ESERVFAIL"; return 0;
    case 3: *code = "ENOTFOUND"; return 0;
    case 4: *code = "ENOTIMP"; return 0;
    case 5: *code = "EREFUSED"; return 0;
    default: return 0;
    }
    u16 questions = dns_u16(message + 4);
    u16 answers = dns_u16(message + 6);
    usize offset = 12;
    char name[DNS_NAME_CAPACITY];
    for (u16 i = 0; i < questions; i++) {
        if (!dns_read_name(message, length, &offset, name) || offset + 4 > length) return 0;
        offset += 4;
    }
    MalValue roots[] = {mal_value_from_array_object(mal_intrinsic_new_dense_array(vm, 0)),
        mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    u32 found = 0;
    bool ok = true;
    for (u16 i = 0; i < answers && ok; i++) {
        if (!dns_read_name(message, length, &offset, name) || offset + 10 > length) {
            ok = false;
            break;
        }
        int type = dns_u16(message + offset);
        int klass = dns_u16(message + offset + 2);
        u32 ttl = dns_u32(message + offset + 4);
        u16 rdlength = dns_u16(message + offset + 8);
        offset += 10;
        if (offset + rdlength > length) {
            ok = false;
            break;
        }
        if (type == job->rrtype && klass == 1) {
            if (type == DNS_T_A || type == DNS_T_AAAA) {
                char text[INET6_ADDRSTRLEN];
                ok = rdlength == (type == DNS_T_A ? 4 : 16)
                    && inet_ntop(type == DNS_T_A ? AF_INET : AF_INET6, message + offset, text, sizeof text) != nullptr;
                if (ok && with_ttl) {
                    roots[1] = mal_value_from_object(mal_intrinsic_new_object(vm));
                    dns_set(vm, roots[1], "address", dns_string(vm, text));
                    dns_set(vm, roots[1], "ttl", mal_value_from_f64((f64) ttl));
                } else if (ok) {
                    roots[1] = dns_string(vm, text);
                }
            } else {
                ok = dns_record_value(vm, message, length, offset, rdlength, type, &roots[1]);
            }
            if (ok && vm->completion.kind != MAL_COMPLETION_THROW) {
                mal_array_object_store(mal_value_to_array_object(roots[0]), mal_key_index(found++), roots[1]);
            }
        }
        offset += rdlength;
    }
    i32 count = 0;
    if (ok && found == 0) {
        *code = "ENODATA";
    } else if (ok) {
        *code = nullptr;
        out[0] = job->rrtype == DNS_T_SOA ? roots[1] : roots[0];
        count = 1;
    }
    mal_gc_unroot(&root);
    return count;
}

static void dns_settle(MalVm *vm, MalValue callback, MalValue promise, MalValue error,
    const MalValue *values, i32 count, bool lookup_object) {
    if (mal_value_is_promise_object(promise)) {
        MalValue result = count > 0 ? values[0] : mal_value_new_undefined();
        if (mal_value_is_nil(error) && lookup_object) {
            result = mal_value_from_object(mal_intrinsic_new_object(vm));
            MalRootSpan root;
            mal_gc_root(&root, &result, 1);
            dns_set(vm, result, count > 1 && mal_value_is_string(values[1]) ? "hostname" : "address",
                values[0]);
            dns_set(vm, result, count > 1 && mal_value_is_string(values[1]) ? "service" : "family",
                values[1]);
            mal_gc_unroot(&root);
        }
        dns_settle_promise(vm, promise, !mal_value_is_nil(error), mal_value_is_nil(error) ? result : error);
        return;
    }
    MalValue arguments[3] = {mal_value_is_nil(error) ? mal_value_new_null() : error};
    for (i32 i = 0; i < count && i < 2; i++) arguments[1 + i] = values[i];
    MalRootSpan root;
    mal_gc_root(&root, arguments, countof(arguments));
    mal_vm_call_value(vm, callback, mal_value_new_undefined(), arguments,
        mal_value_is_nil(error) ? 1 + count : 1);
    mal_gc_unroot(&root);
}

static bool dns_drain(MalVm *vm) {
    MalHost *host = mal_host(vm);
    MalHostTask task;
    if (host == nullptr || !mal_host_peek_task(&host->tasks, &task)) return false;
    NodeDnsPending **link = &dns_pending;
    while (*link != nullptr && ((*link)->vm != vm || (*link)->operation != task.operation)) {
        link = &(*link)->next;
    }
    NodeDnsPending *state = *link;
    if (state == nullptr || !mal_host_next_task(&host->tasks, &task)) return false;
    *link = state->next;
#if MAL_REALMS
    MalRealm *saved_realm = vm->current_realm;
    mal_realm_switch(vm, state->realm);
#endif
    MalValue roots[] = {state->callback, state->promise, mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(),
        mal_async_internal_value((MalHeapHeader *) state->async_context)};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalAsyncContextScope scope;
    mal_async_context_scope_enter(vm, &scope, state->async_context);
    NodeDnsJob *job = state->cancelled ? nullptr : mal_blocking_work_result_data(task.data);
    i32 count = 0;
    if (state->cancelled) {
        roots[2] = dns_exception(vm, state->syscall, "ECANCELLED", 0, state->host);
    } else if (state->kind == NODE_DNS_QUERY && task.result != MAL_HOST_TERMINAL_CANCELLED && job != nullptr) {
        const char *code = job->query_error;
        if (job->system_errno != 0) {
            roots[2] = mal_node_dns_system_error(vm, state->syscall, EAI_SYSTEM, job->system_errno, state->host);
        } else {
            if (code == nullptr) count = dns_query_values(vm, job, state->ttl, roots + 3, &code);
            if (code != nullptr && vm->completion.kind != MAL_COMPLETION_THROW) {
                count = 0;
                roots[2] = dns_exception(vm, state->syscall, code, 0, state->host);
            }
        }
    } else if (task.result == MAL_HOST_TERMINAL_CANCELLED || job == nullptr || job->status != 0) {
        roots[2] = mal_node_dns_system_error(vm, state->syscall, job == nullptr ? EAI_FAIL : job->status,
            job == nullptr ? 0 : job->system_errno, state->host);
    } else {
        count = dns_success_values(vm, state, job, roots + 3);
    }
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        roots[2] = vm->completion.value;
        vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
        count = 0;
    }
    bool lookup_object = (state->kind == NODE_DNS_LOOKUP && !state->all)
        || state->kind == NODE_DNS_LOOKUP_SERVICE;
    dns_pending_free(state);
    dns_settle(vm, roots[0], roots[1], mal_value_is_undefined(roots[2]) ? mal_value_new_null() : roots[2],
        roots + 3, count, lookup_object);
    mal_async_context_scope_exit(vm, &scope);
    mal_gc_unroot(&root);
#if MAL_REALMS
    mal_realm_switch(vm, saved_realm);
#endif
    mal_host_task_release(&host->tasks, &task);
    return true;
}

static void dns_install_async(void) {
    if (dns_installed) return;
    mal_gc_register_root_source(dns_scan_roots, nullptr);
    mal_host_register_macrotask_drain(dns_drain, nullptr, MAL_HOST_DRAIN_SHARED);
    dns_installed = true;
}

/* Starts `job` and returns the settled-later promise, or undefined for a callback. */
static MalValue dns_start(MalVm *vm, NodeDnsJob *job, NodeDnsPending *state, bool promise) {
    MalValue result = promise ? dns_new_promise(vm) : mal_value_new_undefined();
    MalRootSpan root;
    mal_gc_root(&root, &result, 1);
    if (promise && mal_value_is_undefined(result)) goto failed;
    if (!mal_vm_register_runtime_cleanup(vm, dns_pending_cleanup)) {
        mal_vm_throw_allocation_error(vm);
        goto failed;
    }
    if (!mal_value_is_undefined(state->resolver) && !dns_open_cancel_pipe(job, state)) {
        MalValue error = mal_node_dns_system_error(vm, state->syscall, EAI_SYSTEM, errno, state->host);
        if (vm->completion.kind != MAL_COMPLETION_THROW) {
            vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_THROW, .value = error};
        }
        goto failed;
    }
    dns_install_async();
    state->vm = vm;
    state->promise = result;
    state->async_context = mal_async_context_capture(vm);
#if MAL_REALMS
    state->realm = vm->current_realm;
#endif
    usize retained_bytes = sizeof *job;
    if (job->servers != nullptr && job->servers != job->inline_servers) {
        if (job->server_count > (SIZE_MAX - retained_bytes) / sizeof(NodeDnsEndpoint)) {
            mal_vm_throw_allocation_error(vm);
            goto failed;
        }
        retained_bytes += job->server_count * sizeof(NodeDnsEndpoint);
    }
    MalBlockingWorkReservation reservation = {0};
    if (mal_host(vm) == nullptr
        || !mal_blocking_work_reserve(mal_host(vm), retained_bytes, &reservation)
        || !mal_blocking_work_start(mal_host(vm), dns_job_run, job, dns_job_free,
            &reservation, &state->operation, false)) {
        mal_blocking_work_reservation_release(&reservation);
        mal_node_throw_plain_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "DNS work could not be scheduled", "EAGAIN");
        goto failed;
    }
    state->next = dns_pending;
    dns_pending = state;
    mal_gc_unroot(&root);
    return result;
failed:
    dns_job_free(job);
    dns_pending_free(state);
    if (mal_value_is_promise_object(result) && vm->completion.kind == MAL_COMPLETION_THROW) {
        MalValue error = vm->completion.value;
        vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
        dns_settle_promise(vm, result, true, error);
    }
    mal_gc_unroot(&root);
    return result;
}

static MalValue dns_get(MalVm *vm, MalValue object, const char *name, bool *ok) {
    MalValue value = mal_value_new_undefined();
    *ok = mal_vm_get_property(vm, object, mal_intrinsic_string_key(vm, (const byte *) name), &value);
    return value;
}

static void dns_throw_one_of(MalVm *vm, const char *name, const char *choices, MalValue value) {
    char received[320];
    if (!mal_node_describe_received(vm, value, received, sizeof received)) return;
    // validateOneOf prints the received value as inspect does, not as a type.
    const char *shown = strncmp(received, "type ", 5) == 0 && strchr(received, '(') != nullptr
        ? strchr(received, '(') + 1 : received;
    char message[640];
    snprintf(message, sizeof message, "The %s '%s' must be one of: %s. Received %.*s",
        strchr(name, '.') != nullptr ? "property" : "argument", name, choices,
        shown != received ? (int) (strlen(shown) - 1) : (int) strlen(shown), shown);
    mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, message, "ERR_INVALID_ARG_VALUE");
}

static bool dns_family(MalVm *vm, MalValue value, const char *name, int *out) {
    if (mal_value_is_string(value)) {
        MalString *string = mal_value_to_string(value);
        if (mal_string_equals_ascii(string, "IPv4")) { *out = 4; return true; }
        if (mal_string_equals_ascii(string, "IPv6")) { *out = 6; return true; }
    }
    if (mal_ops_is_number(value)) {
        f64 number = mal_ops_number_as_f64(value);
        if (number == 0 || number == 4 || number == 6) {
            *out = (int) number;
            return true;
        }
    }
    dns_throw_one_of(vm, name, "0, 4, 6", value);
    return false;
}

static bool dns_boolean_option(MalVm *vm, MalValue options, const char *name, bool *out, bool *present) {
    bool ok;
    MalValue value = dns_get(vm, options, name, &ok);
    *present = false;
    if (!ok) return false;
    if (mal_value_is_nil(value)) return true;
    if (!mal_value_is_boolean(value)) {
        char property[32];
        snprintf(property, sizeof property, "options.%s", name);
        mal_node_throw_invalid_arg_type(vm, property, "of type boolean", value);
        return false;
    }
    *out = mal_value_is_truthy(value);
    *present = true;
    return true;
}

static bool dns_order_value(MalVm *vm, MalValue value, const char *name, NodeDnsOrder *out) {
    if (mal_value_is_string(value)) {
        MalString *string = mal_value_to_string(value);
        if (mal_string_equals_ascii(string, "verbatim")) { *out = NODE_DNS_ORDER_VERBATIM; return true; }
        if (mal_string_equals_ascii(string, "ipv4first")) { *out = NODE_DNS_ORDER_IPV4_FIRST; return true; }
        if (mal_string_equals_ascii(string, "ipv6first")) { *out = NODE_DNS_ORDER_IPV6_FIRST; return true; }
    }
    dns_throw_one_of(vm, name, "'verbatim', 'ipv4first', 'ipv6first'", value);
    return false;
}

static MalValue dns_lookup_impl(MalVm *vm, const MalValue *args, i32 argc, bool promise) {
    MalValue hostname = argc > 0 ? args[0] : mal_value_new_undefined();
    MalValue options = argc > 1 ? args[1] : mal_value_new_undefined();
    MalValue callback = argc > 2 ? args[2] : mal_value_new_undefined();
    int family = 0, flags = 0;
    bool all = false, present;
    NodeDnsOrder order = dns_default_order;
    if (mal_value_is_truthy(hostname) && !mal_value_is_string(hostname)) {
        mal_node_throw_invalid_arg_type(vm, "hostname", "of type string", hostname);
        return mal_value_new_undefined();
    }
    if (!promise && mal_value_is_callable(options)) {
        callback = options;
    } else if (mal_ops_is_number(options)) {
        if (!promise && !mal_value_is_callable(callback)) {
            mal_node_throw_invalid_arg_type(vm, "callback", "of type function", callback);
            return mal_value_new_undefined();
        }
        if (!dns_family(vm, options, "family", &family)) return mal_value_new_undefined();
    } else if (!mal_value_is_undefined(options) && !mal_value_is_object(options)) {
        if (!promise && !mal_value_is_callable(argc == 2 ? options : callback)) {
            mal_node_throw_invalid_arg_type(vm, "callback", "of type function", argc == 2 ? options : callback);
            return mal_value_new_undefined();
        }
        mal_node_throw_invalid_arg_type(vm, "options", "of type object or integer", options);
        return mal_value_new_undefined();
    } else {
        if (!promise && !mal_value_is_callable(callback)) {
            mal_node_throw_invalid_arg_type(vm, "callback", "of type function", callback);
            return mal_value_new_undefined();
        }
        if (mal_value_is_object(options)) {
            bool ok;
            MalValue hints = dns_get(vm, options, "hints", &ok);
            if (!ok) return mal_value_new_undefined();
            if (!mal_value_is_nil(hints)) {
                if (!mal_node_validate_number(vm, hints, "options.hints")) return mal_value_new_undefined();
                flags = (int) mal_ops_number_to_uint32(mal_ops_number_as_f64(hints));
                if ((flags & ~(AI_ADDRCONFIG | AI_ALL | AI_V4MAPPED)) != 0) {
                    char message[96];
                    snprintf(message, sizeof message, "Invalid argument: hints");
                    mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, message, "ERR_INVALID_ARG_VALUE");
                    return mal_value_new_undefined();
                }
            }
            MalValue family_value = dns_get(vm, options, "family", &ok);
            if (!ok) return mal_value_new_undefined();
            if (!mal_value_is_nil(family_value) && !dns_family(vm, family_value, "options.family", &family)) {
                return mal_value_new_undefined();
            }
            if (!dns_boolean_option(vm, options, "all", &all, &present)) return mal_value_new_undefined();
            bool verbatim;
            if (!dns_boolean_option(vm, options, "verbatim", &verbatim, &present)) return mal_value_new_undefined();
            if (present) order = verbatim ? NODE_DNS_ORDER_VERBATIM : NODE_DNS_ORDER_IPV4_FIRST;
            MalValue order_value = dns_get(vm, options, "order", &ok);
            if (!ok) return mal_value_new_undefined();
            if (!mal_value_is_nil(order_value) && !dns_order_value(vm, order_value, "options.order", &order)) {
                return mal_value_new_undefined();
            }
        }
    }
    if (!mal_value_is_truthy(hostname)) {
        char received[320];
        if (!mal_node_describe_received(vm, hostname, received, sizeof received)) return mal_value_new_undefined();
        const char *shown = strncmp(received, "type ", 5) == 0 && strchr(received, '(') != nullptr
            ? strchr(received, '(') + 1 : received;
        char message[400];
        snprintf(message, sizeof message,
            "The argument 'hostname' must be a non-empty string. Received %.*s",
            shown != received ? (int) (strlen(shown) - 1) : (int) strlen(shown), shown);
        mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, message, "ERR_INVALID_ARG_VALUE");
        return mal_value_new_undefined();
    }
    int literal = mal_node_dns_ip_literal(hostname, AF_UNSPEC, 0, nullptr);
    if (literal != 0) {
        MalValue roots[] = {callback, mal_value_new_null(), mal_value_new_undefined(),
            mal_value_new_undefined()};
        MalRootSpan root;
        mal_gc_root(&root, roots, countof(roots));
        i32 count = 2;
        if (all) {
            MalArrayObject *list = mal_intrinsic_new_dense_array(vm, 0);
            roots[2] = mal_value_from_array_object(list);
            roots[3] = mal_value_from_object(mal_intrinsic_new_object(vm));
            dns_set(vm, roots[3], "address", hostname);
            dns_set(vm, roots[3], "family", mal_value_from_i32(literal));
            mal_array_object_store(list, mal_key_index(0), roots[3]);
            count = 1;
        } else {
            roots[2] = hostname;
            roots[3] = mal_value_from_i32(literal);
        }
        MalValue result = mal_value_new_undefined();
        if (promise) {
            result = dns_new_promise(vm);
            if (!mal_value_is_undefined(result)) {
                roots[1] = result;
                dns_settle(vm, roots[0], roots[1], mal_value_new_null(), roots + 2, count, !all);
            }
        } else {
            roots[0] = mal_value_from_bound_function_object(mal_bound_function_object_new(&vm->heap,
                mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]), callback,
                MAL_VALUE_UNDEFINED, roots + 1, 1 + count));
            mal_vm_enqueue_next_tick(vm, roots[0]);
            result = mal_value_from_object(mal_intrinsic_new_object(vm));
        }
        mal_gc_unroot(&root);
        return result;
    }
    usize host_length;
    char *host = dns_c_string(vm, hostname, &host_length);
    if (host == nullptr) return mal_value_new_undefined();
    if (strlen(host) != host_length) {
        free(host);
        mal_node_dns_throw_null_bytes(vm, "The argument 'hostname'", hostname);
        return mal_value_new_undefined();
    }
    NodeDnsPending *state = dns_pending_new();
    if (state == nullptr) {
        free(host);
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    state->kind = NODE_DNS_LOOKUP;
    state->all = all;
    state->order = order;
    state->callback = promise ? mal_value_new_undefined() : callback;
    NodeDnsJob *job = dns_job_new();
    state->syscall = strdup("getaddrinfo");
    state->host = strdup(host);
    if (job == nullptr || state->syscall == nullptr || state->host == nullptr) {
        free(job);
        free(host);
        dns_pending_free(state);
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    job->kind = NODE_DNS_LOOKUP;
    job->host = host;
    job->family = family;
    job->flags = flags;
    MalValue started = dns_start(vm, job, state, promise);
    if (promise || vm->completion.kind == MAL_COMPLETION_THROW) return started;
    return mal_value_from_object(mal_intrinsic_new_object(vm));
}

static MalValue dns_lookup(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver, (void) new_target, (void) callee;
    return dns_lookup_impl(vm, args, argc, false);
}

void mal_node_dns_call_lookup(MalVm *vm, MalValue lookup, bool method, MalValue hostname,
    MalValue options, MalValue callback) {
    MalValue undefined = mal_value_new_undefined();
    MalValue roots[] = {hostname, options, callback, lookup, undefined};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (mal_value_is_nil(lookup)) {
        roots[4] = mal_node_module_get_cached(vm, "node:dns");
        if (mal_value_is_undefined(roots[4])) {
            dns_lookup_impl(vm, roots, 3, false);
            goto done;
        }
        if (!mal_vm_get_static(vm, roots[4], (const byte *) "lookup", &roots[3])) goto done;
    }
    mal_vm_call_value(vm, roots[3], method ? roots[4] : undefined, roots, 3);
done:
    mal_gc_unroot(&root);
}

static MalValue dns_promises_lookup(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver, (void) new_target, (void) callee;
    return dns_lookup_impl(vm, args, argc, true);
}

static MalValue dns_query_settings(MalValue resolver, MalValue callee);

static MalValue dns_name_info(MalVm *vm, MalValue resolver, MalValue callee, const MalValue *args, i32 argc,
    NodeDnsKind kind, bool promise) {
    MalValue address = argc > 0 ? args[0] : mal_value_new_undefined();
    MalValue callback = mal_value_new_undefined();
    int port = 0;
    if (kind == NODE_DNS_LOOKUP_SERVICE) {
        if (argc < 2) {
            mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                "The \"address\", \"port\", and \"callback\" arguments must be specified",
                "ERR_MISSING_ARGS");
            return mal_value_new_undefined();
        }
        f64 number;
        if (!mal_node_validate_integer(vm, args[1], "port", 0, 65535, &number)) return mal_value_new_undefined();
        port = (int) number;
        callback = argc > 2 ? args[2] : mal_value_new_undefined();
    } else {
        callback = argc > 1 ? args[1] : mal_value_new_undefined();
    }
    if (!mal_value_is_string(address)) {
        mal_node_throw_invalid_arg_type(vm, kind == NODE_DNS_REVERSE ? "ip" : "address", "of type string", address);
        return mal_value_new_undefined();
    }
    if (!promise && !mal_value_is_callable(callback)) {
        mal_node_throw_invalid_arg_type(vm, "callback", "of type function", callback);
        return mal_value_new_undefined();
    }
    usize host_length;
    char *host = dns_c_string(vm, address, &host_length);
    if (host == nullptr) return dns_setup_failure(vm, promise);
    // Node's lookupService validates the whole string; its reverse passes the text before a NUL.
    bool null_byte = kind != NODE_DNS_REVERSE && strlen(host) != host_length;
    if (null_byte || dns_ip_family(host) == 0) {
        char received[600];
        dns_received(vm, address, received, sizeof received);
        char message[800];
        snprintf(message, sizeof message, "The argument '%s' is invalid. Received %s",
            kind == NODE_DNS_REVERSE ? "ip" : "address", received);
        free(host);
        mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, message, "ERR_INVALID_ARG_VALUE");
        return mal_value_new_undefined();
    }
    NodeDnsPending *state = dns_pending_new();
    NodeDnsJob *job = dns_job_new();
    if (state != nullptr) {
        state->syscall = strdup(kind == NODE_DNS_REVERSE ? "getHostByAddr" : "getnameinfo");
        state->host = strdup(host);
    }
    if (state == nullptr || job == nullptr || state->syscall == nullptr || state->host == nullptr) {
        free(job);
        free(host);
        if (state != nullptr) dns_pending_free(state);
        mal_vm_throw_allocation_error(vm);
        return dns_setup_failure(vm, promise);
    }
    state->kind = kind == NODE_DNS_REVERSE ? NODE_DNS_QUERY : kind;
    state->callback = promise ? mal_value_new_undefined() : callback;
    state->resolver = resolver;
    job->kind = kind;
    job->host = host;
    job->port = port;
    if (kind == NODE_DNS_REVERSE) {
        job->rrtype = DNS_T_PTR;
        if (!dns_snapshot_servers(vm, job, dns_query_settings(resolver, callee))) {
            dns_job_free(job);
            dns_pending_free(state);
            return dns_setup_failure(vm, promise);
        }
    }
    return dns_start(vm, job, state, promise);
}

static MalValue dns_lookup_service(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver, (void) new_target, (void) callee;
    return dns_name_info(vm, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED, args, argc, NODE_DNS_LOOKUP_SERVICE, false);
}

static MalValue dns_promises_lookup_service(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver, (void) new_target, (void) callee;
    return dns_name_info(vm, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED, args, argc, NODE_DNS_LOOKUP_SERVICE, true);
}

enum {
    DNS_QUERY_PROMISE = 1 << 0,
    DNS_QUERY_RESOLVER = 1 << 1,
};

static i32 dns_query_flags(MalValue callee) {
    return mal_value_to_i32(mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 1));
}

static MalValue dns_query_owner(MalValue receiver, i32 flags) {
    return (flags & DNS_QUERY_RESOLVER) != 0 && mal_value_is_object(receiver) ? receiver : mal_value_new_undefined();
}

static MalValue dns_query_settings(MalValue resolver, MalValue callee) {
    if (mal_value_is_object(resolver)) {
        MalPropertyLookup property = mal_object_get_own(mal_value_to_object(resolver),
            mal_key_from_value(dns_resolver_servers_key));
        return property.present ? property.desc.value : MAL_VALUE_UNDEFINED;
    }
    return mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 2);
}

static MalValue dns_reverse(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) new_target;
    i32 flags = dns_query_flags(callee);
    MalValue resolver = dns_query_owner(receiver, flags);
    return dns_name_info(vm, resolver, callee, args, argc, NODE_DNS_REVERSE,
        (flags & DNS_QUERY_PROMISE) != 0);
}

static MalValue dns_resolve_typed(MalVm *vm, MalValue resolver, MalValue callee, const MalValue *args, i32 argc,
    MalString *rrtype, bool promise) {
    MalValue hostname = argc > 0 ? args[0] : mal_value_new_undefined();
    MalValue options = mal_value_new_undefined();
    MalValue callback = mal_value_new_undefined();
    if (argc > 1 && mal_value_is_callable(args[argc - 1]) && !promise) {
        callback = args[argc - 1];
        if (argc > 2) options = args[1];
    } else if (argc > 1) {
        options = args[1];
    }
    if (!mal_value_is_string(hostname)) {
        mal_node_throw_invalid_arg_type(vm, "name", "of type string", hostname);
        return mal_value_new_undefined();
    }
    if (!promise && !mal_value_is_callable(callback)) {
        mal_node_throw_invalid_arg_type(vm, "callback", "of type function", callback);
        return mal_value_new_undefined();
    }
    bool ttl = false, present;
    if (mal_value_is_object(options) && !dns_boolean_option(vm, options, "ttl", &ttl, &present)) {
        return mal_value_new_undefined();
    }
    int query_type = dns_query_type(rrtype);
    usize host_length;
    char *host = dns_c_string(vm, hostname, &host_length);
    if (host == nullptr) return dns_setup_failure(vm, promise);
    char syscall[32];
    usize type_length = 0;
    byte *type_utf8 = mal_string_to_utf8(rrtype, &type_length);
    if (type_utf8 == nullptr) {
        free(host);
        mal_vm_throw_allocation_error(vm);
        return dns_setup_failure(vm, promise);
    }
    snprintf(syscall, sizeof syscall, "query%c%.*s", type_length > 0 ? type_utf8[0] : 'A',
        type_length > 1 ? (int) type_length - 1 : 0, type_length > 1 ? (const char *) type_utf8 + 1 : "");
    for (char *c = syscall + 6; *c != '\0'; c++) {
        if (*c >= 'A' && *c <= 'Z') *c = (char) (*c - 'A' + 'a');
    }
    free(type_utf8);
    NodeDnsPending *state = dns_pending_new();
    if (state != nullptr) {
        state->syscall = strdup(syscall);
        state->host = strdup(host);
    }
    if (state == nullptr || state->syscall == nullptr || state->host == nullptr) {
        free(host);
        if (state != nullptr) dns_pending_free(state);
        mal_vm_throw_allocation_error(vm);
        return dns_setup_failure(vm, promise);
    }
    state->kind = NODE_DNS_QUERY;
    state->ttl = ttl;
    state->callback = promise ? mal_value_new_undefined() : callback;
    state->resolver = resolver;
    // ANY is not queried: most servers refuse it (RFC 8482). A name holding U+0000 is no DNS
    // name the transport can encode, and querying the prefix before it would answer for another.
    bool null_byte = strlen(host) != host_length;
    if (query_type == 0 || null_byte) {
        MalValue roots[] = {callback, mal_value_new_undefined(), mal_value_new_undefined()};
        MalRootSpan root;
        mal_gc_root(&root, roots, countof(roots));
        roots[2] = null_byte ? dns_exception_n(vm, state->syscall, "ENOTFOUND", 0, host, host_length)
            : dns_exception(vm, state->syscall, "ENOTIMP", 0, state->host);
        free(host);
        dns_pending_free(state);
        MalValue result = mal_value_new_undefined();
        if (promise) {
            result = dns_new_promise(vm);
            if (!mal_value_is_undefined(result)) {
                dns_settle_promise(vm, result, true, roots[2]);
            }
        } else {
            MalValue bound;
            MalValue bind_args[] = {mal_value_new_undefined(), roots[2]};
            if (mal_vm_get_property(vm, roots[0], mal_intrinsic_string_key(vm, (const byte *) "bind"), &bound)
                && mal_value_is_callable(bound)) {
                MalCompletion bound_call = mal_vm_call_value(vm, bound, roots[0], bind_args, 2);
                if (bound_call.kind == MAL_COMPLETION_NORMAL) {
                    mal_vm_enqueue_reaction_job(vm, bound_call.value, false, mal_value_new_undefined(),
                        mal_value_new_undefined(), mal_value_new_undefined());
                }
            }
        }
        mal_gc_unroot(&root);
        return result;
    }
    NodeDnsJob *job = dns_job_new();
    if (job == nullptr) {
        free(host);
        dns_pending_free(state);
        mal_vm_throw_allocation_error(vm);
        return dns_setup_failure(vm, promise);
    }
    job->kind = state->kind;
    job->host = host;
    job->rrtype = query_type;
    if (!dns_snapshot_servers(vm, job, dns_query_settings(resolver, callee))) {
        dns_job_free(job);
        dns_pending_free(state);
        return dns_setup_failure(vm, promise);
    }
    return dns_start(vm, job, state, promise);
}

static MalValue dns_resolve_fixed(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) new_target;
    i32 flags = dns_query_flags(callee);
    MalValue type = mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0);
    MalValue resolver = dns_query_owner(receiver, flags);
    return dns_resolve_typed(vm, resolver, callee, args, argc, mal_value_to_string(type),
        (flags & DNS_QUERY_PROMISE) != 0);
}

/* lib/dns.js and lib/internal/dns/promises.js resolve(): the callback form takes a
 * function in place of rrtype, the promise form defaults an undefined rrtype to 'A'. */
static MalValue dns_resolve(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) new_target;
    i32 flags = dns_query_flags(callee);
    bool promise = (flags & DNS_QUERY_PROMISE) != 0;
    MalValue rrtype = argc > 1 ? args[1] : mal_value_new_undefined();
    MalValue callback = argc > 2 ? args[2] : mal_value_new_undefined();
    if (!mal_value_is_string(rrtype)) {
        if ((promise && mal_value_is_undefined(rrtype)) || (!promise && mal_value_is_callable(rrtype))) {
            callback = rrtype;
            rrtype = mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) "A"));
        } else {
            mal_node_throw_invalid_arg_type(vm, "rrtype", "of type string", rrtype);
            return mal_value_new_undefined();
        }
    }
    MalValue rooted[] = {rrtype, callback};
    MalRootSpan root;
    mal_gc_root(&root, rooted, countof(rooted));
    static const char *const known[] = {"A", "AAAA", "ANY", "CAA", "CNAME", "MX", "NAPTR", "NS",
        "PTR", "SOA", "SRV", "TLSA", "TXT"};
    bool valid = false;
    for (usize i = 0; i < countof(known); i++) {
        if (mal_string_equals_ascii(mal_value_to_string(rooted[0]), known[i])) valid = true;
    }
    MalValue result = mal_value_new_undefined();
    if (!valid) {
        char received[320];
        if (!mal_node_describe_received(vm, rooted[0], received, sizeof received)) {
            mal_gc_unroot(&root);
            return mal_value_new_undefined();
        }
        char message[400];
        snprintf(message, sizeof message, "The argument 'rrtype' is invalid. Received %s", received);
        mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, message, "ERR_INVALID_ARG_VALUE");
    } else {
        MalValue shifted[] = {argc > 0 ? args[0] : mal_value_new_undefined(), rooted[1]};
        MalValue resolver = dns_query_owner(receiver, flags);
        result = dns_resolve_typed(vm, resolver, callee, shifted, promise ? 1 : 2,
            mal_value_to_string(rooted[0]), promise);
    }
    mal_gc_unroot(&root);
    return result;
}

static void dns_clear_system_servers(void) {
    free(dns_servers);
    dns_servers = nullptr;
    dns_server_count = 0;
    dns_servers_loaded = false;
}

static void dns_configuration_free(MalVm *vm) {
    if (vm != dns_configuration_vm) return;
    dns_configuration_vm = nullptr;
    dns_default_settings = MAL_VALUE_UNDEFINED;
    dns_resolver_servers_key = MAL_VALUE_UNDEFINED;
    dns_clear_system_servers();
}

static bool dns_configuration_init(MalVm *vm) {
    if (dns_configuration_vm == vm) return true;
    if (!mal_vm_register_runtime_cleanup(vm, dns_configuration_free)) {
        mal_vm_throw_allocation_error(vm);
        return false;
    }
    dns_install_async();
    dns_configuration_vm = vm;
    dns_default_settings = MAL_VALUE_UNDEFINED;
    dns_resolver_servers_key = mal_value_from_symbol(mal_symbol_new_private(&vm->heap));
    return true;
}

static bool dns_load_servers(MalVm *vm) {
    if (dns_servers_loaded) return true;
    dns_servers_loaded = true;
    FILE *file = fopen("/etc/resolv.conf", "r");
    if (file == nullptr) return true;
    char line[512];
    usize capacity = 0;
    while (fgets(line, sizeof line, file) != nullptr) {
        char address[64];
        if (sscanf(line, " nameserver %63s", address) != 1 || dns_ip_family(address) == 0) continue;
        if (dns_server_count == capacity) {
            usize maximum = SIZE_MAX / sizeof(NodeDnsServer);
            if (capacity == maximum) goto failed;
            capacity = capacity == 0 ? DNS_INLINE_SERVERS : capacity > maximum / 2 ? maximum : capacity * 2;
            NodeDnsServer *grown = realloc(dns_servers, capacity * sizeof(NodeDnsServer));
            if (grown == nullptr) goto failed;
            dns_servers = grown;
        }
        NodeDnsServer *server = &dns_servers[dns_server_count++];
        strcpy(server->address, address);
        server->port = 53;
    }
    fclose(file);
    return true;
failed:
    fclose(file);
    dns_clear_system_servers();
    mal_vm_throw_allocation_error(vm);
    return false;
}

static bool dns_configuration(MalVm *vm, MalValue configuration, const byte **servers, usize *count) {
    if (mal_value_is_array_buffer_object(configuration)) {
        const MalArrayBufferObject *buffer = mal_value_to_array_buffer_object(configuration);
        *servers = buffer->data;
        *count = buffer->byte_length / sizeof(NodeDnsServer);
        return true;
    }
    if (!dns_load_servers(vm)) return false;
    *servers = (const byte *) dns_servers;
    *count = dns_server_count;
    return true;
}

static MalValue dns_get_servers(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) args, (void) argc, (void) new_target;
    const byte *servers;
    usize count;
    MalValue settings = dns_query_settings(dns_query_owner(receiver, dns_query_flags(callee)), callee);
    if (!dns_configuration(vm, settings, &servers, &count)) {
        return mal_value_new_undefined();
    }
    MalArrayObject *list = mal_intrinsic_new_dense_array(vm, 0);
    MalValue result = mal_value_from_array_object(list);
    MalRootSpan root;
    mal_gc_root(&root, &result, 1);
    for (usize i = 0; i < count; i++) {
        NodeDnsServer setting;
        memcpy(&setting, servers + i * sizeof setting, sizeof setting);
        char text[INET6_ADDRSTRLEN + 16];
        bool v6 = dns_ip_family(setting.address) == 6;
        if (setting.port == 53) snprintf(text, sizeof text, "%s", setting.address);
        else snprintf(text, sizeof text, v6 ? "[%s]:%d" : "%s:%d", setting.address, setting.port);
        mal_array_object_store(list, mal_key_index((u32) i), dns_string(vm, text));
    }
    mal_gc_unroot(&root);
    return result;
}

static void dns_install_queries(MalVm *vm, MalObject *target, bool promise, bool resolver, MalValue settings);

static MalValue dns_set_servers(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) new_target;
    MalValue list = argc > 0 ? args[0] : mal_value_new_undefined();
    if (!mal_value_is_array_object(list)) {
        mal_node_throw_invalid_arg_type(vm, "servers", "an instance of Array", list);
        return mal_value_new_undefined();
    }
    u32 length = mal_array_object_length(mal_value_to_array_object(list));
    if (length > UINT32_MAX / sizeof(NodeDnsServer)) {
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    u32 bytes = length * (u32) sizeof(NodeDnsServer);
    MalArrayBufferObject *buffer = mal_array_buffer_object_new(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_BUFFER_PROTOTYPE]), bytes, bytes, false, false);
    if (buffer == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    MalValue roots[] = {list, mal_value_new_undefined(), mal_value_from_object(&buffer->object)};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    for (u32 i = 0; i < length; i++) {
        if (!mal_vm_get_property(vm, roots[0], mal_key_index(i), &roots[1])) goto failed;
        MalValue item = roots[1];
        char name[32];
        snprintf(name, sizeof name, "servers[%u]", i);
        if (!mal_value_is_string(item)) {
            mal_node_throw_invalid_arg_type(vm, name, "of type string", item);
            goto failed;
        }
        usize text_length;
        char *text = dns_c_string(vm, item, &text_length);
        if (text == nullptr) goto failed;
        if (strlen(text) != text_length) {
            free(text);
            char message[800];
            char received[600];
            dns_received(vm, item, received, sizeof received);
            snprintf(message, sizeof message, "Invalid IP address: %.*s", (int) strlen(received) - 2, received + 1);
            mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, message, "ERR_INVALID_IP_ADDRESS");
            goto failed;
        }
        // "[v6]:port" and "v4:port" carry a port; a bare address uses 53.
        char *address = text;
        int port = 53;
        if (address[0] == '[') {
            address++;
            char *end = strchr(address, ']');
            if (end != nullptr) {
                *end = '\0';
                if (end[1] == ':') port = atoi(end + 2);
            }
        } else if (strchr(address, ':') == strrchr(address, ':') && strchr(address, ':') != nullptr) {
            char *colon = strchr(address, ':');
            *colon = '\0';
            port = atoi(colon + 1);
        }
        if (dns_ip_family(address) == 0) {
            char message[320];
            snprintf(message, sizeof message, "Invalid IP address: %s", text);
            free(text);
            mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, message, "ERR_INVALID_IP_ADDRESS");
            goto failed;
        }
        NodeDnsServer parsed = {.port = port};
        strcpy(parsed.address, address);
        buffer = mal_value_to_array_buffer_object(roots[2]);
        memcpy(buffer->data + (usize) i * sizeof parsed, &parsed, sizeof parsed);
        free(text);
    }
    i32 flags = dns_query_flags(callee);
    MalValue resolver = dns_query_owner(receiver, flags);
    if (mal_value_is_object(resolver)) {
        MalPropertyDesc desc = mal_intrinsic_data_desc(roots[2], MAL_PROPERTY_WRITABLE);
        mal_object_define_own(mal_value_to_object(resolver), mal_key_from_value(dns_resolver_servers_key), &desc);
    } else if ((flags & DNS_QUERY_RESOLVER) == 0) {
        dns_default_settings = roots[2];
        // Replace the exports so previously captured query functions keep their original servers.
        if ((flags & DNS_QUERY_PROMISE) == 0) {
            MalValue module = mal_node_module_get_cached(vm, "node:dns");
            if (mal_value_is_object(module)) dns_install_queries(vm, mal_value_to_object(module), false, false, roots[2]);
        }
        MalValue module = mal_node_module_get_cached(vm, "node:dns/promises");
        if (mal_value_is_object(module)) dns_install_queries(vm, mal_value_to_object(module), true, false, roots[2]);
    }
failed:
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static MalValue dns_get_default_result_order(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver, (void) args, (void) argc, (void) new_target, (void) callee;
    static const char *const names[] = {"verbatim", "ipv4first", "ipv6first"};
    return mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) names[dns_default_order]));
}

static MalValue dns_set_default_result_order(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver, (void) new_target, (void) callee;
    NodeDnsOrder order;
    if (dns_order_value(vm, argc > 0 ? args[0] : mal_value_new_undefined(), "dnsOrder", &order)) {
        dns_default_order = order;
    }
    return mal_value_new_undefined();
}

static MalValue dns_resolver_constructor(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) receiver;
    (void) args;
    (void) argc;
    MalValue target = mal_value_is_undefined(new_target) ? callee : new_target;
    MalValue prototype_value = mal_vm_function_prototype(vm, target);
    MalObject *prototype = mal_value_is_object(prototype_value)
        ? mal_value_to_object(prototype_value)
        : mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]);
    return mal_value_from_object(mal_object_new(&vm->heap, prototype));
}

static MalValue dns_resolver_cancel(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) args, (void) argc, (void) new_target, (void) callee;
    MalHost *host = mal_host(vm);
    if (host == nullptr || !mal_value_is_object(receiver)) return mal_value_new_undefined();
    for (NodeDnsPending *state = dns_pending; state != nullptr; state = state->next) {
        if (state->vm == vm && state->resolver == receiver && !state->cancelled) {
            // A worker result may already be queued. The drain still delivers cancellation,
            // and the host task owns and releases any discarded result.
            state->cancelled = mal_blocking_work_cancel(host, state->operation);
            if (state->cancelled) {
                // Closing the write end wakes the worker without sharing its network socket.
                close(state->cancel_fd);
                state->cancel_fd = -1;
            }
        }
    }
    return mal_value_new_undefined();
}

static void dns_define_function(MalVm *vm, MalObject *target, const char *name, i32 length,
    MalNativeFunctionCallback callback, const MalValue *slots, i32 slot_count) {
    MalValue function = mal_value_from_native_function_object(
        mal_native_function_object_new_with_slots_arity(&vm->heap,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_ascii(vm, (const byte *) name), length, callback, slots, slot_count));
    MalRootSpan root;
    mal_gc_root(&root, &function, 1);
    mal_intrinsic_define_data(vm, target, (const byte *) name, function, DNS_VISIBLE);
    mal_gc_unroot(&root);
}

/* Installs the query API shared by the module, Resolver.prototype and their promise forms. */
static void dns_install_queries(MalVm *vm, MalObject *target, bool promise, bool resolver, MalValue settings) {
    MalValue flags = mal_value_from_i32((promise ? DNS_QUERY_PROMISE : 0) | (resolver ? DNS_QUERY_RESOLVER : 0));
    MalValue slots[] = {MAL_VALUE_UNDEFINED, flags, settings};
    MalRootSpan root;
    mal_gc_root(&root, slots, countof(slots));
    static const struct {
        const char *name;
        const char *type;
    } typed[] = {
        {"resolve4", "A"}, {"resolve6", "AAAA"}, {"resolveAny", "ANY"}, {"resolveCaa", "CAA"},
        {"resolveCname", "CNAME"}, {"resolveMx", "MX"}, {"resolveNaptr", "NAPTR"},
        {"resolveNs", "NS"}, {"resolvePtr", "PTR"}, {"resolveSoa", "SOA"}, {"resolveSrv", "SRV"},
        {"resolveTlsa", "TLSA"}, {"resolveTxt", "TXT"},
    };
    for (usize i = 0; i < countof(typed); i++) {
        slots[0] = mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) typed[i].type));
        dns_define_function(vm, target, typed[i].name, 2, dns_resolve_fixed, slots, countof(slots));
    }
    slots[0] = MAL_VALUE_UNDEFINED;
    dns_define_function(vm, target, "resolve", promise ? 2 : 3, dns_resolve, slots, countof(slots));
    dns_define_function(vm, target, "reverse", 2, dns_reverse, slots, countof(slots));
    dns_define_function(vm, target, "getServers", 0, dns_get_servers, slots, countof(slots));
    mal_gc_unroot(&root);
}

static MalValue dns_build_resolver(MalVm *vm, bool promise) {
    MalValue roots[] = {mal_value_from_object(mal_intrinsic_new_object(vm)), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue flags[] = {MAL_VALUE_UNDEFINED, mal_value_from_i32(DNS_QUERY_RESOLVER | (promise ? DNS_QUERY_PROMISE : 0))};
    dns_install_queries(vm, mal_value_to_object(roots[0]), promise, true, MAL_VALUE_UNDEFINED);
    dns_define_function(vm, mal_value_to_object(roots[0]), "setServers", 1, dns_set_servers, flags, countof(flags));
    dns_define_function(vm, mal_value_to_object(roots[0]), "cancel", 0, dns_resolver_cancel, nullptr, 0);
    MalNativeFunctionObject *resolver = mal_native_function_object_new_arity(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_ascii(vm, (const byte *) "Resolver"), 0, dns_resolver_constructor);
    mal_native_function_object_set_constructor(resolver);
    roots[1] = mal_value_from_native_function_object(resolver);
    mal_intrinsic_define_data(vm, (MalObject *) resolver, (const byte *) "prototype", roots[0],
        MAL_PROPERTY_NONE);
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[0]), (const byte *) "constructor", roots[1],
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    mal_gc_unroot(&root);
    return roots[1];
}

/* Fills a module object: the lookup family, the query API, a Resolver and Node's constants. */
static void dns_fill_module(MalVm *vm, MalObject *module, bool promise) {
    dns_define_function(vm, module, "lookup", promise ? 2 : 3,
        promise ? dns_promises_lookup : dns_lookup, nullptr, 0);
    dns_define_function(vm, module, "lookupService", promise ? 2 : 3,
        promise ? dns_promises_lookup_service : dns_lookup_service, nullptr, 0);
    dns_define_function(vm, module, "getDefaultResultOrder", 0, dns_get_default_result_order, nullptr, 0);
    dns_define_function(vm, module, "setDefaultResultOrder", 1, dns_set_default_result_order, nullptr, 0);
    MalValue flags[] = {MAL_VALUE_UNDEFINED, mal_value_from_i32(promise ? DNS_QUERY_PROMISE : 0)};
    dns_install_queries(vm, module, promise, false, dns_default_settings);
    dns_define_function(vm, module, "setServers", 1, dns_set_servers, flags, countof(flags));
    MalValue resolver = dns_build_resolver(vm, promise);
    MalRootSpan root;
    mal_gc_root(&root, &resolver, 1);
    mal_intrinsic_define_data(vm, module, (const byte *) "Resolver", resolver, DNS_VISIBLE);
    mal_gc_unroot(&root);
    static const char *const codes[] = {"NODATA", "FORMERR", "SERVFAIL", "NOTFOUND", "NOTIMP",
        "REFUSED", "BADQUERY", "BADNAME", "BADFAMILY", "BADRESP", "CONNREFUSED", "TIMEOUT", "EOF",
        "FILE", "NOMEM", "DESTRUCTION", "BADSTR", "BADFLAGS", "NONAME", "BADHINTS",
        "NOTINITIALIZED", "LOADIPHLPAPI", "ADDRGETNETWORKPARAMS", "CANCELLED"};
    for (usize i = 0; i < countof(codes); i++) {
        char value[32];
        snprintf(value, sizeof value, "E%s", codes[i]);
        mal_intrinsic_define_data(vm, module, (const byte *) codes[i],
            mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) value)), DNS_VISIBLE);
    }
    if (!promise) {
        mal_intrinsic_define_data(vm, module, (const byte *) "ADDRCONFIG", mal_value_from_i32(AI_ADDRCONFIG), DNS_VISIBLE);
        mal_intrinsic_define_data(vm, module, (const byte *) "ALL", mal_value_from_i32(AI_ALL), DNS_VISIBLE);
        mal_intrinsic_define_data(vm, module, (const byte *) "V4MAPPED", mal_value_from_i32(AI_V4MAPPED), DNS_VISIBLE);
    }
}

static MalValue dns_promises_module(MalVm *vm) {
    MalValue cached = mal_node_module_get_cached(vm, "node:dns/promises");
    if (!mal_value_is_undefined(cached)) return cached;
    MalValue module = mal_value_from_object(mal_intrinsic_new_object(vm));
    MalRootSpan root;
    mal_gc_root(&root, &module, 1);
    dns_fill_module(vm, mal_value_to_object(module), true);
    mal_node_module_publish(vm, "node:dns/promises", nullptr, 0, module);
    mal_gc_unroot(&root);
    return module;
}

void mal_host_install_node_dns(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count,
    const MalHostLaunchContext *launch) {
    if (!dns_configuration_init(vm)) return;
    if (mal_node_module_install_cached(vm, "node:dns", slots, count)) return;
    (void) launch;
    MalValue roots[] = {mal_value_from_object(mal_intrinsic_new_object(vm)), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    dns_fill_module(vm, mal_value_to_object(roots[0]), false);
    roots[1] = dns_promises_module(vm);
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[0]), (const byte *) "promises", roots[1],
        DNS_VISIBLE);
    mal_node_module_publish(vm, "node:dns", slots, count, roots[0]);
    mal_gc_unroot(&root);
}

void mal_host_install_node_dns_promises(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count,
    const MalHostLaunchContext *launch) {
    (void) launch;
    if (!dns_configuration_init(vm)) return;
    if (mal_node_module_install_cached(vm, "node:dns/promises", slots, count)) return;
    MalValue module = dns_promises_module(vm);
    MalRootSpan root;
    mal_gc_root(&root, &module, 1);
    mal_node_module_publish(vm, "node:dns/promises", slots, count, module);
    mal_gc_unroot(&root);
}

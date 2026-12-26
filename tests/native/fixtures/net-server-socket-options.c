#include "intrinsics.h"
#include "mal_poc.h"
#include "vm.h"

#include <dirent.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <stdlib.h>
#include <sys/socket.h>

static int socket_option(int fd, int level, int option) {
    int value;
    socklen_t length = sizeof(value);
    return getsockopt(fd, level, option, &value, &length) == 0 ? value : -1;
}

static MalValue read_socket_option(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) vm; (void) receiver; (void) argc; (void) new_target; (void) callee;
    DIR *fds = opendir("/proc/self/fd");
    if (fds == NULL) return mal_value_from_i32(-1);
    int result = -1;
    for (struct dirent *entry = readdir(fds); entry != NULL; entry = readdir(fds)) {
        char *end;
        long fd = strtol(entry->d_name, &end, 10);
        if (*end != '\0') continue;
        struct sockaddr_in local, peer;
        socklen_t local_length = sizeof(local), peer_length = sizeof(peer);
        if (getsockname((int) fd, (struct sockaddr *) &local, &local_length) != 0
            || local.sin_family != AF_INET || ntohs(local.sin_port) != mal_value_to_i32(args[0])
            || getpeername((int) fd, (struct sockaddr *) &peer, &peer_length) != 0) continue;
        switch (mal_value_to_i32(args[1])) {
        case 0: result = socket_option((int) fd, IPPROTO_TCP, TCP_NODELAY); break;
        case 1: result = socket_option((int) fd, SOL_SOCKET, SO_KEEPALIVE); break;
        case 2: result = socket_option((int) fd, IPPROTO_TCP, TCP_KEEPIDLE); break;
        }
        break;
    }
    closedir(fds);
    return mal_value_from_i32(result);
}

int main(int argc, char **argv) {
    MalPocIsolate *isolate = mal_poc_isolate_new(argc, argv);
    MalVm *vm = mal_poc_isolate_vm(isolate);
    mal_intrinsic_define_method_n(vm, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_GLOBAL_THIS]),
        "readSocketOption", 2, read_socket_option);
    int status = mal_poc_isolate_run(isolate);
    mal_poc_isolate_free(isolate);
    return status;
}

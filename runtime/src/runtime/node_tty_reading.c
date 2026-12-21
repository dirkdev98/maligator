#include "node_tty_reading.h"

#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <sys/stat.h>
#include <unistd.h>

#include "intrinsics.h"
#include "node_child_process.h"
#include "node_stream.h"
#include "node_tty.h"

static MalValue tty_reading_prototype_parent(MalVm *vm) {
    mal_host_install_node_stream(vm, nullptr, 0, nullptr);
    return vm->completion.kind == MAL_COMPLETION_THROW
        ? mal_value_new_undefined() : vm->intrinsics[MAL_INTRINSIC_NODE_READABLE_PROTOTYPE];
}

/*
 * As libuv does, a terminal is read through a descriptor of its own, opened by name,
 * so it can be non-blocking without changing the file description the shell shares;
 * a read the event loop wakes for then never blocks, even when another process took
 * the input first. -1 when the terminal cannot be reopened.
 */
static int tty_reading_reopen(int fd) {
    char name[PATH_MAX];
    struct stat terminal;
    if (ttyname_r(fd, name, sizeof name) != 0 || fstat(fd, &terminal) != 0) return -1;
    int reader;
    do {
        reader = open(name, O_RDONLY | O_NOCTTY | O_NONBLOCK | O_CLOEXEC);
    } while (reader < 0 && errno == EINTR);
    if (reader < 0) return -1;
    // The name of a pseudo-terminal's master side opens its slave or a new pair.
    struct stat reopened;
    if (fstat(reader, &reopened) != 0 || reopened.st_rdev != terminal.st_rdev) {
        close(reader);
        return -1;
    }
    return reader;
}

/* Node's ReadStream has highWaterMark 0: it reads only what a consumer asks for. */
static MalValue tty_reading_open(MalVm *vm, int fd, MalValue new_target) {
    int reader = tty_reading_reopen(fd);
    return reader >= 0 ? mal_node_fd_readable(vm, reader, true, new_target, 0)
                       : mal_node_fd_readable(vm, fd, false, new_target, 0);
}

static const MalNodeTtyReading tty_reading = {
    .prototype_parent = tty_reading_prototype_parent,
    .open = tty_reading_open,
    .set_referenced = mal_node_fd_readable_set_referenced,
};

void mal_host_install_node_tty_reading(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count, const MalHostLaunchContext *launch) {
    (void) vm; (void) slots; (void) count; (void) launch;
    mal_node_tty_set_reading(&tty_reading);
}

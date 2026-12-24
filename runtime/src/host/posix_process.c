/* NSIG and Darwin's F_SETNOSIGPIPE, and glibc's posix_spawn extensions. */
#if defined(__APPLE__)
#define _DARWIN_C_SOURCE
#elif !defined(_GNU_SOURCE)
#define _GNU_SOURCE
#endif

#include "posix_process.h"

#include <errno.h>
#include <pthread.h>
#include <signal.h>
#include <spawn.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <unistd.h>

#include <fcntl.h>
#include <limits.h>
#include <poll.h>
#include <stdlib.h>
#include <stdio.h>
#include <sys/wait.h>
#include <time.h>

#if defined(__APPLE__)
#include <crt_externs.h>
#else
extern char **environ;
#endif

/* ---------------------------------------------------------------------------
 * Small helpers.
 * --------------------------------------------------------------------------- */

static usize mal_proc_cstr_len(const char *s) {
    usize n = 0;
    while (s[n] != '\0') {
        n++;
    }
    return n;
}

static bool mal_proc_has_slash(const char *s) {
    for (usize i = 0; s[i] != '\0'; i++) {
        if (s[i] == '/') {
            return true;
        }
    }
    return false;
}

/* Value of NAME in a NULL-terminated envp, or NULL when absent. */
static const char *mal_proc_env_value(char *const *envp, const char *name) {
    usize name_len = mal_proc_cstr_len(name);
    for (usize i = 0; envp[i] != NULL; i++) {
        const char *e = envp[i];
        usize j = 0;
        while (j < name_len && e[j] == name[j]) {
            j++;
        }
        if (j == name_len && e[j] == '=') {
            return e + name_len + 1;
        }
    }
    return NULL;
}

static int mal_proc_set_cloexec(int fd) {
    int flags = fcntl(fd, F_GETFD, 0);
    if (flags < 0) {
        return -1;
    }
    return fcntl(fd, F_SETFD, flags | FD_CLOEXEC);
}

static int mal_proc_set_nonblock(int fd) {
    int flags = fcntl(fd, F_GETFL, 0);
    if (flags < 0) {
        return -1;
    }
    return fcntl(fd, F_SETFL, flags | O_NONBLOCK);
}

/* Keep pipe endpoints away from dup2's standard-stream targets. pipe() may
 * return 0/1/2 when the parent closed stdio; retaining those numbers lets an
 * earlier stream dup overwrite a later stream. */
static int mal_proc_move_above_stdio(int fd) {
    if (fd > STDERR_FILENO) {
        return fd;
    }
    int moved = fcntl(fd, F_DUPFD_CLOEXEC, STDERR_FILENO + 1);
    if (moved < 0) {
        return -1;
    }
    close(fd);
    return moved;
}

/* A pipe with both ends close-on-exec (darwin lacks pipe2). */
static int mal_proc_make_pipe(int fds[2]) {
    if (pipe(fds) != 0) {
        return -1;
    }
    for (usize i = 0; i < 2; i++) {
        int moved = mal_proc_move_above_stdio(fds[i]);
        if (moved < 0) {
            int e = errno;
            close(fds[0]);
            close(fds[1]);
            fds[0] = fds[1] = -1;
            errno = e;
            return -1;
        }
        fds[i] = moved;
    }
    if (mal_proc_set_cloexec(fds[0]) != 0 || mal_proc_set_cloexec(fds[1]) != 0) {
        int e = errno;
        close(fds[0]);
        close(fds[1]);
        fds[0] = fds[1] = -1;
        errno = e;
        return -1;
    }
    return 0;
}

static void mal_proc_close_pipe(int fds[2]) {
    if (fds[0] >= 0) {
        close(fds[0]);
        fds[0] = -1;
    }
    if (fds[1] >= 0) {
        close(fds[1]);
        fds[1] = -1;
    }
}

/* ---------------------------------------------------------------------------
 * Launching. posix_spawn runs no code of this process in the child, so it doesn't pay
 * for the page tables of a large heap as fork does, and it returns once the child has
 * become the program or could not.
 * --------------------------------------------------------------------------- */

/* Descriptors of this process for the streams of a child, -1 for a mode without one. */
typedef struct MalProcStreams {
    int stdio[3];
    int ipc;
} MalProcStreams;

static int mal_proc_add_actions(
    posix_spawn_file_actions_t *actions, const MalProcRequest *req, const MalProcStreams *streams
) {
    const MalProcStdio modes[3] = {req->stdin_mode, req->stdout_mode, req->stderr_mode};
    int error = 0;
    for (int target = 0; target < 3 && error == 0; target++) {
        if (modes[target] == MAL_PROC_STDIO_IGNORE) {
            error = posix_spawn_file_actions_addopen(
                actions, target, "/dev/null", target == STDIN_FILENO ? O_RDONLY : O_WRONLY, 0);
        } else if (modes[target] != MAL_PROC_STDIO_INHERIT) {
            error = posix_spawn_file_actions_adddup2(actions, streams->stdio[target], target);
        }
    }
    if (error == 0 && streams->ipc >= 0) {
        error = posix_spawn_file_actions_adddup2(actions, streams->ipc, req->ipc_index);
    }
    if (error == 0 && req->cwd != nullptr) {
        error = posix_spawn_file_actions_addchdir_np(actions, req->cwd);
    }
    return error;
}

/* The program starts with every signal at its default and none blocked, whatever this
 * process handles, ignores or blocks. */
static int mal_proc_set_attributes(posix_spawnattr_t *attributes, const MalProcRequest *req) {
    sigset_t all;
    sigset_t none;
    sigfillset(&all);
    sigemptyset(&none);
    int error = posix_spawnattr_setsigdefault(attributes, &all);
    if (error == 0) error = posix_spawnattr_setsigmask(attributes, &none);
    if (error == 0) {
        error = posix_spawnattr_setflags(attributes, (short) (POSIX_SPAWN_SETSIGDEF |
            POSIX_SPAWN_SETSIGMASK | (req->detached ? POSIX_SPAWN_SETSID : 0)));
    }
    return error;
}

/* Starts `req->file`, looked up on the child's PATH, which posix_spawnp wouldn't use. */
static int mal_proc_spawn_file(
    const MalProcRequest *req, char *const *envp, const posix_spawn_file_actions_t *actions,
    const posix_spawnattr_t *attributes, pid_t *pid
) {
    if (mal_proc_has_slash(req->file)) {
        return posix_spawn(pid, req->file, actions, attributes, req->argv, envp);
    }

    const char *path = mal_proc_env_value(envp, "PATH");
    if (path == nullptr) path = "/usr/bin:/bin";

    char buf[PATH_MAX];
    usize file_len = mal_proc_cstr_len(req->file);
    int found = ENOENT;
    for (const char *segment = path;;) {
        const char *end = segment;
        while (*end != '\0' && *end != ':') end++;
        /* An empty segment (leading/trailing/`::`) means the current directory. */
        const char *directory = end == segment ? "." : segment;
        usize directory_len = end == segment ? 1 : (usize) (end - segment);
        if (directory_len + 1 + file_len + 1 <= (usize) sizeof(buf)) {
            memcpy(buf, directory, directory_len);
            buf[directory_len] = '/';
            memcpy(buf + directory_len + 1, req->file, file_len + 1);
            int error = posix_spawn(pid, buf, actions, attributes, req->argv, envp);
            /* Remember a permission failure but keep looking for a runnable match. */
            if (error == EACCES) found = EACCES;
            else if (error != ENOENT && error != ENOTDIR) return error;
        } else if (found == ENOENT) {
            found = ENAMETOOLONG;
        }
        if (*end == '\0') break;
        segment = end + 1;
    }
    // A working directory that is a file fails every attempt, as if PATH had one.
    struct stat directory;
    if (found == ENOENT && req->cwd != nullptr && stat(req->cwd, &directory) == 0
        && !S_ISDIR(directory.st_mode)) return ENOTDIR;
    return found;
}

/* Starts the program of `req`. Returns 0 with its PID, or an errno. */
static int mal_proc_launch(
    const MalProcRequest *req, char *const *envp, const MalProcStreams *streams, pid_t *pid
) {
    posix_spawn_file_actions_t actions;
    posix_spawnattr_t attributes;
    int error = posix_spawn_file_actions_init(&actions);
    if (error != 0) return error;
    error = posix_spawnattr_init(&attributes);
    if (error == 0) {
        error = mal_proc_add_actions(&actions, req, streams);
        if (error == 0) error = mal_proc_set_attributes(&attributes, req);
        if (error == 0) error = mal_proc_spawn_file(req, envp, &actions, &attributes, pid);
        (void) posix_spawnattr_destroy(&attributes);
    }
    (void) posix_spawn_file_actions_destroy(&actions);
    return error;
}

static char *const *mal_proc_environment(const MalProcRequest *req) {
    if (req->envp != nullptr) return req->envp;
#if defined(__APPLE__)
    return *_NSGetEnviron();
#else
    return environ;
#endif
}

/* libuv-style stdio channel: a stream socket pair, so writes can suppress SIGPIPE
 * per call and the child sees a full-duplex descriptor as it does under Node. */
static int mal_proc_make_channel(int fds[2]) {
    if (socketpair(AF_UNIX, SOCK_STREAM, 0, fds) != 0) {
        return -1;
    }
    for (usize i = 0; i < 2; i++) {
        int moved = mal_proc_move_above_stdio(fds[i]);
        if (moved < 0 || mal_proc_set_cloexec(moved) != 0) {
            int e = errno;
            close(moved >= 0 ? moved : fds[i]);
            if (i == 0) close(fds[1]); else close(fds[0]);
            fds[0] = fds[1] = -1;
            errno = e;
            return -1;
        }
        fds[i] = moved;
    }
#if defined(SO_NOSIGPIPE)
    int one = 1;
    (void) setsockopt(fds[0], SOL_SOCKET, SO_NOSIGPIPE, &one, sizeof(one));
#endif
    // BSD kernels give stream socket pairs 8 KiB buffers, and the sender's send buffer
    // bounds what may wait in its peer, so a busy child stalled every 8 KiB and each
    // read returned that much: about 1.4 GiB/s where 256 KiB moves over 20 GiB/s.
    // Linux defaults to about that size already. A refusal leaves the default.
    int buffer_size = 256 * 1024;
    for (usize i = 0; i < 2; i++) {
        (void) setsockopt(fds[i], SOL_SOCKET, SO_SNDBUF, &buffer_size, sizeof(buffer_size));
        (void) setsockopt(fds[i], SOL_SOCKET, SO_RCVBUF, &buffer_size, sizeof(buffer_size));
    }
    if (mal_proc_set_nonblock(fds[0]) != 0) {
        int e = errno;
        mal_proc_close_pipe(fds);
        errno = e;
        return -1;
    }
    return 0;
}

static int mal_proc_child_fd(const MalProcRequest *req, int index, MalProcStdio mode, int channel) {
    if (mode == MAL_PROC_STDIO_PIPE) return channel;
    if (mode == MAL_PROC_STDIO_FD) return req->stdio_fd[index];
    return -1;
}

static void mal_proc_close_stdio_copies(int copies[3]) {
    for (int i = 0; i < 3; i++) {
        if (copies[i] >= 0) close(copies[i]);
        copies[i] = -1;
    }
}

static int mal_proc_prepare_stdio(const MalProcRequest *req, MalProcRequest *prepared, int copies[3]) {
    *prepared = *req;
    const MalProcStdio modes[3] = {req->stdin_mode, req->stdout_mode, req->stderr_mode};
    // Snapshot borrowed descriptors before opening pipes: standard descriptors can
    // cross, and a closed supplied descriptor must not become an internal pipe.
    for (int i = 0; i < 3; i++) {
        if (modes[i] != MAL_PROC_STDIO_FD) continue;
        int flags;
        do { flags = fcntl(req->stdio_fd[i], F_GETFD); } while (flags < 0 && errno == EINTR);
        if (flags < 0) return -1;
    }
    for (int i = 0; i < 3; i++) {
        if (modes[i] != MAL_PROC_STDIO_FD) continue;
        int fd;
        do { fd = fcntl(req->stdio_fd[i], F_DUPFD_CLOEXEC, STDERR_FILENO + 1); }
        while (fd < 0 && errno == EINTR);
        if (fd < 0) {
            int error = errno;
            mal_proc_close_stdio_copies(copies);
            errno = error;
            return -1;
        }
        copies[i] = fd;
        prepared->stdio_fd[i] = fd;
    }
    return 0;
}

/* The environment of a child with an IPC channel, whose first entry names its descriptor. */
static char **mal_proc_ipc_environment(char *const *envp, const char *descriptor) {
    usize count = 0;
    while (envp[count] != nullptr) count++;
    char **result = calloc(count + 3, sizeof(char *));
    if (result == nullptr) return nullptr;
    usize length = 0;
    for (usize i = 0; i < count; i++) {
        if (strncmp(envp[i], "NODE_CHANNEL_FD=", sizeof("NODE_CHANNEL_FD=") - 1) != 0
            && strncmp(envp[i], "NODE_CHANNEL_SERIALIZATION_MODE=", sizeof("NODE_CHANNEL_SERIALIZATION_MODE=") - 1) != 0)
            result[length++] = envp[i];
    }
    result[length++] = (char *) descriptor;
    result[length] = "NODE_CHANNEL_SERIALIZATION_MODE=json";
    return result;
}

int mal_proc_spawn(const MalProcRequest *req, MalProcChild *child) {
    *child = (MalProcChild) {.ipc_fd = -1, .stdio = {-1, -1, -1}};
    MalProcRequest prepared;
    int stdio_copies[3] = {-1, -1, -1};
    if (mal_proc_prepare_stdio(req, &prepared, stdio_copies) != 0) {
        child->launch_errno = errno;
        return -1;
    }
    req = &prepared;
    int channels[3][2] = {{-1, -1}, {-1, -1}, {-1, -1}};
    int ipc[2] = {-1, -1};
    char **ipc_environment = nullptr;
    char *const *envp = mal_proc_environment(req);
    char descriptor[48];
    const MalProcStdio modes[3] = {req->stdin_mode, req->stdout_mode, req->stderr_mode};
    int error = 0;
    pid_t pid = 0;
    for (int i = 0; i < 3 && error == 0; i++) {
        if (modes[i] == MAL_PROC_STDIO_PIPE && mal_proc_make_channel(channels[i]) != 0) error = errno;
    }
    if (error == 0 && req->ipc) {
        if (mal_proc_make_channel(ipc) != 0) error = errno;
        else if (ipc[1] == req->ipc_index) {
            // Duplicating a descriptor onto itself would leave it closed on exec.
            int moved = fcntl(ipc[1], F_DUPFD_CLOEXEC, ipc[1] + 1);
            if (moved < 0) error = errno;
            else {
                close(ipc[1]);
                ipc[1] = moved;
            }
        }
        snprintf(descriptor, sizeof(descriptor), "NODE_CHANNEL_FD=%d", req->ipc_index);
        ipc_environment = mal_proc_ipc_environment(envp, descriptor);
        if (error == 0 && ipc_environment == nullptr) error = ENOMEM;
        envp = ipc_environment;
    }
    if (error == 0) {
        MalProcStreams streams = {.ipc = ipc[1]};
        for (int i = 0; i < 3; i++) streams.stdio[i] = mal_proc_child_fd(req, i, modes[i], channels[i][1]);
        error = mal_proc_launch(req, envp, &streams, &pid);
    }
    free(ipc_environment);
    mal_proc_close_stdio_copies(stdio_copies);
    for (int i = 0; i < 3; i++) {
        if (channels[i][1] >= 0) close(channels[i][1]);
        child->stdio[i] = channels[i][0];
    }
    if (error != 0) {
        child->launch_errno = error;
        mal_proc_close_pipe(ipc);
        return -1;
    }
    if (ipc[1] >= 0) close(ipc[1]);
    child->ipc_fd = ipc[0];
    child->pid = (int) pid;
    return 0;
}

MalProcResult mal_proc_child_result(const MalProcChild *child, int status, int error) {
    MalProcResult result = {.pid = child->pid, .launched = child->pid > 0,
        .launch_errno = child->launch_errno, .io_errno = error};
    if (error == 0 && child->pid > 0) {
        if (WIFEXITED(status)) {
            result.exited = true;
            result.exit_status = WEXITSTATUS(status);
        } else if (WIFSIGNALED(status)) {
            result.signaled = true;
            result.term_signal = WTERMSIG(status);
        }
    }
    return result;
}

static void *mal_proc_reap_detached(void *data) {
    pid_t pid = (pid_t) (intptr_t) data;
    while (waitpid(pid, nullptr, 0) < 0 && errno == EINTR) {}
    return nullptr;
}

void mal_proc_detach(MalProcChild *child) {
    if (child->pid <= 0 || child->reaped) return;
    pid_t pid = (pid_t) child->pid;
    pid_t waited;
    do { waited = waitpid(pid, nullptr, WNOHANG); } while (waited < 0 && errno == EINTR);
    if (waited != 0) return;
    // Teardown transfers only PID ownership; the reaper cannot touch the VM or kill inherited commands.
    pthread_t reaper;
    if (pthread_create(&reaper, nullptr, mal_proc_reap_detached, (void *) (intptr_t) pid) == 0) {
        pthread_detach(reaper);
    }
}

bool mal_proc_kill(const MalProcChild *child, int signal) {
    return child->pid > 0 && !child->reaped && kill((pid_t) child->pid, signal) == 0;
}

/* ---------------------------------------------------------------------------
 * Parent side: concurrent stdin feed + stdout/stderr drain, then reap.
 * --------------------------------------------------------------------------- */

static bool mal_proc_buf_append(byte **data, usize *len, usize *cap, const byte *src, usize n) {
    if (n > SIZE_MAX - *len - 1) {
        return false;
    }
    if (*len + n + 1 > *cap) {
        usize ncap = *cap != 0 ? *cap : 256;
        while (*len + n + 1 > ncap) {
            if (ncap > SIZE_MAX / 2) {
                ncap = *len + n + 1;
                break;
            }
            ncap *= 2;
        }
        byte *grown = realloc(*data, ncap);
        if (grown == NULL) {
            return false;
        }
        *data = grown;
        *cap = ncap;
    }
    memcpy(*data + *len, src, n);
    *len += n;
    (*data)[*len] = '\0';
    return true;
}

/* Drain `fd` until EAGAIN or EOF. Returns `fd` while it stays open, -1 once it is
 * closed (EOF or error); a real read error is reported through *io_errno. */
static int mal_proc_read_into(int fd, byte **data, usize *len, usize *cap, int *io_errno) {
    for (;;) {
        byte tmp[4096];
        ssize_t r = read(fd, tmp, sizeof(tmp));
        if (r > 0) {
            if (!mal_proc_buf_append(data, len, cap, tmp, (usize) r)) {
                *io_errno = ENOMEM;
                close(fd);
                return -1;
            }
            continue;
        }
        if (r == 0) {
            close(fd);
            return -1;
        }
        if (errno == EINTR) {
            continue;
        }
        if (errno == EAGAIN || errno == EWOULDBLOCK) {
            return fd;
        }
        *io_errno = errno;
        close(fd);
        return -1;
    }
}

/* The SIGPIPE disposition is process-wide and other isolates rely on it, so a
 * write into a child's closed stdin must report EPIPE without changing it.
 * Darwin raises that SIGPIPE at the process, where any thread leaving it
 * unblocked can take it, so it is suppressed on the descriptor. Elsewhere it
 * targets the writing thread, which blocks it for the pump and discards only an
 * instance its own write raised. */
typedef struct MalProcSigpipeGuard {
    sigset_t previous;
    bool blocked;
    bool owns_pending;
} MalProcSigpipeGuard;

static bool mal_proc_sigpipe_begin(int fd, MalProcSigpipeGuard *guard) {
    *guard = (MalProcSigpipeGuard) {0};
#if defined(F_SETNOSIGPIPE)
    return fcntl(fd, F_SETNOSIGPIPE, 1) == 0;
#else
    (void) fd;
    sigset_t sigpipe;
    sigset_t pending;
    sigemptyset(&sigpipe);
    sigaddset(&sigpipe, SIGPIPE);
    if (sigpending(&pending) != 0) {
        return false;
    }
    // Standard signals do not queue: one the caller already had pending absorbs ours.
    guard->owns_pending = !sigismember(&pending, SIGPIPE);
    int mask_error = pthread_sigmask(SIG_BLOCK, &sigpipe, &guard->previous);
    if (mask_error != 0) {
        errno = mask_error;
        return false;
    }
    guard->blocked = true;
    return true;
#endif
}

static void mal_proc_sigpipe_end(MalProcSigpipeGuard *guard, bool broken_pipe) {
#if defined(F_SETNOSIGPIPE)
    (void) guard;
    (void) broken_pipe;
#else
    if (!guard->blocked) {
        return;
    }
    if (broken_pipe && guard->owns_pending) {
        sigset_t sigpipe;
        sigemptyset(&sigpipe);
        sigaddset(&sigpipe, SIGPIPE);
        struct timespec now = {0};
        while (sigtimedwait(&sigpipe, nullptr, &now) < 0 && errno == EINTR) {}
    }
    (void) pthread_sigmask(SIG_SETMASK, &guard->previous, nullptr);
    guard->blocked = false;
#endif
}

/* Push the pending stdin bytes. Returns `fd` while more remains, -1 once done or
 * the child closed its read end (EPIPE is benign — the child simply ignored stdin). */
static int mal_proc_write_from(
    int fd, const byte *buf, usize len, usize *off, bool *broken_pipe, int *io_errno
) {
    for (;;) {
        usize remain = len - *off;
        if (remain == 0) {
            close(fd);
            return -1;
        }
        ssize_t w = write(fd, buf + *off, remain);
        if (w > 0) {
            *off += (usize) w;
            continue;
        }
        if (errno == EINTR) {
            continue;
        }
        if (errno == EAGAIN || errno == EWOULDBLOCK) {
            return fd;
        }
        if (errno == EPIPE) {
            *broken_pipe = true;
        } else {
            *io_errno = errno;
        }
        close(fd);
        return -1;
    }
}

static i64 mal_proc_now_ms(void) {
    struct timespec now;
    clock_gettime(CLOCK_MONOTONIC, &now);
    return (i64) now.tv_sec * 1000 + now.tv_nsec / 1000000;
}

/* Run the parent I/O loop until the child's pipes are drained, or until it is
 * killed for exceeding `timeout_ms` or `max_buffer`. */
static void mal_proc_pump(
    const MalProcRequest *req, pid_t pid, int in_fd, int out_fd, int err_fd, MalProcResult *out
) {
    i64 deadline = req->timeout_ms > 0 ? mal_proc_now_ms() + req->timeout_ms : 0;
    int kill_signal = req->kill_signal != 0 ? req->kill_signal : SIGTERM;
    if (in_fd >= 0 && (req->input == NULL || req->input_len == 0)) {
        close(in_fd); /* nothing to send: hand the child immediate EOF on stdin */
        in_fd = -1;
    }
    MalProcSigpipeGuard sigpipe = {0};
    bool broken_pipe = false;
    if (in_fd >= 0 && !mal_proc_sigpipe_begin(in_fd, &sigpipe)) {
        out->io_errno = errno;
        goto close_fds;
    }
    int fds[] = {in_fd, out_fd, err_fd};
    for (usize i = 0; i < sizeof(fds) / sizeof(fds[0]); i++) {
        if (fds[i] >= 0 && mal_proc_set_nonblock(fds[i]) != 0) {
            out->io_errno = errno;
            goto close_fds;
        }
    }

    usize out_cap = 0;
    usize err_cap = 0;
    usize in_off = 0;

    // A killed child's pipes are abandoned rather than drained, as libuv does:
    // grandchildren may hold them open indefinitely.
    bool killed = false;
    while (!killed && (in_fd >= 0 || out_fd >= 0 || err_fd >= 0)) {
        struct pollfd pfds[3];
        int which[3];
        nfds_t n = 0;
        if (in_fd >= 0) {
            pfds[n] = (struct pollfd) {.fd = in_fd, .events = POLLOUT};
            which[n] = 0;
            n++;
        }
        if (out_fd >= 0) {
            pfds[n] = (struct pollfd) {.fd = out_fd, .events = POLLIN};
            which[n] = 1;
            n++;
        }
        if (err_fd >= 0) {
            pfds[n] = (struct pollfd) {.fd = err_fd, .events = POLLIN};
            which[n] = 2;
            n++;
        }

        int wait_ms = -1;
        if (deadline != 0) {
            i64 remaining = deadline - mal_proc_now_ms();
            wait_ms = remaining <= 0 ? 0 : remaining > INT_MAX ? INT_MAX : (int) remaining;
        }
        int r = poll(pfds, n, wait_ms);
        if (r < 0) {
            if (errno == EINTR) {
                continue;
            }
            out->io_errno = errno;
            break;
        }
        if (r == 0 && deadline != 0 && mal_proc_now_ms() >= deadline) {
            (void) kill(pid, kill_signal);
            out->timed_out = true;
            killed = true;
            break;
        }

        for (nfds_t i = 0; i < n; i++) {
            if (pfds[i].revents == 0) {
                continue;
            }
            switch (which[i]) {
                case 0:
                    in_fd = mal_proc_write_from(
                        in_fd, req->input, req->input_len, &in_off, &broken_pipe, &out->io_errno);
                    break;
                case 1:
                    out_fd = mal_proc_read_into(out_fd, &out->stdout_data, &out->stdout_len, &out_cap, &out->io_errno);
                    break;
                case 2:
                    err_fd = mal_proc_read_into(err_fd, &out->stderr_data, &out->stderr_len, &err_cap, &out->io_errno);
                    break;
                default:
                    break;
            }
            if (req->max_buffer != 0 && !killed && out->stdout_len + out->stderr_len > req->max_buffer) {
                (void) kill(pid, kill_signal);
                out->buffer_exceeded = true;
                killed = true;
            }
        }
    }

close_fds:
    if (in_fd >= 0) {
        close(in_fd);
    }
    if (out_fd >= 0) {
        close(out_fd);
    }
    if (err_fd >= 0) {
        close(err_fd);
    }
    mal_proc_sigpipe_end(&sigpipe, broken_pipe);
}

int mal_proc_run(const MalProcRequest *req, MalProcResult *out) {
    memset(out, 0, sizeof(*out));
    MalProcRequest prepared;
    int stdio_copies[3] = {-1, -1, -1};
    if (mal_proc_prepare_stdio(req, &prepared, stdio_copies) != 0) {
        out->launch_errno = errno;
        return -1;
    }
    req = &prepared;

    const MalProcStdio modes[3] = {req->stdin_mode, req->stdout_mode, req->stderr_mode};
    int pipes[3][2] = {{-1, -1}, {-1, -1}, {-1, -1}};
    MalProcStreams streams = {.ipc = -1};
    for (int i = 0; i < 3; i++) {
        if (modes[i] == MAL_PROC_STDIO_PIPE && mal_proc_make_pipe(pipes[i]) != 0) out->io_errno = errno;
        // The child reads its standard input and writes the other two.
        streams.stdio[i] = mal_proc_child_fd(req, i, modes[i], pipes[i][i == 0 ? 0 : 1]);
    }
    pid_t pid = 0;
    if (out->io_errno == 0) {
        out->launch_errno = mal_proc_launch(req, mal_proc_environment(req), &streams, &pid);
    }
    mal_proc_close_stdio_copies(stdio_copies);
    if (out->io_errno != 0 || out->launch_errno != 0) {
        for (int i = 0; i < 3; i++) mal_proc_close_pipe(pipes[i]);
        return -1;
    }
    for (int i = 0; i < 3; i++) {
        int *child_end = &pipes[i][i == 0 ? 0 : 1];
        if (*child_end >= 0) close(*child_end);
        *child_end = -1;
    }

    out->pid = (int) pid;
    /* It closes every descriptor it gets. */
    mal_proc_pump(req, pid, pipes[0][1], pipes[1][0], pipes[2][0], out);

    int status = 0;
    pid_t w;
    do {
        w = waitpid(pid, &status, 0);
    } while (w < 0 && errno == EINTR);
    if (w < 0 && out->io_errno == 0) {
        out->io_errno = errno;
    }

    out->launched = true;
    if (w >= 0 && WIFEXITED(status)) {
        out->exited = true;
        out->exit_status = WEXITSTATUS(status);
    } else if (w >= 0 && WIFSIGNALED(status)) {
        out->signaled = true;
        out->term_signal = WTERMSIG(status);
    }
    return out->io_errno == 0 ? 0 : -1;
}

void mal_proc_result_dispose(MalProcResult *out) {
    free(out->stdout_data);
    free(out->stderr_data);
    out->stdout_data = NULL;
    out->stderr_data = NULL;
    out->stdout_len = 0;
    out->stderr_len = 0;
}

const char *mal_proc_signal_name(int sig) {
    switch (sig) {
        case SIGHUP:
            return "SIGHUP";
        case SIGINT:
            return "SIGINT";
        case SIGQUIT:
            return "SIGQUIT";
        case SIGILL:
            return "SIGILL";
        case SIGTRAP:
            return "SIGTRAP";
        case SIGABRT:
            return "SIGABRT";
        case SIGFPE:
            return "SIGFPE";
        case SIGKILL:
            return "SIGKILL";
        case SIGBUS:
            return "SIGBUS";
        case SIGSEGV:
            return "SIGSEGV";
        case SIGSYS:
            return "SIGSYS";
        case SIGPIPE:
            return "SIGPIPE";
        case SIGALRM:
            return "SIGALRM";
        case SIGTERM:
            return "SIGTERM";
        case SIGURG:
            return "SIGURG";
        case SIGSTOP:
            return "SIGSTOP";
        case SIGTSTP:
            return "SIGTSTP";
        case SIGCONT:
            return "SIGCONT";
        case SIGCHLD:
            return "SIGCHLD";
        case SIGUSR1:
            return "SIGUSR1";
        case SIGUSR2:
            return "SIGUSR2";
        default:
            return NULL;
    }
}


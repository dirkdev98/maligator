#pragma once

#include "./defaults.h"

/*
 * Child processes (host layer).
 *
 * A thin, engine-neutral POSIX wrapper the `node:child_process` runtime layer
 * sits on: it knows only C strings, fds, and byte buffers — no MalValue, no GC,
 * no JS. It launches an executable with posix_spawn (never a shell), wires up its
 * descriptors per the requested modes, drains the child's output and feeds
 * stdin concurrently (so a child that fills one pipe while the parent blocks on
 * another never deadlocks), and reports how the child terminated. The program starts
 * with every signal at its default and an empty mask, whatever the spawning thread
 * blocked. The descriptors a child receives are kept above the ones it gets them as, so
 * that no assignment overwrites the source of a later one.
 */

/* What one of the child's descriptors is connected to. */
typedef enum MalProcStdio {
    MAL_PROC_STDIO_PIPE = 0, /* a channel to the parent */
    MAL_PROC_STDIO_INHERIT,  /* the parent's descriptor of the same number */
    MAL_PROC_STDIO_IGNORE,   /* /dev/null for a standard stream, else nothing */
    MAL_PROC_STDIO_FD,       /* the parent's `fd` */
    MAL_PROC_STDIO_IPC,      /* a duplex JSON channel, only for an asynchronous spawn */
} MalProcStdio;

typedef struct MalProcStream {
    MalProcStdio mode;
    int fd;
} MalProcStream;

/* A fully-resolved spawn request. All strings are NUL-terminated C strings. */
typedef struct MalProcRequest {
    const char *file;    /* executable; PATH-searched when it contains no '/' */
    char *const *argv;   /* NULL-terminated; argv[0] is conventionally `file` */
    char *const *envp;   /* NULL-terminated environment, or NULL to inherit the parent's */
    const char *cwd;     /* working directory to chdir into, or NULL to keep the parent's */
    const MalProcStream *stdio; /* indexed by the child's descriptor; at least three */
    int stdio_count;
    const byte *input;   /* bytes fed to stdin when it is a PIPE (may be NULL) */
    usize input_len;
    bool detached;       /* lead a new session, so the child outlives the parent's terminal */
    i64 timeout_ms;      /* mal_proc_run kills the child after this long; <= 0 waits forever */
    int kill_signal;     /* signal for timeout and max_buffer kills; 0 selects SIGTERM */
    usize max_buffer;    /* mal_proc_run kills once all output exceeds this; 0 is unlimited */
} MalProcRequest;

/* What the child wrote to one of its descriptors: heap-owned, NUL-terminated, null when nothing. */
typedef struct MalProcCapture {
    byte *data;
    usize len;
    usize cap;
} MalProcCapture;

/* How the child terminated plus any captured output. */
typedef struct MalProcResult {
    bool launched;    /* true once the child image was successfully exec'd */
    int launch_errno; /* errno of the launch failure when !launched */

    bool exited;      /* child terminated by returning / exit() */
    int exit_status;  /* exit code (valid when `exited`) */
    bool signaled;    /* child terminated by an uncaught signal */
    int term_signal;  /* signal number (valid when `signaled`) */

    MalProcCapture *captures; /* indexed by the child's descriptor; null unless launched */
    int capture_count;

    int io_errno; /* errno of a parent-side I/O / wait failure (0 when none) */

    int pid;              /* the launched child's PID */
    bool timed_out;       /* killed because `timeout_ms` elapsed */
    bool buffer_exceeded; /* killed because captured output exceeded `max_buffer` */
} MalProcResult;

/*
 * Launch `req` and wait for it to finish, wiring stdio per the request. Zeroes
 * `*out` first. Returns 0 when the child was launched and reaped — inspect
 * `out->exited` / `out->signaled` / `out->exit_status` / `out->term_signal` for
 * how it ended — and -1 when the child could not be launched or the parent-side
 * machinery failed (then `out->launched` is false and `out->launch_errno` or
 * `out->io_errno` explains why). Captured buffers are heap-owned; release them
 * (and reset the result) with mal_proc_result_dispose.
 */
int mal_proc_run(const MalProcRequest *req, MalProcResult *out);

typedef struct MalProcChild {
    int pid;
    int launch_errno; /* why there is no child, when `pid` is 0 */
    bool reaped;
} MalProcChild;

/* Returns 0 once the child runs the program, or -1 with `launch_errno` set. `ends` receives
 * `stdio_count` parent ends: for PIPE and IPC nonblocking, close-on-exec stream sockets the
 * caller owns, also when the launch failed, and then they are at their end; -1 for the rest. */
int mal_proc_spawn(const MalProcRequest *req, MalProcChild *child, int *ends);
MalProcResult mal_proc_child_result(const MalProcChild *child, int status, int error);
bool mal_proc_kill(const MalProcChild *child, int signal);
void mal_proc_detach(MalProcChild *child);

/* Free any captured buffers held by `out` and clear their pointers. Idempotent. */
void mal_proc_result_dispose(MalProcResult *out);

/* Short name of a signal ("SIGSEGV"), or NULL when the number is unknown. */
const char *mal_proc_signal_name(int sig);

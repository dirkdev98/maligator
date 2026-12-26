#include "posix_signal.h"

#include <errno.h>
#include <signal.h>
#include <stdatomic.h>
#include <string.h>

/* The handler stores through these from an arbitrary interruption point, so the
 * flags must be lock-free; a spin-lock fallback inside a signal handler would
 * deadlock against the thread it interrupted. */
static_assert(ATOMIC_INT_LOCK_FREE == 2, "the pending signals must be lock-free");
static_assert(ATOMIC_POINTER_LOCK_FREE == 2, "signal reactor slot must be lock-free");

/* Every signal with a name is a standard one, below the realtime signals. */
enum { MAL_HOST_SIGNAL_LIMIT = 32 };

/* One bit per signal number. */
static _Atomic(u32) mal_host_signal_pending;
static _Atomic(MalReactor *) mal_host_signal_reactor;
static bool mal_host_signal_installed[MAL_HOST_SIGNAL_LIMIT];
static struct sigaction mal_host_signal_previous[MAL_HOST_SIGNAL_LIMIT];

static const struct {
    const char *name;
    int number;
} mal_host_signal_constants[] = {
#define MAL_SIGNAL_CONSTANT(name) {#name, name},
    MAL_SIGNAL_CONSTANT(SIGHUP)
    MAL_SIGNAL_CONSTANT(SIGINT)
    MAL_SIGNAL_CONSTANT(SIGQUIT)
    MAL_SIGNAL_CONSTANT(SIGILL)
    MAL_SIGNAL_CONSTANT(SIGTRAP)
    MAL_SIGNAL_CONSTANT(SIGABRT)
#ifdef SIGIOT
    MAL_SIGNAL_CONSTANT(SIGIOT)
#endif
    MAL_SIGNAL_CONSTANT(SIGBUS)
    MAL_SIGNAL_CONSTANT(SIGFPE)
    MAL_SIGNAL_CONSTANT(SIGKILL)
    MAL_SIGNAL_CONSTANT(SIGUSR1)
    MAL_SIGNAL_CONSTANT(SIGSEGV)
    MAL_SIGNAL_CONSTANT(SIGUSR2)
    MAL_SIGNAL_CONSTANT(SIGPIPE)
    MAL_SIGNAL_CONSTANT(SIGALRM)
    MAL_SIGNAL_CONSTANT(SIGTERM)
    MAL_SIGNAL_CONSTANT(SIGCHLD)
#ifdef SIGSTKFLT
    MAL_SIGNAL_CONSTANT(SIGSTKFLT)
#endif
    MAL_SIGNAL_CONSTANT(SIGCONT)
    MAL_SIGNAL_CONSTANT(SIGSTOP)
    MAL_SIGNAL_CONSTANT(SIGTSTP)
    MAL_SIGNAL_CONSTANT(SIGTTIN)
    MAL_SIGNAL_CONSTANT(SIGTTOU)
    MAL_SIGNAL_CONSTANT(SIGURG)
    MAL_SIGNAL_CONSTANT(SIGXCPU)
    MAL_SIGNAL_CONSTANT(SIGXFSZ)
    MAL_SIGNAL_CONSTANT(SIGVTALRM)
    MAL_SIGNAL_CONSTANT(SIGPROF)
    MAL_SIGNAL_CONSTANT(SIGWINCH)
#ifdef SIGIO
    MAL_SIGNAL_CONSTANT(SIGIO)
#endif
#ifdef SIGPOLL
    MAL_SIGNAL_CONSTANT(SIGPOLL)
#endif
#ifdef SIGPWR
    MAL_SIGNAL_CONSTANT(SIGPWR)
#endif
#ifdef SIGINFO
    MAL_SIGNAL_CONSTANT(SIGINFO)
#endif
#ifdef SIGSYS
    MAL_SIGNAL_CONSTANT(SIGSYS)
#endif
#undef MAL_SIGNAL_CONSTANT
};

const char *mal_host_signal_constant_name(i32 index) {
    return index >= 0 && (usize) index < countof(mal_host_signal_constants)
        ? mal_host_signal_constants[index].name : nullptr;
}

int mal_host_signal_constant_number(i32 index) {
    return index >= 0 && (usize) index < countof(mal_host_signal_constants)
        ? mal_host_signal_constants[index].number : 0;
}

int mal_host_signal_number_named(const char *name) {
    for (usize i = 0; i < countof(mal_host_signal_constants); i++) {
        if (strcmp(name, mal_host_signal_constants[i].name) == 0) {
            return mal_host_signal_constants[i].number;
        }
    }
    return 0;
}

const char *mal_host_signal_name(int number) {
    // Aliases share a number. The canonical name precedes its aliases.
    for (usize i = 0; i < countof(mal_host_signal_constants); i++) {
        if (mal_host_signal_constants[i].number == number) {
            return mal_host_signal_constants[i].name;
        }
    }
    return nullptr;
}

static bool mal_host_signal_in_range(int number) {
    return number > 0 && number < MAL_HOST_SIGNAL_LIMIT;
}

/* Async-signal-safe. Flag first, then wake: the event loop rechecks the flags
 * after every reactor wait, and mal_reactor_wake's coalescing flag also keeps
 * mal_reactor_has_pending true, so a delivery that races the loop's idle check
 * still gets one more pass instead of exiting underneath it. */
void mal_host_signal_handler(int signo) {
    int saved_errno = errno;
#if defined(__linux__)
    if (signo == SIGCHLD) mal_reactor_child_signal();
#endif
    atomic_fetch_or_explicit(&mal_host_signal_pending, 1u << signo, memory_order_release);
    MalReactor *reactor =
        atomic_load_explicit(&mal_host_signal_reactor, memory_order_acquire);
    if (reactor != nullptr) {
        (void) mal_reactor_wake(reactor);
    }
    errno = saved_errno;
}

int mal_host_signal_listen(MalReactor *reactor, int number) {
    if (reactor == nullptr || !mal_host_signal_in_range(number)) {
        return EINVAL;
    }
    MalReactor *owner = nullptr;
    if (!atomic_compare_exchange_strong_explicit(&mal_host_signal_reactor, &owner, reactor,
            memory_order_acq_rel, memory_order_acquire) && owner != reactor) return EBUSY;
    if (mal_host_signal_installed[number]) {
        return 0;
    }
    struct sigaction action;
    memset(&action, 0, sizeof action);
    action.sa_handler = mal_host_signal_handler;
    sigemptyset(&action.sa_mask);
    // SA_RESTART keeps an interrupted read/write in the runtime's I/O paths from
    // surfacing EINTR just because a listener is registered; the reactor wait
    // tolerates either outcome.
    action.sa_flags = SA_RESTART;
    if (sigaction(number, &action, &mal_host_signal_previous[number]) != 0) {
        return errno;
    }
    mal_host_signal_installed[number] = true;
    return 0;
}

void mal_host_signal_unlisten(MalReactor *reactor, int number) {
    if (reactor != atomic_load_explicit(&mal_host_signal_reactor, memory_order_acquire)
        || !mal_host_signal_in_range(number)
        || !mal_host_signal_installed[number]
        || number == SIGCHLD) {
        return;
    }
    sigaction(number, &mal_host_signal_previous[number], nullptr);
    mal_host_signal_installed[number] = false;
    atomic_fetch_and_explicit(&mal_host_signal_pending, ~(1u << number), memory_order_release);
}

typedef void (*MalHostSignalExitHook)(void);
static _Atomic(MalHostSignalExitHook) mal_host_signal_exit_hook;

static void mal_host_signal_exit_handler(int signo) {
    MalHostSignalExitHook hook =
        atomic_load_explicit(&mal_host_signal_exit_hook, memory_order_acquire);
    if (hook != nullptr) hook();
    // SA_RESETHAND restored the default action; the signal stays blocked until this
    // handler returns, and then that action ends the process.
    raise(signo);
}

static bool mal_host_signal_is_default(const struct sigaction *action) {
    return (action->sa_flags & SA_SIGINFO) == 0 && action->sa_handler == SIG_DFL;
}

void mal_host_signal_before_default_exit(void (*hook)(void)) {
    MalHostSignalExitHook none = nullptr;
    if (hook == nullptr || !atomic_compare_exchange_strong_explicit(&mal_host_signal_exit_hook,
            &none, hook, memory_order_acq_rel, memory_order_acquire)) return;
    struct sigaction action;
    memset(&action, 0, sizeof action);
    action.sa_handler = mal_host_signal_exit_handler;
    sigfillset(&action.sa_mask);
    action.sa_flags = SA_RESETHAND;
    static const int exiting[] = {SIGINT, SIGTERM};
    for (usize i = 0; i < countof(exiting); i++) {
        int signal = exiting[i];
        if (mal_host_signal_installed[signal]) {
            // A listener's handler is in place; unlisten restores this one instead.
            if (mal_host_signal_is_default(&mal_host_signal_previous[signal])) {
                mal_host_signal_previous[signal] = action;
            }
            continue;
        }
        struct sigaction current;
        if (sigaction(signal, nullptr, &current) == 0 && mal_host_signal_is_default(&current)) {
            (void) sigaction(signal, &action, nullptr);
        }
    }
}

int mal_host_signal_take(MalReactor *reactor) {
    if (reactor != atomic_load_explicit(&mal_host_signal_reactor, memory_order_acquire)) {
        return 0;
    }
    u32 pending = atomic_load_explicit(&mal_host_signal_pending, memory_order_acquire);
    if (pending == 0) return 0;
    int number = __builtin_ctz(pending);
    // Clears only this bit, so a delivery racing the read stays for the next call.
    atomic_fetch_and_explicit(&mal_host_signal_pending, ~(1u << number), memory_order_acq_rel);
    return number;
}

void mal_host_signal_reset(MalReactor *reactor) {
    if (reactor != atomic_load_explicit(&mal_host_signal_reactor, memory_order_acquire)) return;
    for (int number = 1; number < MAL_HOST_SIGNAL_LIMIT; number++) {
        mal_host_signal_unlisten(reactor, number);
    }
    atomic_store_explicit(&mal_host_signal_reactor, nullptr, memory_order_release);
}

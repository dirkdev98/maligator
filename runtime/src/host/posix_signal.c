#include "posix_signal.h"

#include <errno.h>
#include <signal.h>
#include <stdatomic.h>
#include <string.h>

/* The handler stores through these from an arbitrary interruption point, so the
 * flags must be lock-free; a spin-lock fallback inside a signal handler would
 * deadlock against the thread it interrupted. */
static_assert(ATOMIC_CHAR_LOCK_FREE == 2, "signal flags must be lock-free");
static_assert(ATOMIC_POINTER_LOCK_FREE == 2, "signal reactor slot must be lock-free");

static _Atomic(unsigned char) mal_host_signal_pending[MAL_HOST_SIGNAL_COUNT];
static _Atomic(MalReactor *) mal_host_signal_reactor;
static bool mal_host_signal_installed[MAL_HOST_SIGNAL_COUNT];
static struct sigaction mal_host_signal_previous[MAL_HOST_SIGNAL_COUNT];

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
#ifdef SIGSTKFLT
    MAL_SIGNAL_CONSTANT(SIGSTKFLT)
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

static int mal_host_signal_number(MalHostSignal signal) {
    switch (signal) {
        case MAL_HOST_SIGNAL_INT:
            return SIGINT;
        case MAL_HOST_SIGNAL_TERM:
            return SIGTERM;
        case MAL_HOST_SIGNAL_HUP:
            return SIGHUP;
        default:
            return 0;
    }
}

const char *mal_host_signal_name(MalHostSignal signal) {
    switch (signal) {
        case MAL_HOST_SIGNAL_INT:
            return "SIGINT";
        case MAL_HOST_SIGNAL_TERM:
            return "SIGTERM";
        case MAL_HOST_SIGNAL_HUP:
            return "SIGHUP";
        default:
            return "";
    }
}

bool mal_host_signal_lookup(const char *name, MalHostSignal *out) {
    for (int i = 0; i < MAL_HOST_SIGNAL_COUNT; i++) {
        if (strcmp(name, mal_host_signal_name((MalHostSignal) i)) == 0) {
            *out = (MalHostSignal) i;
            return true;
        }
    }
    return false;
}

/* Async-signal-safe. Flag first, then wake: the event loop rechecks the flags
 * after every reactor wait, and mal_reactor_wake's coalescing flag also keeps
 * mal_reactor_has_pending true, so a delivery that races the loop's idle check
 * still gets one more pass instead of exiting underneath it. */
static void mal_host_signal_handler(int signo) {
    int saved_errno = errno;
    for (int i = 0; i < MAL_HOST_SIGNAL_COUNT; i++) {
        if (mal_host_signal_number((MalHostSignal) i) == signo) {
            atomic_store_explicit(
                &mal_host_signal_pending[i], 1, memory_order_release);
            break;
        }
    }
    MalReactor *reactor =
        atomic_load_explicit(&mal_host_signal_reactor, memory_order_acquire);
    if (reactor != nullptr) {
        (void) mal_reactor_wake(reactor);
    }
    errno = saved_errno;
}

bool mal_host_signal_listen(MalReactor *reactor, MalHostSignal signal) {
    if (reactor == nullptr || signal < 0 || signal >= MAL_HOST_SIGNAL_COUNT) {
        return false;
    }
    MalReactor *owner = nullptr;
    if (!atomic_compare_exchange_strong_explicit(&mal_host_signal_reactor, &owner, reactor,
            memory_order_acq_rel, memory_order_acquire) && owner != reactor) return false;
    if (mal_host_signal_installed[signal]) {
        return true;
    }
    struct sigaction action;
    memset(&action, 0, sizeof action);
    action.sa_handler = mal_host_signal_handler;
    sigemptyset(&action.sa_mask);
    // SA_RESTART keeps an interrupted read/write in the runtime's I/O paths from
    // surfacing EINTR just because a listener is registered; the reactor wait
    // tolerates either outcome.
    action.sa_flags = SA_RESTART;
    if (sigaction(mal_host_signal_number(signal), &action,
                  &mal_host_signal_previous[signal])
        != 0) {
        return false;
    }
    mal_host_signal_installed[signal] = true;
    return true;
}

void mal_host_signal_unlisten(MalReactor *reactor, MalHostSignal signal) {
    if (reactor != atomic_load_explicit(&mal_host_signal_reactor, memory_order_acquire)
        || signal < 0 || signal >= MAL_HOST_SIGNAL_COUNT
        || !mal_host_signal_installed[signal]) {
        return;
    }
    sigaction(mal_host_signal_number(signal), &mal_host_signal_previous[signal],
              nullptr);
    mal_host_signal_installed[signal] = false;
    atomic_store_explicit(&mal_host_signal_pending[signal], 0, memory_order_release);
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
    static const MalHostSignal exiting[] = {MAL_HOST_SIGNAL_INT, MAL_HOST_SIGNAL_TERM};
    for (usize i = 0; i < countof(exiting); i++) {
        MalHostSignal signal = exiting[i];
        if (mal_host_signal_installed[signal]) {
            // A listener's handler is in place; unlisten restores this one instead.
            if (mal_host_signal_is_default(&mal_host_signal_previous[signal])) {
                mal_host_signal_previous[signal] = action;
            }
            continue;
        }
        struct sigaction current;
        int number = mal_host_signal_number(signal);
        if (sigaction(number, nullptr, &current) == 0 && mal_host_signal_is_default(&current)) {
            (void) sigaction(number, &action, nullptr);
        }
    }
}

bool mal_host_signal_take(MalReactor *reactor, MalHostSignal signal) {
    if (reactor != atomic_load_explicit(&mal_host_signal_reactor, memory_order_acquire)
        || signal < 0 || signal >= MAL_HOST_SIGNAL_COUNT) {
        return false;
    }
    // A single RMW, so a delivery racing the read cannot be dropped the way a
    // load-then-store pair would drop it.
    return atomic_exchange_explicit(
               &mal_host_signal_pending[signal], 0, memory_order_acq_rel)
        != 0;
}

void mal_host_signal_reset(MalReactor *reactor) {
    if (reactor != atomic_load_explicit(&mal_host_signal_reactor, memory_order_acquire)) return;
    for (int i = 0; i < MAL_HOST_SIGNAL_COUNT; i++) {
        mal_host_signal_unlisten(reactor, (MalHostSignal) i);
    }
    atomic_store_explicit(&mal_host_signal_reactor, nullptr, memory_order_release);
}

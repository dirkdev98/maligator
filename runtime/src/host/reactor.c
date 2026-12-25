#include "reactor.h"

#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#include "gc_process.h"
#include "monotonic_clock.h"
#include "posix_signal.h"

#if defined(__APPLE__) || defined(__FreeBSD__)
#define MAL_REACTOR_KQUEUE 1
#include <sys/event.h>
#include <sys/types.h>
#elif defined(__linux__)
#define MAL_REACTOR_EPOLL 1
#include <pthread.h>
#include <signal.h>
#include <sys/epoll.h>
#include <sys/syscall.h>
#else
#error "mal_reactor: no backend for this platform (need kqueue or epoll)"
#endif

#define MAL_REACTOR_MAX_EVENTS 64
/* About one park and unpark round trip: past this, spinning costs more CPU than the
 * producer's backend trigger and this thread's reschedule that it saves. */
#define MAL_REACTOR_SPIN_NS 50000
#define MAL_REACTOR_FD_PAGE_SHIFT 8u
#define MAL_REACTOR_FD_PAGE_SIZE (1u << MAL_REACTOR_FD_PAGE_SHIFT)
/* Reuse fd states across arms without letting a burst of closed connections pin memory. */
#define MAL_REACTOR_FREE_FD_MAX 256

struct MalReactorFd {
    int fd;
    MalOp *read_op;
    MalOp *write_op;
    u64 read_generation;
    u64 write_generation;
    MalReactorToken *read_token;
    MalReactorToken *write_token;
    MalReactorToken *poll_token;
#if MAL_REACTOR_EPOLL
    u32 backend_events;
    MalOp *dispatching_op;
#endif
    bool retired;
    MalReactorFd *previous;
    MalReactorFd *next;
    MalReactorFd *retired_next;
};

struct MalReactorToken {
    union {
        MalReactorFd *fd_state;
        MalReactorProcess *process;
    };
    u64 read_generation;
    u64 write_generation;
    MalReactorToken *next;
};

static void mal_reactor_reap_process(MalReactorProcess *process, int options);

#if MAL_REACTOR_EPOLL
static void mal_reactor_reap_signalled_children(MalReactor *r);
#endif

i64 mal_reactor_now_ns(void) {
    return (i64) mal_monotonic_now_ns();
}

i64 mal_reactor_loop_now_ns(const MalReactor *r) {
    return r->loop_now_ns;
}

static i64 mal_reactor_update_time(MalReactor *r) {
    r->loop_now_ns = mal_reactor_now_ns();
    return r->loop_now_ns;
}

/* ---------------------------------------------------------------------------
 * Timer min-heap (ordered by deadline). heap_index is kept current on every move
 * so a timer can be cancelled in O(log n) by pointer.
 * --------------------------------------------------------------------------- */

static void mal_timer_swap(MalReactor *r, i32 a, i32 b) {
    MalTimer *ta = r->timers[a];
    MalTimer *tb = r->timers[b];
    r->timers[a] = tb;
    r->timers[b] = ta;
    tb->heap_index = a;
    ta->heap_index = b;
}

static bool mal_timer_less(const MalTimer *a, const MalTimer *b) {
    return a->deadline_ns < b->deadline_ns
        || (a->deadline_ns == b->deadline_ns && a->sequence < b->sequence);
}

static void mal_timer_sift_up(MalReactor *r, i32 i) {
    while (i > 0) {
        i32 parent = (i - 1) / 2;
        if (!mal_timer_less(r->timers[i], r->timers[parent])) {
            break;
        }
        mal_timer_swap(r, i, parent);
        i = parent;
    }
}

static void mal_timer_sift_down(MalReactor *r, i32 i) {
    for (;;) {
        i32 left = 2 * i + 1;
        i32 right = 2 * i + 2;
        i32 smallest = i;
        if (left < r->timer_count && mal_timer_less(r->timers[left], r->timers[smallest])) {
            smallest = left;
        }
        if (right < r->timer_count && mal_timer_less(r->timers[right], r->timers[smallest])) {
            smallest = right;
        }
        if (smallest == i) {
            break;
        }
        mal_timer_swap(r, i, smallest);
        i = smallest;
    }
}

void mal_reactor_add_timer(MalReactor *r, MalTimer *t) {
    if (r->timer_count == r->timer_cap) {
        r->timer_cap = r->timer_cap == 0 ? 8 : r->timer_cap * 2;
        r->timers = realloc(r->timers, sizeof(MalTimer *) * (usize) r->timer_cap);
    }
    i32 i = r->timer_count++;
    r->unreferenced_timers += t->unreferenced;
    r->timers[i] = t;
    t->heap_index = i;
    t->postponed_ns = 0;
    t->sequence = r->next_timer_sequence++;
    mal_timer_sift_up(r, i);
}

/* Remove the timer at heap slot `i`, restoring the heap invariant. */
static MalTimer *mal_timer_remove_at(MalReactor *r, i32 i) {
    MalTimer *removed = r->timers[i];
    i32 last = --r->timer_count;
    r->unreferenced_timers -= removed->unreferenced;
    removed->heap_index = -1;
    if (i != last) {
        r->timers[i] = r->timers[last];
        r->timers[i]->heap_index = i;
        // The moved element may need to go either direction.
        mal_timer_sift_down(r, i);
        mal_timer_sift_up(r, i);
    }
    return removed;
}

static bool mal_timer_queued(const MalReactor *r, const MalTimer *t) {
    return t->heap_index >= 0 && t->heap_index < r->timer_count &&
        r->timers[t->heap_index] == t;
}

void mal_reactor_timer_set_referenced(MalReactor *r, MalTimer *t, bool referenced) {
    if (t->unreferenced == !referenced) return;
    if (mal_timer_queued(r, t)) r->unreferenced_timers += referenced ? -1 : 1;
    t->unreferenced = !referenced;
}

void mal_reactor_cancel_timer(MalReactor *r, MalTimer *t) {
    if (mal_timer_queued(r, t)) {
        mal_timer_remove_at(r, t->heap_index);
    }
}

void mal_reactor_rearm_timer(MalReactor *r, MalTimer *t, i64 deadline_ns) {
    if (mal_timer_queued(r, t) && deadline_ns >= t->deadline_ns) {
        t->postponed_ns = deadline_ns;
        return;
    }
    mal_reactor_cancel_timer(r, t);
    t->deadline_ns = deadline_ns;
    mal_reactor_add_timer(r, t);
}

/* ---------------------------------------------------------------------------
 * Backend: readiness → completion. Each op fires once.
 * --------------------------------------------------------------------------- */

static int mal_backend_create(void) {
#if MAL_REACTOR_KQUEUE
    return kqueue();
#else
    return epoll_create1(EPOLL_CLOEXEC);
#endif
}

#if MAL_REACTOR_KQUEUE
#if defined(__APPLE__)
/* Darwin spends about 12 µs in a kevent() or kevent64() poll whose zero timeout finds
 * nothing ready, and the reactor polls that way on every turn with deferred work, such
 * as each write of a streamed response. Only kevent64()'s KEVENT_FLAG_IMMEDIATE returns
 * at once. A kqueue refuses the other call once it has used one, so every call on the
 * reactor's kqueue goes through kevent64(). */
typedef struct kevent64_s MalKevent;
#define MAL_KEVENT_SET(kev, ident, filter, flags, fflags, udata) \
    EV_SET64(kev, ident, filter, flags, fflags, 0, (u64) (uintptr_t) (udata), 0, 0)
#define MAL_KEVENT_UDATA(kev) ((void *) (uintptr_t) (kev).udata)
#else
typedef struct kevent MalKevent;
#define MAL_KEVENT_SET(kev, ident, filter, flags, fflags, udata) \
    EV_SET(kev, ident, filter, flags, fflags, 0, udata)
#define MAL_KEVENT_UDATA(kev) ((kev).udata)
#endif

/* Apply `changes`, then collect up to `capacity` events within `timeout_ns` (< 0 waits
 * for one). With no event capacity it only applies the changes. */
static int mal_kevent(int kq, const MalKevent *changes, int change_count, MalKevent *events,
    int capacity, i64 timeout_ns) {
    struct timespec ts;
    struct timespec *tsp = nullptr;
    if (timeout_ns >= 0) {
        ts.tv_sec = (time_t) (timeout_ns / 1000000000);
        ts.tv_nsec = (long) (timeout_ns % 1000000000);
        tsp = &ts;
    }
#if defined(__APPLE__)
    unsigned int flags = timeout_ns == 0 ? KEVENT_FLAG_IMMEDIATE : 0;
    return kevent64(kq, changes, change_count, events, capacity, flags, tsp);
#else
    return kevent(kq, changes, change_count, events, capacity, tsp);
#endif
}

static int mal_kevent_change(
    int kq, uintptr_t ident, i16 filter, u16 flags, u32 fflags, void *udata) {
    MalKevent change;
    MAL_KEVENT_SET(&change, ident, filter, flags, fflags, udata);
    return mal_kevent(kq, &change, 1, nullptr, 0, -1);
}

/* A cross-thread wake is one triggering kevent call; the cleared event needs no drain,
 * where a pipe costs a write and two reads per wake. */
#define MAL_REACTOR_WAKE_IDENT ((uintptr_t) 0)

static bool mal_backend_add_wake(MalReactor *r) {
    if (r->backend_fd < 0) return false;
    r->wake_ready = mal_kevent_change(
        r->backend_fd, MAL_REACTOR_WAKE_IDENT, EVFILT_USER, EV_ADD | EV_CLEAR, 0, r) == 0;
    return r->wake_ready;
}

static bool mal_backend_trigger_wake(MalReactor *r) {
    for (;;) {
        if (mal_kevent_change(r->backend_fd, MAL_REACTOR_WAKE_IDENT, EVFILT_USER, 0,
                NOTE_TRIGGER, r) == 0) {
            return true;
        }
        if (errno != EINTR) return false;
    }
}

static void mal_backend_drain_wake(MalReactor *r) {
    (void) r;
}
#else
static bool mal_fd_set_flags(int fd) {
    int status = fcntl(fd, F_GETFL, 0);
    if (status < 0 || fcntl(fd, F_SETFL, status | O_NONBLOCK) < 0) {
        return false;
    }
    int descriptor = fcntl(fd, F_GETFD, 0);
    return descriptor >= 0 && fcntl(fd, F_SETFD, descriptor | FD_CLOEXEC) == 0;
}

static bool mal_backend_add_wake(MalReactor *r) {
    int fds[2] = {-1, -1};
    if (r->backend_fd < 0 || pipe(fds) < 0) {
        return false;
    }
    if (!mal_fd_set_flags(fds[0]) || !mal_fd_set_flags(fds[1])) {
        close(fds[0]);
        close(fds[1]);
        return false;
    }

    struct epoll_event ev = {0};
    ev.events = EPOLLIN;
    ev.data.ptr = r;
    bool added = epoll_ctl(r->backend_fd, EPOLL_CTL_ADD, fds[0], &ev) == 0;
    if (!added) {
        close(fds[0]);
        close(fds[1]);
        return false;
    }
    r->wake_read_fd = fds[0];
    r->wake_write_fd = fds[1];
    r->wake_ready = true;
    return true;
}

static bool mal_backend_trigger_wake(MalReactor *r) {
    unsigned char byte = 1;
    for (;;) {
        if (write(r->wake_write_fd, &byte, 1) == 1) return true;
        if (errno == EINTR) continue;
        return errno == EAGAIN || errno == EWOULDBLOCK;
    }
}

static void mal_backend_drain_wake(MalReactor *r) {
    unsigned char bytes[64];
    for (;;) {
        ssize_t count = read(r->wake_read_fd, bytes, sizeof(bytes));
        if (count > 0) {
            continue;
        }
        if (count < 0 && errno == EINTR) {
            continue;
        }
        break;
    }
}
#endif

static void mal_reactor_run_wake(MalReactor *r) {
    /* Clear before invoking the consumer. A producer racing the batch drain then
     * signals again; one racing earlier is included in this callback. */
    atomic_store_explicit(&r->wake_pending, false, memory_order_seq_cst);
    r->wake_dispatched = true;
#if MAL_REACTOR_EPOLL
    if (r->child_signal_count != 0) mal_reactor_reap_signalled_children(r);
#endif
    MalWaker waker = r->wake_waker;
    if (waker.fn != nullptr) {
        waker.fn(waker.data);
    }
}

static void mal_reactor_dispatch_wake(MalReactor *r) {
    mal_backend_drain_wake(r);
    mal_reactor_run_wake(r);
}

static MalReactorFd *mal_reactor_find_fd(MalReactor *r, int fd) {
    if (fd < 0) return nullptr;
    usize page = (usize) fd >> MAL_REACTOR_FD_PAGE_SHIFT;
    if (page >= r->fd_page_count || r->fd_pages[page] == nullptr) {
        return nullptr;
    }
    return r->fd_pages[page][(u32) fd & (MAL_REACTOR_FD_PAGE_SIZE - 1)];
}

static bool mal_reactor_index_fd(MalReactor *r, MalReactorFd *state) {
    usize page = (usize) state->fd >> MAL_REACTOR_FD_PAGE_SHIFT;
    if (page >= r->fd_page_count) {
        usize capacity = r->fd_page_count == 0 ? 4 : r->fd_page_count;
        while (capacity <= page) {
            if (capacity > SIZE_MAX / 2) return false;
            capacity *= 2;
        }
        MalReactorFd ***pages =
            realloc(r->fd_pages, capacity * sizeof(*pages));
        if (pages == nullptr) return false;
        memset(pages + r->fd_page_count, 0,
               (capacity - r->fd_page_count) * sizeof(*pages));
        r->fd_pages = pages;
        r->fd_page_count = capacity;
    }
    if (r->fd_pages[page] == nullptr) {
        r->fd_pages[page] =
            calloc(MAL_REACTOR_FD_PAGE_SIZE, sizeof(**r->fd_pages));
        if (r->fd_pages[page] == nullptr) return false;
    }
    r->fd_pages[page][
        (u32) state->fd & (MAL_REACTOR_FD_PAGE_SIZE - 1)] = state;
    return true;
}

static MalReactorFd *mal_reactor_get_fd(MalReactor *r, int fd) {
    MalReactorFd *state = mal_reactor_find_fd(r, fd);
    if (state != nullptr) {
        return state;
    }
    if (r->free_fds != nullptr) {
        state = r->free_fds;
        r->free_fds = state->retired_next;
        r->free_fd_count--;
        memset(state, 0, sizeof(*state));
    } else {
        state = calloc(1, sizeof(MalReactorFd));
        if (state == nullptr) {
            return nullptr;
        }
    }
    state->fd = fd;
    if (!mal_reactor_index_fd(r, state)) {
        free(state);
        return nullptr;
    }
    state->previous = nullptr;
    state->next = r->fds;
    if (r->fds != nullptr) r->fds->previous = state;
    r->fds = state;
    return state;
}

static void mal_reactor_retire_fd(
    MalReactor *r, MalReactorFd *state) {
    if (state == nullptr || state->retired
        || state->read_op != nullptr
        || state->write_op != nullptr
        || state->read_token != nullptr || state->write_token != nullptr
        || state->poll_token != nullptr) {
        return;
    }
    usize page = (usize) state->fd >> MAL_REACTOR_FD_PAGE_SHIFT;
    usize slot =
        (u32) state->fd & (MAL_REACTOR_FD_PAGE_SIZE - 1);
    if (page < r->fd_page_count && r->fd_pages[page] != nullptr
        && r->fd_pages[page][slot] == state) {
        r->fd_pages[page][slot] = nullptr;
    }
    if (state->previous == nullptr) r->fds = state->next;
    else state->previous->next = state->next;
    if (state->next != nullptr) state->next->previous = state->previous;
    state->previous = nullptr;
    state->next = nullptr;
    state->retired = true;
    state->retired_next = r->retired_fds;
    r->retired_fds = state;
}

static void mal_reactor_reclaim_retired_fds(MalReactor *r) {
    while (r->retired_fds != nullptr) {
        MalReactorFd *state = r->retired_fds;
        r->retired_fds = state->retired_next;
        if (r->free_fd_count < MAL_REACTOR_FREE_FD_MAX) {
            state->retired_next = r->free_fds;
            r->free_fds = state;
            r->free_fd_count++;
        } else {
            free(state);
        }
    }
}

static void mal_reactor_free_fd_list(MalReactorFd *state) {
    while (state != nullptr) {
        MalReactorFd *next = state->retired_next;
        free(state);
        state = next;
    }
}

static MalReactorToken *mal_reactor_alloc_token(MalReactor *r) {
    MalReactorToken *token = r->free_tokens;
    if (token != nullptr) {
        r->free_tokens = token->next;
    } else {
        token = malloc(sizeof(MalReactorToken));
    }
    return token;
}

static MalReactorToken *mal_reactor_token(MalReactor *r, MalReactorFd *state) {
    MalReactorToken *token = mal_reactor_alloc_token(r);
    if (token == nullptr) return nullptr;
    token->fd_state = state;
    token->read_generation = state->read_generation;
    token->write_generation = state->write_generation;
    token->next = nullptr;
    return token;
}

static void mal_reactor_retire_token(MalReactor *r, MalReactorToken *token) {
    if (token == nullptr) {
        return;
    }
    token->next = r->retired_tokens;
    r->retired_tokens = token;
}

static void mal_reactor_recycle_retired_tokens(MalReactor *r) {
    while (r->retired_tokens != nullptr) {
        MalReactorToken *token = r->retired_tokens;
        r->retired_tokens = token->next;
        token->next = r->free_tokens;
        r->free_tokens = token;
    }
}

static void mal_reactor_free_token_list(MalReactorToken *token) {
    while (token != nullptr) {
        MalReactorToken *next = token->next;
        free(token);
        token = next;
    }
}

#if MAL_REACTOR_KQUEUE
static_assert(MAL_REACTOR_CHANGE_CAPACITY <= MAL_REACTOR_MAX_EVENTS,
    "Every rejected change must fit the wait's event list");

/* Queues a change for the next wait, replacing a pending one for the same descriptor
 * and filter. With at most one pending change per pair, a change submitted at once
 * because the list is full can never be overtaken by an older one for that pair. */
static bool mal_backend_queue_change(
    MalReactor *r, int fd, i16 filter, u16 flags, MalReactorToken *token) {
    for (i32 i = 0; i < r->change_count; i++) {
        if (r->changes[i].fd == fd && r->changes[i].filter == filter) {
            r->changes[i].flags = flags;
            r->changes[i].token = token;
            return true;
        }
    }
    if (r->change_count < MAL_REACTOR_CHANGE_CAPACITY) {
        r->changes[r->change_count++] =
            (MalReactorChange) {.fd = fd, .filter = filter, .flags = flags, .token = token};
        return true;
    }
    if (mal_kevent_change(r->backend_fd, (uintptr_t) fd, filter, flags, 0, token) == 0) {
        return true;
    }
    // A knote to disable is gone once its descriptor closed.
    return (flags & EV_ADD) == 0 && (errno == ENOENT || errno == EBADF);
}

/* Disables a fired write filter that its waker did not re-arm, so a writable socket
 * with nothing queued stays quiet. Every write dispatch leaves a change pending for its
 * filter, and the next wait applies it before collecting events, so the retired token
 * the knote still carries is never delivered. Submitting a disable at once fails only
 * when the knote is already gone. */
static void mal_backend_drop_write(MalReactor *r, int fd) {
    (void) mal_backend_queue_change(r, fd, EVFILT_WRITE, EV_DISABLE, nullptr);
}

/* Registrations ride along with the next wait instead of costing a syscall each.
 * A rejected one, such as for a closed descriptor, comes back as an EV_ERROR event
 * and wakes its op like readiness, so the op's own I/O call reports the error.
 * Re-arming updates a socket's existing knote rather than allocating a new one, and
 * every registration carries a fresh token, so an event for an earlier registration
 * never matches the current one. EV_ADD alone does not re-enable a disabled knote on
 * Darwin, hence EV_ENABLE. A disabled knote may carry a retired token, but it cannot
 * fire until EV_ADD replaces the token, and closing the descriptor removes it.
 *
 * EV_DISPATCH disables a read filter once it fires. A write filter stays enabled
 * while its waker writes and re-arms, as libuv keeps its write interest while writes
 * are queued: a peer's reset then makes the write ready before the read, in the
 * order Darwin wakes a socket's writers and readers, instead of reaching the read
 * first while the fired write filter waits to be re-enabled by the next wait. */
static bool mal_backend_add_interest(MalReactor *r, MalReactorFd *state, MalIoInterest interest) {
    MalReactorToken *token = mal_reactor_token(r, state);
    if (token == nullptr) {
        return false;
    }
    i16 filter = interest == MAL_IO_WRITE ? EVFILT_WRITE : EVFILT_READ;
    u16 flags = interest == MAL_IO_WRITE ? EV_ADD | EV_ENABLE : EV_ADD | EV_ENABLE | EV_DISPATCH;
    if (!mal_backend_queue_change(r, state->fd, filter, flags, token)) {
        free(token);
        return false;
    }
    MalReactorToken **slot =
        interest == MAL_IO_READ ? &state->read_token : &state->write_token;
    mal_reactor_retire_token(r, *slot);
    *slot = token;
    return true;
}

static bool mal_backend_del_interest(MalReactor *r, MalReactorFd *state, MalIoInterest interest) {
    i16 filter = interest == MAL_IO_WRITE ? EVFILT_WRITE : EVFILT_READ;
    bool pending = false;
    for (i32 i = 0; i < r->change_count; i++) {
        if (r->changes[i].fd == state->fd && r->changes[i].filter == filter) {
            if (filter == EVFILT_WRITE) {
                // A pending re-arm may target a fired knote that is still enabled.
                r->changes[i].flags = EV_DISABLE;
                r->changes[i].token = nullptr;
            } else {
                // A read registration is disabled once it fires, so an unsubmitted
                // one is all there is.
                r->changes[i] = r->changes[--r->change_count];
            }
            pending = true;
            break;
        }
    }
    if (!pending) {
        if (mal_kevent_change(r->backend_fd, (uintptr_t) state->fd, filter, EV_DELETE, 0,
                nullptr) < 0 && errno != ENOENT &&
            errno != EBADF) {
            return false;
        }
    }
    MalReactorToken **slot =
        interest == MAL_IO_READ ? &state->read_token : &state->write_token;
    mal_reactor_retire_token(r, *slot);
    *slot = nullptr;
    return true;
}
#else
/* Level-triggered readiness lets a waker yield while bytes remain unread. Keep
 * the installed mask through dispatch, then drop unarmed interests before the
 * next wait. RDHUP belongs to read interest: a peer half-close must leave a
 * write-only socket quiet until it can send again. */
static bool mal_backend_sync(MalReactor *r, MalReactorFd *state, bool refresh) {
    u32 events = (state->read_op != nullptr ? EPOLLIN | EPOLLRDHUP : 0u)
        | (state->write_op != nullptr ? EPOLLOUT : 0u);
    if (events == state->backend_events && (!refresh || events == 0)) return true;
    if (events == 0) {
        if (epoll_ctl(r->backend_fd, EPOLL_CTL_DEL, state->fd, nullptr) < 0 &&
            errno != ENOENT && errno != EBADF) {
            return false;
        }
        state->backend_events = 0;
        mal_reactor_retire_token(r, state->poll_token);
        state->poll_token = nullptr;
        return true;
    }

    MalReactorToken *token = mal_reactor_token(r, state);
    if (token == nullptr) {
        return false;
    }
    struct epoll_event ev = {0};
    ev.events = events;
    ev.data.ptr = token;
    int operation = state->backend_events != 0 ? EPOLL_CTL_MOD : EPOLL_CTL_ADD;
    if (epoll_ctl(r->backend_fd, operation, state->fd, &ev) < 0) {
        if (operation != EPOLL_CTL_MOD || errno != ENOENT ||
            epoll_ctl(r->backend_fd, EPOLL_CTL_ADD, state->fd, &ev) < 0) {
            free(token);
            return false;
        }
    }
    state->backend_events = events;
    mal_reactor_retire_token(r, state->poll_token);
    state->poll_token = token;
    return true;
}

static bool mal_backend_cancel_dispatch(MalReactor *r, MalOp *op) {
    MalReactorFd *state = mal_reactor_find_fd(r, op->fd);
    if (state == nullptr || state->dispatching_op != op) return true;
    state->dispatching_op = nullptr;
    bool cancelled = mal_backend_sync(r, state, false);
    mal_reactor_retire_fd(r, state);
    return cancelled;
}
#endif

static MalOp **mal_fd_op_slot(MalReactorFd *state, MalIoInterest interest) {
    return interest == MAL_IO_READ ? &state->read_op : &state->write_op;
}

static u64 *mal_fd_generation_slot(MalReactorFd *state, MalIoInterest interest) {
    return interest == MAL_IO_READ ? &state->read_generation : &state->write_generation;
}

static void mal_reactor_dispatch_op(
    MalReactor *r, MalReactorFd *state, MalIoInterest interest, u64 generation) {
    MalOp **slot = mal_fd_op_slot(state, interest);
    if (*slot == nullptr || *mal_fd_generation_slot(state, interest) != generation) {
        return;
    }

    MalOp *op = *slot;
    MalWaker waker = op->waker;
    *slot = nullptr;
    op->active = false;
    op->_reactor = nullptr;
    r->pending_ops--;
    r->unreferenced_ops -= op->unreferenced;

#if MAL_REACTOR_EPOLL
    state->dispatching_op = op;
#endif
    waker.fn(waker.data);
#if MAL_REACTOR_EPOLL
    state->dispatching_op = nullptr;
#else
    mal_reactor_retire_fd(r, state);
#endif
}

/* Block up to timeout_ns (< 0 = forever), firing the waker of each ready op. */
static void mal_backend_wait(MalReactor *r, i64 timeout_ns) {
#if MAL_REACTOR_KQUEUE
    MalKevent evs[MAL_REACTOR_MAX_EVENTS];
    MalKevent changes[MAL_REACTOR_CHANGE_CAPACITY];
    i32 change_count = r->change_count;
    for (i32 i = 0; i < change_count; i++) {
        MAL_KEVENT_SET(&changes[i], (uintptr_t) r->changes[i].fd, r->changes[i].filter,
            r->changes[i].flags, 0, r->changes[i].token);
    }
    // The kernel applies a change list before it waits, even when the wait is interrupted.
    r->change_count = 0;
    int n = mal_kevent(
        r->backend_fd, changes, change_count, evs, MAL_REACTOR_MAX_EVENTS, timeout_ns);
    atomic_store_explicit(&r->parked, false, memory_order_seq_cst);
    mal_reactor_update_time(r);
    for (int i = 0; i < n; i++) {
        if (MAL_KEVENT_UDATA(evs[i]) == r) {
            mal_reactor_dispatch_wake(r);
            continue;
        }
        MalReactorToken *token = (MalReactorToken *) MAL_KEVENT_UDATA(evs[i]);
        if (token == nullptr) {
            continue;
        }
        if (evs[i].filter == EVFILT_PROC) {
            MalReactorProcess *process = token->process;
            if (process != nullptr) {
                process->_token = nullptr;
                token->process = nullptr;
                mal_reactor_retire_token(r, token);
                // NOTE_EXIT can precede the kernel making the status waitable.
                mal_reactor_reap_process(process, 0);
            }
            continue;
        }
        MalReactorFd *state = token->fd_state;
        if (evs[i].filter == EVFILT_READ && state->read_token == token) {
            state->read_token = nullptr;
            mal_reactor_retire_token(r, token);
            mal_reactor_dispatch_op(r, state, MAL_IO_READ, token->read_generation);
        } else if (evs[i].filter == EVFILT_WRITE && state->write_token == token) {
            state->write_token = nullptr;
            mal_reactor_retire_token(r, token);
            int fd = state->fd;
            mal_reactor_dispatch_op(r, state, MAL_IO_WRITE, token->write_generation);
            /* A waker that re-armed left its registration pending, possibly through a
             * new state after retiring this one. Otherwise the knote still carries the
             * retired token; if the waker closed the descriptor, disabling it is a
             * harmless ENOENT. */
            MalReactorFd *current = mal_reactor_find_fd(r, fd);
            if (current == nullptr || current->write_token == nullptr) {
                mal_backend_drop_write(r, fd);
            }
        }
    }
#else
    struct epoll_event evs[MAL_REACTOR_MAX_EVENTS];
    int timeout_ms = timeout_ns < 0 ? -1 : (int) ((timeout_ns + 999999) / 1000000);
    int n = epoll_wait(r->backend_fd, evs, MAL_REACTOR_MAX_EVENTS, timeout_ms);
    atomic_store_explicit(&r->parked, false, memory_order_seq_cst);
    mal_reactor_update_time(r);
    for (int i = 0; i < n; i++) {
        if (evs[i].data.ptr == r) {
            mal_reactor_dispatch_wake(r);
            continue;
        }
        MalReactorToken *token = (MalReactorToken *) evs[i].data.ptr;
        if (token == nullptr) {
            continue;
        }
        MalReactorFd *state = token->fd_state;
        if (state->poll_token != token) {
            continue;
        }
        u32 events = evs[i].events;
        /* A mask change replaces the token. Capture both generations before the
         * first waker so it cannot deliver this event to a replacement op. */
        u64 read_generation = state->read_generation;
        u64 write_generation = state->write_generation;
        if ((events & (EPOLLIN | EPOLLRDHUP | EPOLLHUP | EPOLLERR)) != 0) {
            mal_reactor_dispatch_op(r, state, MAL_IO_READ, read_generation);
        }
        if ((events & (EPOLLOUT | EPOLLHUP | EPOLLERR)) != 0) {
            mal_reactor_dispatch_op(r, state, MAL_IO_WRITE, write_generation);
        }
        if (state->retired) continue;
        if (!mal_backend_sync(r, state, false)) {
            // Let the remaining ops observe the I/O error when their mask could not be installed.
            write_generation = state->write_generation;
            mal_reactor_dispatch_op(r, state, MAL_IO_READ, state->read_generation);
            mal_reactor_dispatch_op(r, state, MAL_IO_WRITE, write_generation);
            if (!state->retired) (void) mal_backend_sync(r, state, false);
        }
        mal_reactor_retire_fd(r, state);
    }
#endif
    mal_reactor_recycle_retired_tokens(r);
    mal_reactor_reclaim_retired_fds(r);
}

/* ---------------------------------------------------------------------------
 * Public reactor API.
 * --------------------------------------------------------------------------- */

void mal_reactor_init(MalReactor *r) {
    r->backend_fd = mal_backend_create();
    r->wake_read_fd = -1;
    r->wake_write_fd = -1;
    r->wake_ready = false;
    atomic_init(&r->wake_pending, false);
    atomic_init(&r->parked, false);
    r->spin_before_park = false;
    r->wake_dispatched = false;
    atomic_init(&r->retained_work, 0);
    r->wake_waker = (MalWaker) {0};
    r->timers = nullptr;
    r->timer_count = 0;
    r->unreferenced_timers = 0;
    r->timer_cap = 0;
    r->next_timer_sequence = 0;
    r->pending_ops = 0;
    r->unreferenced_ops = 0;
    r->processes = nullptr;
    r->invalid_process_tokens = nullptr;
    r->child_signal_next = nullptr;
    r->child_signal_count = 0;
    r->ready_ops = nullptr;
    r->ready_ops_tail = nullptr;
    r->ready_op_count = 0;
    r->fds = nullptr;
    r->retired_fds = nullptr;
    r->free_fds = nullptr;
    r->free_fd_count = 0;
    r->fd_pages = nullptr;
    r->fd_page_count = 0;
    r->retired_tokens = nullptr;
    r->free_tokens = nullptr;
    r->next_generation = 0;
    r->change_count = 0;
    mal_reactor_update_time(r);
    (void) mal_backend_add_wake(r);
}

void mal_reactor_free(MalReactor *r) {
    while (r->processes != nullptr) mal_reactor_cancel_process(r->processes);
    if (r->wake_read_fd >= 0) {
        close(r->wake_read_fd);
        r->wake_read_fd = -1;
    }
    if (r->wake_write_fd >= 0) {
        close(r->wake_write_fd);
        r->wake_write_fd = -1;
    }
    if (r->backend_fd >= 0) {
        close(r->backend_fd);
        r->backend_fd = -1;
    }
    r->wake_ready = false;
    free(r->timers);
    r->timers = nullptr;
    r->timer_count = 0;
    r->unreferenced_timers = 0;
    r->timer_cap = 0;
    mal_reactor_free_token_list(r->retired_tokens);
    r->retired_tokens = nullptr;
    mal_reactor_free_token_list(r->invalid_process_tokens);
    r->invalid_process_tokens = nullptr;
    mal_reactor_free_token_list(r->free_tokens);
    r->free_tokens = nullptr;
    while (r->ready_ops != nullptr) {
        MalOp *op = r->ready_ops;
        r->ready_ops = op->_ready_next;
        op->active = false;
        op->_reactor = nullptr;
        op->_ready_next = nullptr;
        op->_queued_ready = false;
    }
    r->ready_ops_tail = nullptr;
    r->ready_op_count = 0;
    while (r->fds != nullptr) {
        MalReactorFd *state = r->fds;
        r->fds = state->next;
        if (state->read_op != nullptr) {
            state->read_op->active = false;
            state->read_op->_reactor = nullptr;
        }
        if (state->write_op != nullptr) {
            state->write_op->active = false;
            state->write_op->_reactor = nullptr;
        }
        free(state->read_token);
        free(state->write_token);
        free(state->poll_token);
        free(state);
    }
    mal_reactor_reclaim_retired_fds(r);
    mal_reactor_free_fd_list(r->free_fds);
    r->free_fds = nullptr;
    r->free_fd_count = 0;
    for (usize i = 0; i < r->fd_page_count; i++) {
        free(r->fd_pages[i]);
    }
    free(r->fd_pages);
    r->fd_pages = nullptr;
    r->fd_page_count = 0;
    r->pending_ops = 0;
    r->unreferenced_ops = 0;
    atomic_store_explicit(&r->wake_pending, false, memory_order_relaxed);
    atomic_store_explicit(&r->parked, false, memory_order_relaxed);
    atomic_store_explicit(&r->retained_work, 0, memory_order_relaxed);
    r->wake_waker = (MalWaker) {0};
}

bool mal_reactor_has_pending(const MalReactor *r) {
    return r->timer_count > 0 || r->pending_ops > 0 ||
        atomic_load_explicit(&r->retained_work, memory_order_acquire) > 0 ||
        atomic_load_explicit(&r->wake_pending, memory_order_acquire);
}

bool mal_reactor_retain_work(MalReactor *r) {
    if (!r->wake_ready) {
        return false;
    }
    usize retained = atomic_load_explicit(&r->retained_work, memory_order_relaxed);
    for (;;) {
        if (retained == SIZE_MAX) {
            return false;
        }
        if (atomic_compare_exchange_weak_explicit(
                &r->retained_work,
                &retained,
                retained + 1,
                memory_order_release,
                memory_order_relaxed)) {
            return true;
        }
    }
}

static bool mal_reactor_release_retained_work(MalReactor *r, bool posted) {
    usize retained = atomic_load_explicit(&r->retained_work, memory_order_relaxed);
    for (;;) {
        if (retained == 0) {
            return false;
        }
        if (atomic_compare_exchange_weak_explicit(
                &r->retained_work,
                &retained,
                retained - 1,
                memory_order_acq_rel,
                memory_order_relaxed)) {
            return (posted && retained > 1) || mal_reactor_wake(r);
        }
    }
}

bool mal_reactor_release_work(MalReactor *r) {
    return mal_reactor_release_retained_work(r, false);
}

bool mal_reactor_release_posted_work(MalReactor *r) {
    return mal_reactor_release_retained_work(r, true);
}

void mal_reactor_set_waker(MalReactor *r, MalWaker waker) {
    r->wake_waker = waker;
}

bool mal_reactor_wake(MalReactor *r) {
    if (!r->wake_ready) {
        return false;
    }
    if (atomic_exchange_explicit(&r->wake_pending, true, memory_order_seq_cst)) {
        return true;
    }
    // Pairs with mal_reactor_park: either this load sees `parked`, or the reactor thread
    // sees wake_pending before it blocks and runs the wake itself.
    if (!atomic_load_explicit(&r->parked, memory_order_seq_cst)) return true;
    if (mal_backend_trigger_wake(r)) return true;
    atomic_store_explicit(&r->wake_pending, false, memory_order_release);
    return false;
}

void mal_reactor_op_set_referenced(MalOp *op, bool referenced) {
    if (op->unreferenced == !referenced) return;
    if (op->active) op->_reactor->unreferenced_ops += referenced ? -1 : 1;
    op->unreferenced = !referenced;
}

bool mal_reactor_add_op(MalReactor *r, MalOp *op) {
    if (r->backend_fd < 0 || op->fd < 0 || op->waker.fn == nullptr || op->active ||
        op->_reactor != nullptr || op->_queued_ready ||
        (op->interest != MAL_IO_READ && op->interest != MAL_IO_WRITE)) {
        return false;
    }
    MalReactorFd *state = mal_reactor_get_fd(r, op->fd);
    if (state == nullptr) {
        return false;
    }
    MalOp **slot = mal_fd_op_slot(state, op->interest);
    if (*slot != nullptr) {
        return false;
    }

    u64 *generation = mal_fd_generation_slot(state, op->interest);
    r->next_generation++;
    if (r->next_generation == 0) {
        r->next_generation++;
    }
    *generation = r->next_generation;
    *slot = op;
    op->active = true;
    op->_reactor = r;
    r->pending_ops++;
    r->unreferenced_ops += op->unreferenced;
#if MAL_REACTOR_KQUEUE
    bool added = mal_backend_add_interest(r, state, op->interest);
#else
    // Only the op whose waker is running can reuse the registration's owner.
    bool added = mal_backend_sync(r, state, state->dispatching_op != op);
#endif
    if (!added) {
        *slot = nullptr;
        op->active = false;
        op->_reactor = nullptr;
        r->pending_ops--;
        r->unreferenced_ops -= op->unreferenced;
        mal_reactor_retire_fd(r, state);
        return false;
    }
    return true;
}

bool mal_reactor_defer_op(MalReactor *r, MalOp *op) {
    if (r->backend_fd < 0 || op->fd < 0 || op->waker.fn == nullptr || op->active ||
        op->_reactor != nullptr || op->_queued_ready ||
        (op->interest != MAL_IO_READ && op->interest != MAL_IO_WRITE) ||
        r->ready_op_count == INT_MAX || r->pending_ops == INT_MAX) {
        return false;
    }
    op->active = true;
    op->_reactor = r;
    op->_ready_next = nullptr;
    op->_queued_ready = true;
    if (r->ready_ops_tail == nullptr) {
        r->ready_ops = op;
    } else {
        r->ready_ops_tail->_ready_next = op;
    }
    r->ready_ops_tail = op;
    r->ready_op_count++;
    r->pending_ops++;
    r->unreferenced_ops += op->unreferenced;
    return true;
}

bool mal_reactor_cancel_op(MalReactor *r, MalOp *op) {
    if (!op->active) {
        if (op->_reactor != nullptr) return false;
#if MAL_REACTOR_EPOLL
        return mal_backend_cancel_dispatch(r, op);
#else
        return true;
#endif
    }
    if (op->_reactor != r) {
        return false;
    }
    if (op->_queued_ready) {
        MalOp **link = &r->ready_ops;
        MalOp *previous = nullptr;
        while (*link != nullptr && *link != op) {
            previous = *link;
            link = &(*link)->_ready_next;
        }
        if (*link != op) {
            return false;
        }
        *link = op->_ready_next;
        if (r->ready_ops_tail == op) {
            r->ready_ops_tail = previous;
        }
        op->active = false;
        op->_reactor = nullptr;
        op->_ready_next = nullptr;
        op->_queued_ready = false;
        r->ready_op_count--;
        r->pending_ops--;
        r->unreferenced_ops -= op->unreferenced;
#if MAL_REACTOR_EPOLL
        return mal_backend_cancel_dispatch(r, op);
#else
        return true;
#endif
    }
    MalReactorFd *state = mal_reactor_find_fd(r, op->fd);
    if (state == nullptr) {
        return false;
    }
    MalOp **slot = mal_fd_op_slot(state, op->interest);
    if (*slot != op) {
        return false;
    }

#if MAL_REACTOR_KQUEUE
    bool cancelled = mal_backend_del_interest(r, state, op->interest);
    *slot = nullptr;
#else
    *slot = nullptr;
    if (state->dispatching_op == op) state->dispatching_op = nullptr;
    bool cancelled = mal_backend_sync(r, state, false);
#endif
    op->active = false;
    op->_reactor = nullptr;
    r->pending_ops--;
    r->unreferenced_ops -= op->unreferenced;
    mal_reactor_retire_fd(r, state);
    return cancelled;
}

#if MAL_REACTOR_EPOLL
static pthread_mutex_t mal_child_signal_lock = PTHREAD_MUTEX_INITIALIZER;
static MalReactor *mal_child_signal_reactors;
static _Atomic(int) mal_child_signal_write_fd = -1;

static_assert(ATOMIC_INT_LOCK_FREE == 2, "signal pipe descriptor must be lock-free");

void mal_reactor_child_signal(void) {
    int saved_errno = errno;
    int fd = atomic_load_explicit(&mal_child_signal_write_fd, memory_order_acquire);
    if (fd < 0) return;
    unsigned char byte = 1;
    while (write(fd, &byte, 1) < 0 && errno == EINTR) {}
    errno = saved_errno;
}

static void mal_child_signal_handler(int signal) {
    (void) signal;
    mal_reactor_child_signal();
}

// A single self-pipe receives process-wide signals. Each subscribed reactor gets
// its own wake, so one isolate draining the pipe cannot consume another's exit.
static void *mal_child_signal_dispatch(void *data) {
    int fd = (int) (intptr_t) data;
    sigset_t signals;
    sigemptyset(&signals);
    sigaddset(&signals, SIGCHLD);
    pthread_sigmask(SIG_UNBLOCK, &signals, nullptr);
    unsigned char bytes[64];
    for (;;) {
        ssize_t count = read(fd, bytes, sizeof(bytes));
        if (count < 0 && errno == EINTR) continue;
        if (count <= 0) break;
        pthread_mutex_lock(&mal_child_signal_lock);
        for (MalReactor *r = mal_child_signal_reactors; r != nullptr; r = r->child_signal_next) {
            (void) mal_reactor_wake(r);
        }
        pthread_mutex_unlock(&mal_child_signal_lock);
    }
    close(fd);
    return nullptr;
}

static int mal_reactor_move_above_stdio(int fd) {
    if (fd < 0 || fd > STDERR_FILENO) return fd;
    int moved = fcntl(fd, F_DUPFD_CLOEXEC, STDERR_FILENO + 1);
    int error = errno;
    close(fd);
    errno = error;
    return moved;
}

// Once installed, the pipe belongs to the process. Closing a signal handler's
// descriptor would let an in-flight handler write to a later owner's fd.
static int mal_child_signal_start(void) {
    struct sigaction current;
    if (sigaction(SIGCHLD, nullptr, &current) < 0) return errno;
    // With a process.on("SIGCHLD") listener the bridging handler reports children here.
    bool bridged = current.sa_handler == mal_host_signal_handler;
    if ((!bridged && current.sa_handler != SIG_DFL) || (current.sa_flags & SA_NOCLDWAIT) != 0) return EBUSY;

    int fds[2];
    if (pipe2(fds, O_CLOEXEC) < 0) return errno;
    fds[0] = mal_reactor_move_above_stdio(fds[0]);
    fds[1] = mal_reactor_move_above_stdio(fds[1]);
    int error = 0;
    if (fds[0] < 0 || fds[1] < 0 || fcntl(fds[1], F_SETFL, O_NONBLOCK) < 0) {
        error = errno;
    } else {
        pthread_t thread;
        error = pthread_create(&thread, nullptr, mal_child_signal_dispatch, (void *) (intptr_t) fds[0]);
        if (error == 0) {
            pthread_detach(thread);
            fds[0] = -1;
            struct sigaction action = {.sa_handler = mal_child_signal_handler,
                .sa_flags = SA_NOCLDSTOP | SA_RESTART};
            sigemptyset(&action.sa_mask);
            atomic_store_explicit(&mal_child_signal_write_fd, fds[1], memory_order_release);
            if (bridged || sigaction(SIGCHLD, &action, nullptr) == 0) return 0;
            error = errno;
            atomic_store_explicit(&mal_child_signal_write_fd, -1, memory_order_relaxed);
        }
    }
    if (fds[0] >= 0) close(fds[0]);
    if (fds[1] >= 0) close(fds[1]);
    return error;
}

static int mal_child_signal_subscribe(MalReactor *r) {
    if (!r->wake_ready) return EIO;
    if (r->child_signal_count != 0) {
        r->child_signal_count++;
        return 0;
    }
    pthread_mutex_lock(&mal_child_signal_lock);
    int error = atomic_load_explicit(&mal_child_signal_write_fd, memory_order_relaxed) < 0
        ? mal_child_signal_start() : 0;
    if (error == 0) {
        r->child_signal_count = 1;
        r->child_signal_next = mal_child_signal_reactors;
        mal_child_signal_reactors = r;
    }
    pthread_mutex_unlock(&mal_child_signal_lock);
    return error;
}

static void mal_child_signal_unsubscribe(MalReactor *r) {
    if (--r->child_signal_count != 0) return;
    pthread_mutex_lock(&mal_child_signal_lock);
    MalReactor **link = &mal_child_signal_reactors;
    while (*link != r) link = &(*link)->child_signal_next;
    *link = r->child_signal_next;
    r->child_signal_next = nullptr;
    pthread_mutex_unlock(&mal_child_signal_lock);
}

static void mal_reactor_reap_signalled_children(MalReactor *r) {
    for (MalReactorProcess *process = r->processes; process != nullptr;) {
        MalReactorProcess *next = process->_next;
        if (process->_op.fd < 0) mal_reactor_reap_process(process, WNOHANG);
        process = next;
    }
}

static void mal_reactor_pidfd_ready(void *data) {
    mal_reactor_reap_process(data, 0);
}
#endif

static void mal_reactor_link_process(MalReactor *r, MalReactorProcess *process) {
    process->_reactor = r;
    process->_next = r->processes;
    if (r->processes != nullptr) r->processes->_previous = process;
    r->processes = process;
    if (!process->referenced) r->unreferenced_ops++;
}

int mal_reactor_add_process(MalReactor *r, MalReactorProcess *process) {
    if (r->backend_fd < 0) return EBADF;
    if (process->pid <= 0 || process->waker.fn == nullptr || process->_reactor != nullptr) return EINVAL;
#if MAL_REACTOR_KQUEUE
    MalReactorToken *token = mal_reactor_alloc_token(r);
    if (token == nullptr) return ENOMEM;
    token->process = process;
    int added;
    do {
        added = mal_kevent_change(r->backend_fd, (uintptr_t) process->pid, EVFILT_PROC,
            EV_ADD | EV_ONESHOT, NOTE_EXIT, token);
    }
    while (added < 0 && errno == EINTR);
    int error = added == 0 ? 0 : errno;
    if (error != 0) free(token);
    if (error != 0 && error != ESRCH) return error;

    process->_token = error == 0 ? token : nullptr;
    r->pending_ops++;
    mal_reactor_link_process(r, process);
    // Registration can miss a fast exit. An unreaped child retains its PID, so
    // ESRCH here means the process is already in exit and safe to wait for.
    if (error == ESRCH) mal_reactor_reap_process(process, 0);
#else
    int fd = -1;
#ifdef SYS_pidfd_open
    fd = mal_reactor_move_above_stdio((int) syscall(SYS_pidfd_open, process->pid, 0u));
#endif
    if (fd >= 0) {
        process->_op = (MalOp) {.fd = fd, .interest = MAL_IO_READ,
            .waker = {.fn = mal_reactor_pidfd_ready, .data = process}};
        if (mal_reactor_add_op(r, &process->_op)) {
            mal_reactor_link_process(r, process);
            return 0;
        }
        close(fd);
    }
    process->_op.fd = -1;
    int error = mal_child_signal_subscribe(r);
    if (error != 0) return error;
    r->pending_ops++;
    mal_reactor_link_process(r, process);
    // SIGCHLD might already have been delivered before this reactor subscribed.
    mal_reactor_reap_process(process, WNOHANG);
#endif
    return 0;
}

void mal_reactor_cancel_process(MalReactorProcess *process) {
    MalReactor *r = process->_reactor;
    if (r == nullptr) return;
#if MAL_REACTOR_KQUEUE
    if (process->_token != nullptr) {
        int removed;
        do {
            removed = mal_kevent_change(
                r->backend_fd, (uintptr_t) process->pid, EVFILT_PROC, EV_DELETE, 0, nullptr);
        }
        while (removed < 0 && errno == EINTR);
        MalReactorToken *token = process->_token;
        token->process = nullptr;
        if (removed == 0 || errno == ENOENT || errno == EBADF) {
            mal_reactor_retire_token(r, token);
        } else {
            // An event still owned by the kernel must keep an inert token.
            token->next = r->invalid_process_tokens;
            r->invalid_process_tokens = token;
        }
        process->_token = nullptr;
    }
    r->pending_ops--;
#else
    if (process->_op.fd >= 0) {
        (void) mal_reactor_cancel_op(r, &process->_op);
        close(process->_op.fd);
        process->_op.fd = -1;
    } else {
        mal_child_signal_unsubscribe(r);
        r->pending_ops--;
    }
#endif
    if (!process->referenced) r->unreferenced_ops--;
    if (process->_previous != nullptr) process->_previous->_next = process->_next;
    else r->processes = process->_next;
    if (process->_next != nullptr) process->_next->_previous = process->_previous;
    process->_reactor = nullptr;
    process->_previous = nullptr;
    process->_next = nullptr;
}

void mal_reactor_process_set_referenced(MalReactorProcess *process, bool referenced) {
    MalReactor *r = process->_reactor;
    if (r != nullptr && process->referenced != referenced) {
        r->unreferenced_ops += referenced ? -1 : 1;
    }
    process->referenced = referenced;
}

static void mal_reactor_reap_process(MalReactorProcess *process, int options) {
    int status = 0;
    pid_t waited;
    do { waited = waitpid((pid_t) process->pid, &status, options); }
    while (waited < 0 && errno == EINTR);
    if (waited == 0) return;
    process->status = status;
    process->error = waited < 0 ? errno : 0;
    mal_reactor_cancel_process(process);
    process->waker.fn(process->waker.data);
}

static inline void mal_reactor_spin_hint(void) {
#if defined(__aarch64__)
    __asm__ __volatile__("isb" ::: "memory");
#elif defined(__x86_64__) || defined(__i386__)
    __builtin_ia32_pause();
#endif
}

/* Spinning on more threads than there are usable cores only takes CPU from the
 * threads that would wake the spinners, so one core stays free of them. */
static _Atomic(i32) g_reactor_spinners;
static _Atomic(i32) g_reactor_spin_limit = -1;

static bool mal_reactor_spin_enter(void) {
    i32 limit = atomic_load_explicit(&g_reactor_spin_limit, memory_order_relaxed);
    if (limit < 0) {
        usize cpus = mal_gc_process_cpu_capacity();
        limit = cpus > (usize) INT32_MAX ? INT32_MAX - 1 : (i32) cpus - 1;
        atomic_store_explicit(&g_reactor_spin_limit, limit, memory_order_relaxed);
    }
    if (atomic_fetch_add_explicit(&g_reactor_spinners, 1, memory_order_relaxed) < limit) return true;
    atomic_fetch_sub_explicit(&g_reactor_spinners, 1, memory_order_relaxed);
    return false;
}

static i64 mal_reactor_spin_until_wake(MalReactor *r, i64 timeout) {
    i64 start = r->loop_now_ns;
    i64 limit = timeout >= 0 && timeout < MAL_REACTOR_SPIN_NS ? timeout : MAL_REACTOR_SPIN_NS;
    i64 elapsed = 0;
    while (elapsed < limit) {
        for (i32 i = 0; i < 64; i++) {
            if (atomic_load_explicit(&r->wake_pending, memory_order_relaxed)) {
                mal_reactor_update_time(r);
                return 0;
            }
            mal_reactor_spin_hint();
        }
        elapsed = mal_reactor_update_time(r) - start;
    }
    if (timeout >= 0 && timeout <= MAL_REACTOR_SPIN_NS) return 0;
    r->spin_before_park = false;
    if (timeout < 0) return timeout;
    return timeout > elapsed ? timeout - elapsed : 0;
}

/* Spins for a wake when the last park ended with one within MAL_REACTOR_SPIN_NS, as
 * when a worker gets its next task from a busy owner: a wake caught here costs the
 * producer no backend trigger and this thread no reschedule. A missed spin disables
 * the next one until a park ends that quickly again. I/O readiness isn't visible
 * while spinning, so a reactor with registered ops parks at once. Returns the
 * remaining timeout, zero once a wake arrived. */
static i64 mal_reactor_spin(MalReactor *r, i64 timeout) {
    if (!r->spin_before_park || r->pending_ops > 0 || !mal_reactor_spin_enter()) return timeout;
    timeout = mal_reactor_spin_until_wake(r, timeout);
    atomic_fetch_sub_explicit(&g_reactor_spinners, 1, memory_order_relaxed);
    return timeout;
}

/* Publishes `parked` before a blocking backend wait. Returns zero when a wake is
 * already pending, so the caller polls instead of blocking. */
static i64 mal_reactor_park(MalReactor *r, i64 timeout) {
    timeout = mal_reactor_spin(r, timeout);
    if (timeout == 0) return 0;
    atomic_store_explicit(&r->parked, true, memory_order_seq_cst);
    if (atomic_load_explicit(&r->wake_pending, memory_order_seq_cst)) return 0;
    return timeout;
}

static void mal_reactor_pump(MalReactor *r, bool blocking) {
    mal_reactor_update_time(r);
    // A waker may defer itself again; this pump owns only the initial ready batch.
    i32 ready_count = r->ready_op_count;
    for (i32 i = 0; i < ready_count && r->ready_ops != nullptr; i++) {
        MalOp *op = r->ready_ops;
        r->ready_ops = op->_ready_next;
        if (r->ready_ops == nullptr) {
            r->ready_ops_tail = nullptr;
        }
        op->active = false;
        op->_reactor = nullptr;
        op->_ready_next = nullptr;
        op->_queued_ready = false;
        r->ready_op_count--;
        r->pending_ops--;
        r->unreferenced_ops -= op->unreferenced;
        MalWaker waker = op->waker;
        waker.fn(waker.data);
    }
    i64 timeout;
    if (!blocking || ready_count > 0) {
        timeout = 0;
    } else if (r->timer_count > 0) {
        // No callback ran since the pump read the clock.
        i64 now = r->loop_now_ns;
        i64 deadline = r->timers[0]->deadline_ns;
        timeout = deadline > now ? deadline - now : 0;
    } else if (r->pending_ops > 0 ||
        atomic_load_explicit(&r->retained_work, memory_order_acquire) > 0 ||
        atomic_load_explicit(&r->wake_pending, memory_order_acquire)) {
        timeout = -1; // block until an fd event
    } else {
        return; // nothing pending
    }

    if (timeout != 0) timeout = mal_reactor_park(r, timeout);
    if (timeout != 0 || r->pending_ops > 0) {
        i64 parked_at = r->loop_now_ns;
        r->wake_dispatched = false;
        mal_backend_wait(r, timeout);
        if (timeout != 0) {
            r->spin_before_park =
                r->wake_dispatched && r->loop_now_ns - parked_at <= MAL_REACTOR_SPIN_NS;
        }
    }
    atomic_store_explicit(&r->parked, false, memory_order_seq_cst);
    // A waker that found this thread running left its wake here rather than in the backend.
    if (atomic_load_explicit(&r->wake_pending, memory_order_seq_cst)) mal_reactor_run_wake(r);

    // Fresh after the wait's callbacks, so a timer that came due during them fires now.
    i64 now = mal_reactor_update_time(r);
    while (r->timer_count > 0 && r->timers[0]->deadline_ns <= now) {
        MalTimer *t = mal_timer_remove_at(r, 0);
        if (t->postponed_ns > t->deadline_ns) {
            t->deadline_ns = t->postponed_ns;
            mal_reactor_add_timer(r, t);
            continue;
        }
        t->waker.fn(t->waker.data);
    }
}

void mal_reactor_wait(MalReactor *r) {
    mal_reactor_pump(r, true);
}

void mal_reactor_poll(MalReactor *r) {
    mal_reactor_pump(r, false);
}

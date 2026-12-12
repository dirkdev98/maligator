#pragma once

#include "heap.h"
#include "heap_string.h"
#include "object.h"
#include "value.h"

/*
 * DOM EventTarget + AbortSignal (runtime layer). One heap type backs both:
 * EventTarget instances and AbortSignal instances (AbortSignal.prototype inherits
 * EventTarget.prototype). The native (type, callback, once) listener list lives in
 * the struct, together with AbortSignal's native aborted/reason state. A GC tracer
 * marks the listener types, callbacks, and abort reason; a finalizer frees the
 * array.
 *
 * Event and AbortController are plain ordinary objects (no native state), so they
 * need no heap type here.
 */

typedef struct MalEventListener {
    MalString *type;
    MalValue callback;
    bool once;
    bool removed;
} MalEventListener;

// Custom tracers are mutator-owned; finalizers close native resources without entering JavaScript.
typedef struct MalEventTargetNativeOps {
    void (*trace)(void *native);
    void (*finalize)(void *native);
    bool message_port;
} MalEventTargetNativeOps;

typedef struct MalEventTargetObject {
    MalObject object;
    MalObjectStorage object_storage;
    MalEventListener *listeners;
    i32 count;
    i32 cap;
    i32 dispatch_depth;
    MalValue *dependents;
    i32 dependent_count;
    i32 dependent_cap;
    MalValue *abort_algorithms;
    i32 abort_algorithm_count;
    i32 abort_algorithm_cap;
    MalValue abort_reason;
    bool is_abort_signal;
    bool abort_pending;
    void *native;
    const MalEventTargetNativeOps *native_ops;
} MalEventTargetObject;

typedef struct MalVm MalVm;

/* Allocate a branded EventTarget with the supplied prototype. Runtime-owned web
 * objects such as performance use this to inherit the shared listener methods. */
MalEventTargetObject *mal_event_target_object_new(MalHeap *heap, MalObject *prototype);

/* Internal AbortSignal hooks for abortable web-standard algorithms. */
bool mal_abort_signal_is_signal(MalValue signal);
bool mal_abort_signal_is_aborted(MalValue signal);
MalValue mal_abort_signal_reason(MalValue signal);
MalValue mal_abort_signal_create_dependent(MalVm *vm, MalValue source);
/* A fresh AbortSignal that only runtime code can abort, as an AbortController's. */
MalValue mal_abort_signal_create(MalVm *vm);
/* The "signal abort" algorithm: runs the abort steps and listeners unless `signal`, which the
 * caller roots, already aborted. An undefined reason becomes an "AbortError" DOMException. */
void mal_abort_signal_abort(MalVm *vm, MalValue signal, MalValue reason);
void mal_abort_signal_add_algorithm(MalValue signal, MalValue algorithm);
void mal_abort_signal_remove_algorithm(MalValue signal, MalValue algorithm);

/* Throw a DOMException backed by the installed intrinsic prototype and hidden
 * name/message slots. The helper roots all intermediate values across GC. */
void mal_dom_exception_throw(MalVm *vm, const byte *message, const byte *name);

/* Install DOMException / Event / EventTarget / AbortController / AbortSignal on
 * globalThis (host entry only). */
void mal_events_install(MalVm *vm, MalObject *global_this);
/* Bracket host deliveries that call handlers outside EventTarget.dispatchEvent. */
void mal_event_begin_delivery(MalVm *vm, MalValue event, MalValue target);
void mal_event_end_delivery(MalVm *vm, MalValue event);
MalValue mal_event_new(MalVm *vm, const char *type, bool trusted);

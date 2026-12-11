#pragma once

#include "vm.h"

/* Native node:events installer. The compiler references this symbol only when a
 * reached host-module export survives DCE. */
void mal_host_install_node_events(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count, const MalHostLaunchContext *launch);

/* A native observer survives removeAllListeners. For a concrete emitter, the owner
 * roots receiver and unregisters the hook before its storage is released. An intrinsic
 * observer follows its realm's receiver and lives in isolate-local storage. */
typedef struct MalNodeEventsChangeHook {
    MalValue receiver;
    MalIntrinsic intrinsic;
    void (*changed)(MalVm *vm, MalValue receiver, void *owner);
    void *owner;
    struct MalNodeEventsChangeHook *next;
} MalNodeEventsChangeHook;
void mal_node_events_watch_changes(MalNodeEventsChangeHook *hook);
void mal_node_events_unwatch_changes(MalNodeEventsChangeHook *hook);

/** Listener count for `event` on `receiver`; 0 when it holds no emitter state. */
u32 mal_node_events_listener_count(MalVm *vm, MalValue receiver, const char *event);

/*
 * Calls `method` when it is the native EventEmitter on, once, prependListener,
 * prependOnceListener or removeListener, skipping the generic call a wrapper that
 * captured it would otherwise make. The caller runs in a native frame of the same
 * realm. Returns false, calling nothing, for any other function; a throw is left in
 * `vm->completion`.
 */
bool mal_node_events_call_listener_method(
    MalVm *vm, MalValue method, MalValue receiver, const MalValue *args, i32 argc, MalValue *out);

/*
 * Node's Readable, Writable and Duplex constructors and OutgoingMessage install
 * `_events` as an object literal naming the events they emit before EventEmitter
 * init runs. That puts the emitter in shape mode: removing an event's last listener
 * stores undefined and keeps the key, so adding and removing listeners reuses one
 * table shape. A table with a prototype is in shape mode; a plain emitter's table has
 * none.
 */
typedef enum {
    MAL_NODE_EVENTS_TABLE_READABLE,
    MAL_NODE_EVENTS_TABLE_WRITABLE,
    MAL_NODE_EVENTS_TABLE_DUPLEX,
    MAL_NODE_EVENTS_TABLE_OUTGOING,
    MAL_NODE_EVENTS_TABLE_COUNT,
} MalNodeEventsTable;
MalValue mal_node_events_new_table(MalVm *vm, MalNodeEventsTable kind);

/*
 * The listeners a constructed emitter holds for `name` when its `emit` is EventEmitter's
 * own, so a caller that recognizes them can do what the emit would: undefined, one
 * listener, or an array. False when another `emit` or a mixin's table is in place; the
 * caller then emits. The event name has static storage.
 */
bool mal_node_events_named_listeners(MalVm *vm, MalValue receiver, const char *name, MalValue *out);

/* Host emission still observes the live `emit` method. The event name has static storage. */
MalCompletion mal_node_events_emit_named(
    MalVm *vm, MalValue receiver, const char *name, const MalValue *argument);

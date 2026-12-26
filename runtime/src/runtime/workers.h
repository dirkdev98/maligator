#pragma once

#include "vm.h"
#include "vm_load.h"

/*
 * JavaScript worker isolates and MessagePort transport.
 *
 * Each worker is one pinned native thread with its own VM, heap, host reactor and
 * module state. Ports are VM-free native endpoint pairs; messages cross threads
 * only as MalSerializedValue snapshots and are deserialized on the receiving
 * isolate's mutator. No language value is ever reachable from another thread.
 */

/* A worker's module, compiled into the program. The image is immutable for the process
 * lifetime. */
typedef struct MalWorkerEntry {
    const char *href;
    const MalRuntimeImage *image;
    i32 module_function;
} MalWorkerEntry;

typedef struct MalWorkerDomain MalWorkerDomain;

/* Consumes the entries, their names and the pool name on success or failure. A domain is
 * immutable and may be retained across isolate threads. */
MalWorkerDomain *mal_worker_domain_adopt(
    MalWorkerEntry *entries, usize count, char *pool_entry);
void mal_worker_domain_retain(MalWorkerDomain *domain);
void mal_worker_domain_release(MalWorkerDomain *domain);

/* Owner-mutator only, after host attach. Existing descriptors and children retain
 * their original domain when this isolate installs a different generation. */
bool mal_workers_bind_domain(MalVm *vm, MalWorkerDomain *domain);

/* Worker threads in this process not yet joined. */
u32 mal_workers_live_count(void);

// A test driver can fail the mutator's next recipient allocation at a chosen stage.
extern _Thread_local bool (*mal_workers_test_recipient_allocation_hook)(usize retained, usize capacity);

/* maligator:internal/workers native exports (Worker, MessageChannel, MessagePort,
 * receiveMessageOnPort, capabilities, createWorkerUrl, parentPort, workerData,
 * poolEntry). */
void mal_host_install_maligator_internal_workers(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count, const MalHostLaunchContext *launch);

/* Install the calling isolate's worker state on its mutator, after
 * mal_host_attach. Idempotent; the installers call it lazily. */
bool mal_workers_install(MalVm *vm);

/* Terminate and join every worker this isolate started, then close its ports.
 * Call on the owner mutator before host detach / mal_vm_free and before a main
 * isolate returns from main (no worker thread may outlive the process image). */
void mal_workers_shutdown(MalVm *vm);

/* True on a worker isolate's mutator thread. */
bool mal_workers_is_worker(void);

/* Body index of a declared entry in the VM's compiled image, or zero. */
i32 mal_workers_module_function(MalVm *vm, MalValue descriptor);
i32 mal_workers_resolve_module(MalVm *vm, const MalRuntimeImage *image, const char *specifier);
/* Worker thread id of the calling isolate (0 on the main isolate). */
u32 mal_workers_thread_id(void);

/* Worker-local process.exit: record `code`, stop this isolate's loop and leave a
 * pending throw so the current JS unwinds. False on the main isolate. */
bool mal_workers_exit_current(MalVm *vm, int code);

/* MessagePort, WorkerUrl and transferable-stream serializer hooks for structuredClone.
 * Ports, URLs and clone marks exist only after the isolate installs workers; encoding
 * a stream installs it. Null only for a VM other than this thread's isolate. The table
 * is process-static and sets `validate` (closed/moved listed ports, locked streams)
 * and `reject` (markAsUncloneable).
 * mal_workers_prepare_commit is mal_serialized_value_validate; mal_serialize_commit
 * revalidates on its own, so callers only need it when user code ran in between. */
typedef struct MalSerializeHooks MalSerializeHooks;
typedef struct MalSerializedValue MalSerializedValue;
const MalSerializeHooks *mal_workers_get_serialize_hooks(MalVm *vm);
bool mal_workers_prepare_commit(MalVm *vm, MalSerializedValue *snapshot, const char **error);

/* After mal_deserialize with these hooks: adopt transferred MessagePorts the value
 * did not reference, so their channels close only when the receiver wrappers are
 * collected rather than at snapshot release. Returns false with a pending throw. */
bool mal_workers_adopt_transferred(MalVm *vm, MalSerializedValue *snapshot);

/* Node markAsUncloneable: later clones of `object` (an object only) throw a
 * DataCloneError in this isolate. Primitives are ignored. */
void mal_workers_mark_uncloneable(MalVm *vm, MalValue object);

/* Node markAsUntransferable: a marked object (objects only) in a later transfer list
 * fails with DataCloneError in this isolate; it stays cloneable. */
void mal_workers_mark_untransferable(MalVm *vm, MalValue object);
bool mal_workers_is_marked_untransferable(MalVm *vm, MalValue object);

/* Node environmentData Map of the calling isolate, created on first use. A Node
 * worker starts with a clone of its parent's map taken at construction. */
MalValue mal_workers_environment_data(MalVm *vm);

/* Node-flavoured surface shared with node:worker_threads. */

/* Throws, in a worker that started for it, why this program cannot run the file `href`. It
 * comes from the module, because every program that can clone a value links the start of a
 * worker, but only one with this module needs to parse a file URL. */
typedef void (*MalWorkerThrowUnrunnable)(MalVm *vm, const char *href);
MalValue mal_workers_node_worker_constructor(MalVm *vm, MalWorkerThrowUnrunnable throw_unrunnable);
void mal_workers_throw_file_not_included(MalVm *vm);
MalValue mal_workers_node_message_channel_constructor(MalVm *vm);
MalValue mal_workers_node_message_port_constructor(MalVm *vm);
MalValue mal_workers_node_broadcast_channel_constructor(MalVm *vm);
MalValue mal_workers_receive_message_function(MalVm *vm);
MalValue mal_workers_parent_port(MalVm *vm);
MalValue mal_workers_worker_data(MalVm *vm);

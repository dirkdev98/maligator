/** Free-compatible count * size storage with native alignment; overflow and allocation failure return null. */
void *mal_ffi_allocate_storage(size_t count, size_t size, size_t alignment);

/** Zero count * size bytes with native alignment; overflow and allocation failure return null. */
void *mal_ffi_calloc_storage(size_t count, size_t size, size_t alignment);

void *mal_ffi_scratch_allocate(MalVm *vm, MalFfiScratch *scratch, size_t count,
    size_t size, size_t alignment, size_t reserve);

void mal_ffi_scratch_free(MalFfiScratch *scratch, void *data);

void mal_ffi_scratch_release(MalVm *vm, MalFfiScratch *scratch);

/** Snapshot native storage before allocating a JavaScript result. */
MalValue mal_ffi_get_global_value(MalVm *vm, const MalFfiGlobal *global, const MalFfiSite *site);

/** Copies outlive the assigning VM and remain owned until replacement or clearing. */
bool mal_ffi_set_global_value(MalVm *vm, const MalFfiGlobal *global, MalValue value, const MalFfiSite *site);

/** Read a separately exported count under the retained-global lock, without VM allocation. */
void mal_ffi_read_global_count(void (*read)(void *out), void *out);

/**
 * Wrap a resource in a new handle: `value` is the pointer, or the address of the
 * struct to copy. Disposing an owned handle releases the resource; a borrowed
 * handle only closes. `fresh` asserts a new lifetime even when C reuses the
 * address of a closing handle.
 */
MalValue mal_ffi_new_handle(
    MalVm *vm, const MalFfiLibrary *library, const MalFfiHandleType *type, void *value,
    bool owned, bool fresh);

/**
 * Wrap a library pointer to a complete struct whose handle type otherwise copies
 * structs. The handle keeps that pointer as its storage, so C changes stay visible
 * and destroy receives it; the handle never frees it itself.
 */
MalValue mal_ffi_new_struct_pointer_handle(
    MalVm *vm, const MalFfiLibrary *library, const MalFfiHandleType *type, void *value,
    bool owned);

/** A canonical borrowed child whose owning resource remains reachable and guarded. */
MalValue mal_ffi_new_owner_handle(
    MalVm *vm, const MalFfiLibrary *library, const MalFfiHandleType *type,
    void *value, MalValue owner);

/** Prove the destruction boundary before reading a borrowed descendant's C fields. */
bool mal_ffi_owner_ready(MalVm *vm, MalValue value, const MalFfiSite *site);

/** Library lifetime survives view disposal and protects native-only result cleanup. */
MalValue mal_ffi_new_library_handle(
    MalVm *vm, const MalFfiLibrary *library, const MalFfiHandleType *type, void *value);

bool mal_ffi_is_library_resource(const MalFfiHandleType *type, const void *value);

/** Reserve native teardown state before admitting an owned-pointer worker result. */
bool mal_ffi_discards_init(MalVm *vm, MalFfiDiscards *discards,
    MalFfiDiscardedHandle *items, int32_t capacity);

void mal_ffi_discards_finish(MalFfiDiscards *discards);

/** Record conversion attempts and return whether an abandoned pointer needs destruction.
 * Native-only callers use the frozen claims published before VM teardown releases work.
 */
bool mal_ffi_discard_claim(MalVm *vm, MalFfiDiscards *discards,
    const MalFfiHandleType *type, const void *value, bool fresh);

/** Query raw ownership without allocating or recording a conversion attempt. */
bool mal_ffi_discard_needed(MalVm *vm, const MalFfiDiscards *discards,
    const MalFfiHandleType *type, const void *value, bool fresh);

bool mal_ffi_same_resource(const MalFfiHandleType *left_type, const void *left,
    const MalFfiHandleType *right_type, const void *right);

void mal_ffi_discard_resource(MalVm *vm, const MalFfiDiscards *discards,
    const MalFfiHandleType *type, void *value, bool fresh);

/**
 * Allocate zeroed caller storage and wrap its stable pointer. Disposing or collecting
 * this handle frees the outer storage; C initialization and cleanup are explicit.
 */
MalValue mal_ffi_allocate_handle(
    MalVm *vm, const MalFfiLibrary *library, const MalFfiHandleType *type,
    size_t size, size_t alignment);

/** Validate a native queried layout before allocating zeroed opaque caller storage. */
MalValue mal_ffi_allocate_opaque_handle(
    MalVm *vm, const MalFfiLibrary *library, const MalFfiHandleType *type,
    uint64_t size, uint64_t alignment, const MalFfiSite *site);

/** Allocate caller storage for a trailing array, rejecting size and alignment-rounding overflow. */
MalValue mal_ffi_allocate_trailing_handle(
    MalVm *vm, const MalFfiLibrary *library, const MalFfiHandleType *type,
    uint64_t count, size_t offset, size_t stride, size_t minimum, size_t alignment,
    const MalFfiSite *site);

/**
 * A borrowed handle for a callback argument. It reads as closed once the callback
 * returns, unless the program already held a handle for the same pointer.
 */
MalValue mal_ffi_new_callback_handle(
    MalVm *vm, const MalFfiLibrary *library, const MalFfiHandleType *type, void *value);

/** Bracket a trampoline that lends handles: the callback invocation they belong to. */
bool mal_ffi_callback_enter(MalVm *vm);

void mal_ffi_callback_leave(MalVm *vm);

/**
 * The resource behind an open handle of `type`: the pointer, or the address of
 * the copied struct, which the library may update in place. A nullable site
 * accepts null and yields a null pointer. With a non-null `pin`, the handle stays
 * open until `mal_ffi_unpin_handle` receives `*pin`: JavaScript that runs during
 * the call, in a getter or a callback, cannot close it while C uses it.
 */
bool mal_ffi_to_handle(
    MalVm *vm, MalValue value, const MalFfiHandleType *type, bool nullable,
    const MalFfiSite *site, void **out, void **pin);

void mal_ffi_unpin_handle(void *pin);

/** Managed state permits one C operation at a time; aliases share that operation. */
bool mal_ffi_begin_handle_use(MalVm *vm, void *pin, const void *operation, const MalFfiSite *site);

void mal_ffi_end_handle_use(MalVm *vm, void *pin, const void *operation, const MalFfiSite *site, bool check);

bool mal_ffi_handle_idle(MalVm *vm, MalValue value, const MalFfiSite *site);

MalValue mal_ffi_state_value(MalVm *vm, MalValue value, const MalFfiHandleType *type, int32_t field, const MalFfiSite *site);

bool mal_ffi_set_state_value(MalVm *vm, MalValue value, const MalFfiHandleType *type, int32_t field, MalValue input, const MalFfiSite *site);

/** Worker pins block field reads and reject resources a callback only lends. */
bool mal_ffi_to_worker_handle(
    MalVm *vm, MalValue value, const MalFfiHandleType *type, bool nullable,
    const MalFfiSite *site, void **out, void **pin);

void mal_ffi_unpin_worker_handle(void *pin);

/** Begin cleanup with the sole pin, rejecting reentry until its result is known. */
bool mal_ffi_begin_handle_close(MalVm *vm, void *pin, bool worker, const MalFfiSite *site);

bool mal_ffi_begin_handle_initialization(MalVm *vm, void *pin, const MalFfiHandleType *type,
    bool worker, const MalFfiSite *site);

void mal_ffi_finish_handle_initialization(MalValue value, bool initialized);

/** Reject ambiguous pointer results before C can create a resource at a closing address. */
bool mal_ffi_handle_results_ready(MalVm *vm, const MalFfiHandleType *type, const MalFfiSite *site);

/** Finish cleanup, restoring a failed handle or closing a released resource. */
void mal_ffi_finish_handle_close(MalValue value, bool released);

/**
 * Fill each slot with its export. A VM materializes each export once, so every
 * image that imports the module observes the same function and constant values.
 */
void mal_ffi_install(
    MalVm *vm, const MalFfiLibrary *library, const MalHostInstallSlot *slots, int32_t count);

/** Capture a function pointer's object representation in private, GC-traced slots. */
MalValue mal_ffi_new_callable(
    MalVm *vm, const char *name, int32_t length, MalFfiFunction function,
    const void *target, size_t target_size, MalValue owner);

/** Validate the signature and pin a captured owner before argument conversion. */
bool mal_ffi_callable_target(
    MalVm *vm, MalValue callee, MalFfiFunction function, void *target,
    size_t target_size, const MalFfiHandleType *owner_type, void **owner_pin, MalValue *owner_value,
    const MalFfiSite *site);

/** Throw a TypeError naming what the site expects; returns false. */
bool mal_ffi_expected(MalVm *vm, const MalFfiSite *site, const char *expectation);

/** The general case of `mal_ffi_to_integer`, for any value. */
bool mal_ffi_number_to_integer(
    MalVm *vm, MalValue value, int32_t bits, bool is_signed, const MalFfiSite *site, int64_t *out);

/** An integer of `bits` width (1 through 64), given as a BigInt. */
bool mal_ffi_to_int64(
    MalVm *vm, MalValue value, int32_t bits, const MalFfiSite *site, int64_t *out);

bool mal_ffi_to_uint64(
    MalVm *vm, MalValue value, int32_t bits, const MalFfiSite *site, uint64_t *out);

/** Borrowing excludes JS reentry and pointer results; counted inputs allow embedded NUL. */
bool mal_ffi_to_string(
    MalVm *vm, MalValue value, bool nullable, uint32_t flags, const MalFfiSite *site, MalFfiString *out);

void mal_ffi_string_release(MalFfiString *string);

/** A heap copy the caller frees, for strings that outlive one conversion such as global values. */
bool mal_ffi_to_owned_string(MalVm *vm, MalValue value, const MalFfiSite *site, char **out);

bool mal_ffi_texts_add(MalVm *vm, MalFfiTexts *texts, MalValue value, const MalFfiSite *site, char **out);

void mal_ffi_texts_free(MalFfiTexts *texts);

/**
 * The memory of an ArrayBuffer or view, which C may read and write until the call
 * returns. Shared buffers are rejected, and a binding resolves buffers after every
 * other argument so no JavaScript runs between this and the call. With a non-null
 * `pin`, for a call that can run callbacks, the buffer stays pinned against
 * detaching and transfer until `mal_ffi_unpin` receives `*pin`. A `writable` parameter rejects immutable
 * buffers, whose contents must never change.
 */
bool mal_ffi_to_bytes(
    MalVm *vm, MalValue value, bool nullable, bool writable, const MalFfiSite *site,
    void **data, size_t *length, void **pin);

/** A direct TypedArray brand check, without proxies or observable property reads. */
bool mal_ffi_is_typed_array(MalValue value);

/**
 * A new dense Array holding `length` C numbers of `kind`, boxed as their scalar
 * results are. Excludes the 64-bit kinds, whose elements allocate BigInts.
 */
MalValue mal_ffi_numeric_array(MalVm *vm, const void *data, int32_t length, MalFfiNumericKind kind);

/**
 * Resolve matching numeric storage after all argument getters. The extent is
 * current, attached, unshared, and compatible with the C element layout; storage C
 * may write is also mutable. A non-null pin protects the storage until
 * `mal_ffi_unpin`; numeric writes remain possible.
 */
bool mal_ffi_to_numeric_view(
    MalVm *vm, MalValue value, MalFfiNumericKind expected, size_t element_size, size_t alignment,
    bool writable, const MalFfiSite *site, const void **data, int32_t *length, void **pin);

/** Copy a fixed row after checking its UTF-8 capacity or exact byte length. */
bool mal_ffi_to_fixed_string(MalVm *vm, MalValue value, void *target, size_t capacity, const MalFfiSite *site);

bool mal_ffi_to_fixed_bytes(MalVm *vm, MalValue value, void *target, size_t capacity, const MalFfiSite *site);

/** Release a native buffer loan; null is ignored. */
void mal_ffi_unpin(void *pin);

/** The element count of an array argument; null yields 0 for a nullable site. */
bool mal_ffi_to_array_length(
    MalVm *vm, MalValue value, bool nullable, const MalFfiSite *site, int32_t *length);

/** Check that a buffer or array count fits the C integer parameter that carries it. */
bool mal_ffi_check_count(
    MalVm *vm, size_t count, int32_t bits, bool is_signed, const MalFfiSite *site);

/**
 * Check that a buffer or array of `available` units holds the `required` units its
 * length factors multiply to. `valid` is false when a factor is negative or the
 * product overflows 64 bits.
 */
bool mal_ffi_check_extent(
    MalVm *vm, uint64_t available, uint64_t required, bool valid, const char *unit,
    const MalFfiSite *site);

/** Check a native count before allocating or reading a caller-owned array buffer. */
bool mal_ffi_check_array_count(
    MalVm *vm, uint64_t count, uint64_t capacity, const MalFfiSite *site);

/**
 * Read a nested record argument's immediate fields into `leaves`, depth first in
 * field order, when the record and every nested one is an ordinary object with its
 * record's shape. Otherwise false, with nothing thrown: the binding then reads each
 * level with `mal_ffi_record_fields`.
 */
bool mal_ffi_record_leaves(MalVm *vm, MalValue record, MalFfiRecordType *type, MalValue *leaves);

/**
 * Read every field of a record argument into `values`, which must stay rooted
 * while the binding converts them. An ordinary object with the record's shape,
 * such as a matching object literal, is read slot by slot; any other object reads
 * each field with [[Get]].
 */
bool mal_ffi_record_fields(
    MalVm *vm, MalValue record, MalFfiRecordType *type, const MalFfiSite *site,
    MalValue *values);

/**
 * Copy own slots of exact ordinary record shapes in a dense Array, without running
 * getters or traps. False means ineligible; ignore any copied prefix and convert
 * sequentially. The caller keeps the array rooted while its slots are read.
 */
bool mal_ffi_try_record_elements(
    MalVm *vm, MalValue array, int32_t length, MalFfiRecordType *type,
    MalValue *values);

/**
 * Copy a packed ordinary Number Array without invoking JavaScript. On false,
 * ignore the destination and convert sequentially. The caller roots the source.
 */
bool mal_ffi_try_f64_elements(MalValue array, int32_t length, double *out);

/**
 * The same for exact integers of 8, 16 or 32 `bits`, into elements of that width.
 * False leaves no thrown exception, so the sequential conversion reports the failure.
 */
bool mal_ffi_try_integer_elements(
    MalValue array, int32_t length, int32_t bits, bool is_signed, void *out);

/** Read element `index` of an array that must have exactly `length` elements. */
bool mal_ffi_element(
    MalVm *vm, MalValue array, int32_t index, int32_t length, const MalFfiSite *site, MalValue *out);

/** BigInt results allocate and may throw an allocation error. */
MalValue mal_ffi_from_int64(MalVm *vm, int64_t value);

MalValue mal_ffi_from_uint64(MalVm *vm, uint64_t value);

/** Copy a NUL-terminated UTF-8 string, replacing malformed sequences; NULL yields null. */
MalValue mal_ffi_from_string(MalVm *vm, const char *value);

/** Copy exactly length UTF-8 bytes, replacing invalid sequences and preserving NULs. */
MalValue mal_ffi_from_string_length(MalVm *vm, const char *value, size_t length);

/** Decode a character row only when its terminator lies within the native bound. */
MalValue mal_ffi_from_fixed_string(MalVm *vm, const void *value, size_t capacity);

/** Copy a counted callback argument on its producer thread without touching the VM. */
MalFfiCopyStatus mal_ffi_copy_callback_bytes(
    const void *source, uint64_t length, bool text, void **out);

/** Preserve native element alignment while copying a notification's array storage. */
MalFfiCopyStatus mal_ffi_copy_callback_array(
    const void *source, uint64_t length, size_t stride, size_t alignment, void **out);

/** Copy a pointer table and its terminated strings into one message-owned allocation. */
MalFfiCopyStatus mal_ffi_copy_callback_strings(
    const void *source, uint64_t length, size_t stride, size_t alignment, void **out);

/** Report a producer's copy failure when its message reaches the VM thread. */
void mal_ffi_callback_copy_error(MalVm *vm, MalFfiCopyStatus status);

/** Copy `length` bytes into a new Uint8Array. */
MalValue mal_ffi_from_bytes(MalVm *vm, const void *data, size_t length);

/**
 * An ordinary object for a struct passed by value, created with its final shape.
 * `values` holds one value per field and must stay rooted until this returns.
 */
MalValue mal_ffi_new_record(MalVm *vm, MalFfiRecordType *type, const MalValue *values);

MalValue mal_ffi_new_array(MalVm *vm, int32_t length);

/** Store an element; both values stay rooted for the duration of the call. */
bool mal_ffi_set_element(MalVm *vm, MalValue array, int32_t index, MalValue value);

/**
 * An Array of `length` whose elements arrive in order through `mal_ffi_push_element`,
 * without property stores. The caller roots it; unfilled slots read as holes.
 */
MalValue mal_ffi_new_dense_array(MalVm *vm, int32_t length);

/** Append element `index`, which must follow the elements already pushed. */
bool mal_ffi_push_element(MalVm *vm, MalValue array, int32_t index, MalValue value);

bool mal_ffi_threw(MalVm *vm);

/** Record the owning thread before C can call a stack or retained context. */
void mal_ffi_callback_init(MalFfiCallback *callback, MalVm *vm, MalValue function);

bool mal_ffi_callback_own(MalVm *vm, MalFfiCallback *callback, MalValue value,
    const void *operation, const MalFfiSite *site);

bool mal_ffi_callback_pin_owner(MalVm *vm, MalFfiCallback *callback, MalValue *value, void **pin,
    const MalFfiSite *site);

void *mal_ffi_callback_result_copy(
    MalVm *vm, MalFfiCallback *callback, const void *source, size_t length, bool terminated,
    bool registration);

/** Lease a program-held resource and backing stores through its call or registration. */
bool mal_ffi_callback_result_handle(
    MalVm *vm, MalFfiCallback *callback, MalValue value, const MalFfiHandleType *type,
    bool nullable, bool registration, const MalFfiSite *site, void **out);

/** Retire call-scoped copies after output conversion, or a retained context's final native reference. */
void mal_ffi_callback_results_free(MalFfiCallback *callback);

/**
 * A callback context for a library that keeps the callback after the call returns.
 * It roots `function` until the library passes it to `mal_ffi_release`. Null after
 * an allocation throw.
 */
MalFfiCallback *mal_ffi_keep(MalVm *vm, MalValue function);

/** Prepare a one-shot close, rooting its handle and leasing retained backing stores. */
bool mal_ffi_close_prepare(
    MalVm *vm, MalFfiCallback *callback, MalValue handle, const void *site,
    const MalFfiSite *error);

/** Publish the close before admission; adopts the converted handle's pin. */
void mal_ffi_close_commit(MalFfiCallback *callback, void **pin, bool worker);

/** Snapshot registrations after replacement commits, immediately before C runs. */
void mal_ffi_close_start(MalFfiCallback *callback);

/** Restore VM ownership only when worker admission failed and C never received the close. */
void mal_ffi_close_cancel(MalFfiCallback *callback, void **pin);

/** Claim a completion once, retaining its context through the native callback frame. */
MalFfiCallback *mal_ffi_close_take(const void *site, void *key, MalFfiCallback *data);

MalValue mal_ffi_close_value(MalFfiCallback *callback);

/** Invalidate the wrapper and retire VM pins before running completion JavaScript. */
void mal_ffi_close_finish(MalFfiCallback *callback);

/** Retire C's ownership and the execution reference acquired by close_take. */
void mal_ffi_close_return(MalFfiCallback *callback);

/**
 * The destructor a binding hands the library for a kept callback's user data. A
 * release from another thread, or from a destroy function the collector runs, is
 * queued and completes later on the VM thread.
 */
void mal_ffi_release(void *data);

/**
 * The VM a callback runs in, or null when JavaScript cannot run: once that VM
 * is gone, or while the collector runs a handle's destroy function. Aborts when the
 * library calls back from another thread.
 */
MalVm *mal_ffi_callback_vm(MalFfiCallback *callback);

MalVm *mal_ffi_callback_owner_vm(MalFfiCallback *callback);

/**
 * How many library callbacks have entered `vm`. Unchanged across a C call, no
 * JavaScript ran during it, so its results convert as in a callback-free program.
 */
uint64_t mal_ffi_reentries(MalVm *vm);

/**
 * Whether an enclosing result conversion still holds claims. A result that takes
 * ownership of a pointer such a conversion claims needs its own transaction.
 */
bool mal_ffi_results_pending(MalVm *vm);

/** Keep a native invocation alive if completion retires its registry ownership. */
void mal_ffi_callback_hold(MalFfiCallback *callback);

void mal_ffi_callback_drop(MalFfiCallback *callback);

/**
 * Abort for a callback without user data that arrives outside the call it was passed
 * to, or on another thread.
 */
[[noreturn]] void mal_ffi_callback_lost(void);

/**
 * `mal_ffi_keep` for a callback the library may also call from other threads, whose
 * calls then queue for the VM thread. Needs an event loop, which waits while any such
 * callback is kept. Null after a throw.
 */
MalFfiCallback *mal_ffi_keep_queued(MalVm *vm, MalValue function);

/** Whether a call of the callback arrives on its VM's thread, or once that VM is gone. */
bool mal_ffi_callback_here(MalFfiCallback *callback);

/**
 * Reserve a queued call of a callback with user data, which keeps the context alive
 * until `mal_ffi_callback_queue` consumes the reservation. `mal_ffi_replaced`
 * reserves for callbacks without user data, under the lock their setters take.
 */
void mal_ffi_callback_reserve(MalFfiCallback *callback);

/**
 * From another thread: queue `run(vm, callback, message)` for the VM thread, which
 * frees the message with `release` afterwards. Consumes the reservation and the
 * message, which may be null when copying it failed; false when the call was dropped.
 */
bool mal_ffi_callback_queue(
    MalFfiCallback *callback, MalFfiQueuedRun run, void *message, MalFfiQueuedFree release);

/**
 * Consume a reservation and message, waiting on a foreign thread for successful VM
 * execution. The returned request retains the message until its explicit release,
 * including on cancellation. Read result storage only after success. The generated
 * entry disables cancellation until its request and native references retire.
 * Release a non-null request even when waiting returns false.
 */
bool mal_ffi_callback_wait(
    MalFfiCallback *callback, MalFfiQueuedRun run, void *message, MalFfiQueuedFree release,
    MalFfiWait **request);

void mal_ffi_callback_wait_release(MalFfiWait *request);

int mal_ffi_callback_wait_enter(void);

void mal_ffi_callback_wait_leave(int cancellation_state);

/** Cancel waiting callbacks before joining any thread that might be producing one. */
void mal_ffi_callbacks_shutdown(MalVm *vm);

/**
 * Reserve a setter's key without changing its current callback. On success the
 * transaction owns the callback's base reference and remains at this address until
 * finish. The binding selects its trampoline using `lane`; another setter for the
 * reserved key throws. A failed preparation leaves ownership with the caller.
 */
bool mal_ffi_replace_prepare(
    MalVm *vm, MalFfiReplaced *site, void *key, MalFfiCallback *callback,
    MalFfiReplacement *replacement);

/** Publish the prepared callback immediately before C runs, without touching the VM. */
void mal_ffi_replace_commit(MalFfiReplacement *replacement);

/** End previous result publications at C return; native references retire at finish. */
void mal_ffi_replace_return(MalFfiReplacement *replacement);

/** Retire the previous callback, or the unsubmitted callback, after C stops using it. */
void mal_ffi_replace_finish(MalFfiReplacement *replacement);

/**
 * The callback `site` keeps for `key`, for a trampoline that receives no user data,
 * or null. When it belongs to a VM on another thread, a queued callback's call is
 * reserved, and any other aborts. A nonnull result owns an execution reference
 * that the entry wrapper retires with `mal_ffi_callback_drop` after returning or
 * handing its separate queued reservation to the inbox.
 */
MalFfiCallback *mal_ffi_replaced(MalFfiReplaced *site, void *key, unsigned lane);

/**
 * Bracket a C call that may run JavaScript when the binding runs as an ordinary
 * native call, which keeps the collector off: everything the binding holds is
 * rooted, so the collector may run inside callbacks instead of letting a
 * long-running call grow the heap. The end also completes queued releases.
 */
void mal_ffi_collectable_begin(MalVm *vm);

void mal_ffi_collectable_end(MalVm *vm);

/**
 * Run `run(data)` on a blocking worker thread, then `complete(vm, data, ran)` on the
 * VM thread: its value fulfills `*promise`, its throw rejects it. `ran` is false when
 * the work was cancelled before it ran; complete still releases what the call held.
 * Teardown calls `complete` with false to retire pins without reading worker state;
 * producers may still be running until the host joins them. `release(data)` frees
 * the data on the owning VM thread after both sides retire it, including a producer
 * joined during shutdown. `keep` and compound input values stay rooted through
 * result conversion and release; shutdown disables collection until heap teardown.
 * Callback contexts remain native until the worker retires. Unhandled callback
 * errors reject this promise; nested JavaScript catches keep their normal behavior.
 * False with a pending throw, leaving `data` to the caller.
 */
bool mal_ffi_async(
    MalVm *vm, void *data, MalFfiAsyncRun run, MalFfiAsyncComplete complete,
    MalFfiAsyncRelease release, const MalValue *keep, int32_t keep_count,
    const MalFfiInputs *inputs, MalFfiCallback *const *callbacks, int32_t callback_count,
    MalValue *promise, bool must_run);

/** A promise rejected with the pending throw, which this clears. */
MalValue mal_ffi_rejected(MalVm *vm);

/** Check that a callback argument is callable; null passes for a nullable site. */
bool mal_ffi_to_function(MalVm *vm, MalValue value, bool nullable, const MalFfiSite *site);

/**
 * Call a callback's JavaScript function with `args`, which must stay rooted. Returns
 * false with a pending throw that later callbacks of the call see through `mal_ffi_threw`.
 */
bool mal_ffi_call(
    MalVm *vm, MalValue function, const MalValue *args, int32_t count, MalValue *result);

/** Throw the engine's allocation error after a binding's own allocation failed. */
bool mal_ffi_out_of_memory(MalVm *vm);

void mal_ffi_root(MalFfiRoots *roots, MalValue *slots, int32_t count);

void mal_ffi_unroot(MalFfiRoots *roots);

/**
 * Stage pointer views and ownership until every output and final input check succeeds.
 * Inventory all claims before conversion, including aliases that conversion can expose.
 * Initialize before input roots and finish after their release, in root-stack order.
 */
void mal_ffi_results_init(MalFfiResults *results, MalFfiResultClaim *claims,
    MalValue *handles, int32_t capacity);

/** Grow before inventory; raw resources still belong to the caller if reservation fails. */
bool mal_ffi_results_reserve(MalVm *vm, MalFfiResults *results, uint64_t capacity);

/** Register alias freshness before ordered claims choose their type and ownership. */
void mal_ffi_result_hint(MalFfiResults *results, const MalFfiHandleType *type, void *value);

void mal_ffi_result_claim(MalVm *vm, MalFfiResults *results,
    const MalFfiHandleType *type, void *value, bool owned, bool fresh);

MalValue mal_ffi_result_handle(MalVm *vm, MalFfiResults *results,
    const MalFfiLibrary *library, const MalFfiHandleType *type, void *value,
    bool owned, bool fresh);

void mal_ffi_results_finish(MalVm *vm, MalFfiResults *results);

void mal_ffi_inputs_init(MalFfiInputs *inputs, const void *operation, bool worker);

void mal_ffi_inputs_unroot(MalFfiInputs *inputs);

void mal_ffi_inputs_release(MalVm *vm, MalFfiInputs *inputs, const MalFfiSite *site, bool check);

bool mal_ffi_input_handle(MalVm *vm, MalFfiInputs *inputs, MalValue value,
    const MalFfiHandleType *type, bool nullable, const MalFfiSite *site, void **out);

/** Lease owner-bound inputs before publishing a retained callback to C. */
bool mal_ffi_callback_retain_owners(MalVm *vm, MalFfiCallback *callback, MalValue value, const MalFfiInputs *inputs,
    const MalFfiSite *site);

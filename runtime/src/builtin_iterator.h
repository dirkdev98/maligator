#pragma once

#include "./defaults.h"
#include "function_object.h"
#include "iterator_object.h"
#include "intrinsics.h"

typedef struct MalVm MalVm;
typedef struct MalArrayObject MalArrayObject;

MalIntrinsic mal_vm_iterator_prototype_slot(MalIteratorKind kind);

/**
 * The builtin Array iterator `next` callback (mal_builtin_array_iterator_next), cached
 * at install. The inline iterator-step fast path (mal_vm_iterator_step_fast) compares
 * a captured next against it to confirm the array-iterator protocol is unpatched
 * before advancing a dense array directly.
 */

/**
 * Spec IteratorRecord: the iterator object together with its cached next
 * method, so a mutated `next` is not observed mid-iteration.
 */
typedef struct MalIteratorRecord {
    MalValue iterator;
    MalValue next_method;
} MalIteratorRecord;

/** An exact script next can return its own fresh result fields without making the object. */
int mal_vm_try_script_iterator_next(
    MalVm *vm, const MalIteratorRecord *record, MalValue *value, bool *done
);

typedef enum MalIteratorCursorProtocol : u8 {
    MAL_ITERATOR_CURSOR_ARRAY_VALUES,
    MAL_ITERATOR_CURSOR_STRING_VALUES,
    MAL_ITERATOR_CURSOR_TYPED_ARRAY_VALUES,
    MAL_ITERATOR_CURSOR_MAP,
    MAL_ITERATOR_CURSOR_SET,
    MAL_ITERATOR_CURSOR_MAP_OR_SET,
} MalIteratorCursorProtocol;

/** A built-in iterator whose captured next method still names its own protocol. */
MalIteratorObject *mal_vm_iterator_exact_cursor(const MalIteratorRecord *record);

MalIteratorObject *mal_vm_iterator_protocol_cursor(
    const MalIteratorRecord *record, MalIteratorCursorProtocol protocol);

/**
 * A for-of over an exact Array, a primitive String, or (for compiled for-of only) an
 * exact Set or Map whose built-in iterator has not been allocated. The compiled
 * iterator register holds the source, which keeps it reachable.
 */
typedef struct MalDeferredValuesCursor {
    /**
     * The next element index, the next UTF-16 unit index of a String source, or the
     * storage-order index of a Set or Map source.
     */
    u64 index;
    /** Whether begin admitted the source; generated String scans read it. */
    bool active;
    bool done;
    bool string;
    /** A Set (values) or Map (entries) source. */
    bool collection;
    /**
     * Holds a pin on the collection's storage from the first yield until done or a
     * close releases it, with the contract of MalIteratorObject.collection_pinned. A
     * loop that can suspend while the cursor is active must not admit a collection,
     * since an abandoned suspension would never release the pin.
     */
    bool pinned;
} MalDeferredValuesCursor;

/**
 * Activates `cursor` when GetIterator(source) would produce an %ArrayIterator%
 * with the intrinsic next whose identity nothing can observe before a close.
 */
bool mal_vm_deferred_array_values_begin(
    MalVm *vm, MalValue source, MalDeferredValuesCursor *cursor);

/**
 * mal_vm_deferred_array_values_begin, extended to a primitive String that is not a
 * rope while the primitive-method protector holds: String.prototype[@@iterator] and
 * %StringIteratorPrototype%.next are then the intrinsics, and no inherited `return`
 * exists, so nothing can observe the %StringIterator% before a close.
 */
bool mal_vm_deferred_values_begin(
    MalVm *vm, MalValue source, MalDeferredValuesCursor *cursor);

/**
 * mal_vm_deferred_values_begin, extended to an exact Set or Map while the collection
 * iteration protector holds and the source has its prototype's default @@iterator:
 * the skipped %SetIterator% or %MapIterator% then has the intrinsic next and no
 * inherited `return`. Only a caller that closes the cursor on every exit that does
 * not reach done may admit a collection; mal_vm_deferred_values_close releases the
 * storage pin. Callers use the inline mal_vm_deferred_iterable_values_begin.
 */
bool mal_vm_deferred_iterable_values_begin_slow(
    MalVm *vm, MalValue source, MalDeferredValuesCursor *cursor);

/**
 * The Set or Map step of a deferred cursor, allocating the fresh `[key, value]` entry
 * a Map yields. Done drops the storage pin and lets the collection compact.
 */
bool mal_vm_deferred_collection_values_step(
    MalVm *vm, MalValue source, MalDeferredValuesCursor *cursor,
    MalValue *value_out, bool *done_out);

/**
 * The `[first, second]` destructuring of a deferred step whose element is a dense
 * Array pair, or whose Map entry the pattern takes apart without allocating it.
 * False leaves the cursor for the caller's ordinary deferred step.
 */
bool mal_vm_deferred_values_entry_pair_step(
    MalVm *vm,
    MalValue source,
    MalDeferredValuesCursor *cursor,
    MalValue *first_out,
    MalValue *second_out,
    bool *done_out);

/** The Get %ArrayIteratorPrototype%.next performs for an index without dense storage. */
bool mal_vm_deferred_array_values_get(
    MalVm *vm, MalValue array, u64 index, MalValue *value_out);

/** %StringIteratorPrototype%.next's step for any code point, including surrogate pairs. */
bool mal_vm_deferred_string_values_step(
    MalVm *vm, MalValue string, MalDeferredValuesCursor *cursor,
    MalValue *value_out, bool *done_out);

/**
 * IteratorClose for a deferred cursor, with the contract of
 * mal_vm_iterator_close_normal when `normal` and of mal_vm_iterator_close
 * otherwise. The iterator is materialized only when an inherited `return` could
 * observe it. A collection cursor's storage pin is released either way.
 */
bool mal_vm_deferred_values_close(
    MalVm *vm,
    MalValue source,
    MalDeferredValuesCursor *cursor,
    bool normal);

bool mal_vm_iterator_step_protocol_cursor(
    MalVm *vm,
    MalIteratorObject *cursor,
    const MalIteratorRecord *record,
    MalValue *value_out,
    bool *done_out);

/** Steps an exact Map/Set/Array entries cursor without materializing its pair. */
bool mal_vm_iterator_step_collection_entry_pair(
    MalVm *vm,
    const MalIteratorRecord *record,
    MalValue *first_out,
    MalValue *second_out,
    bool *done_out);

/** Advance an already-validated exact Map entries cursor. */
void mal_vm_iterator_step_map_entries_cursor(
    MalIteratorObject *cursor,
    MalValue *key_out,
    MalValue *value_out,
    bool *done_out);

/** Advance an already-validated exact Set values cursor. */
void mal_vm_iterator_step_set_values_cursor(
    MalIteratorObject *cursor,
    MalValue *value_out,
    bool *done_out);

/**
 * Install %IteratorPrototype% and the Map/Set/Array/String iterator
 * prototypes. Requires the well-known symbols.
 */
void mal_builtin_iterator_install(MalVm *vm);

/**
 * Build a spec CreateIterResultObject: { value, done } over Object.prototype.
 */
MalValue mal_vm_create_iter_result(MalVm *vm, MalValue value, bool done);

/**
 * Allocate a built-in iterator instance over target, backed by the iterator
 * prototype matching kind.
 */
MalValue mal_vm_new_builtin_iterator(MalVm *vm, MalIteratorKind kind, MalValue target);

/**
 * Spec GetIterator(value): look up @@iterator, call it, validate the result.
 * Returns false when something threw (TypeError for non-iterable values);
 * the throw completion is left on the vm.
 */
typedef void (*MalIteratorTypeError)(MalVm *vm, MalValue iterable, MalValue context);

/** Whether a fresh generator with this prototype uses the intrinsic iteration protocol. */
bool mal_vm_generator_prototype_iterates_itself(MalVm *vm, const MalObject *prototype);

/* Report an absent or non-callable iterator method at the source expression. */
bool mal_vm_get_iterator_with_error(
    MalVm *vm, MalValue value, MalIteratorRecord *record_out,
    MalIteratorTypeError report, MalValue context);
bool mal_vm_get_iterator(MalVm *vm, MalValue value, MalIteratorRecord *record_out);

/**
 * GetV(value, @@iterator). An inherited data method on watched builtin prototypes
 * comes from the lookup cache; anything else takes the ordinary Get, so getters run
 * and own overrides are read as usual. False when the Get threw.
 */
bool mal_vm_get_iterator_method(MalVm *vm, MalValue value, MalValue *method_out);

/**
 * Return a sound insertion-count hint for a fresh, exact built-in
 * Array/Map/Set iterator. Custom or already-advanced iterators return false.
 */
bool mal_vm_builtin_iterator_size_hint(
    const MalIteratorRecord *record, usize *size_out);

// A primitive String with the intrinsic protocol and one code unit per value.
MalArrayObject *mal_vm_array_from_latin1_string(MalVm *vm, MalValue source);
/** The caller roots the destination and primitive source across cache fills. */
bool mal_vm_append_latin1_string_values(MalVm *vm, MalArrayObject *array, MalValue source);

// With no mapper or custom output, no user code can observe the cursor between
// elements. Mark it exhausted before releasing the storage pin.
bool mal_vm_iterator_drain_collection_scalars(
    const MalIteratorRecord *record, MalArrayObject *array);

/**
 * Spec GetIteratorFromMethod(value, method): call an already-observed iterator
 * method and capture the returned iterator's next method. This is useful when a
 * preceding dispatch step (such as Web IDL union conversion) must observe
 * @@iterator exactly once.
 */
bool mal_vm_get_iterator_from_method(
    MalVm *vm, MalValue value, MalValue method, MalIteratorRecord *record_out);

/**
 * Spec IteratorStep + value read: calls next() and unpacks the result
 * object. Returns false when something threw. On success *done_out signals
 * exhaustion and *value_out carries the step value (undefined when done).
 */
bool mal_vm_iterator_step(MalVm *vm, const MalIteratorRecord *record, MalValue *value_out, bool *done_out);

/**
 * IteratorStep: advances the iterator and reads whether it is done, but never the
 * result's `value`, whose getter would be observable. False leaves a pending throw.
 */
bool mal_vm_iterator_skip(MalVm *vm, const MalIteratorRecord *record, bool *done_out);

/**
 * Spec IteratorClose for abrupt completions: invoke return() if present,
 * swallowing any secondary error so the original completion survives.
 */
void mal_vm_iterator_close(MalVm *vm, const MalIteratorRecord *record);

/**
 * Spec IteratorClose for a NORMAL completion: read return(), call it, and let
 * any error (from the getter, the call, or a non-object result) propagate as a
 * throw completion. Returns false (with the throw left on the vm) when the
 * close was abrupt; true otherwise. Used where the spec sequences a close ahead
 * of a normal result (e.g. take exhaustion and %IteratorHelper%.return).
 */
bool mal_vm_iterator_close_normal(MalVm *vm, const MalIteratorRecord *record);

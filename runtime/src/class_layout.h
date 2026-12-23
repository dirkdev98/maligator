#pragma once

#include "./defaults.h"
#include "object.h"
#include "vm.h"
#include "vm_ops.h"

/**
 * Compiled class-member sites guard on a shared per-class cell instead of a
 * per-site inline cache. A cell admits one receiver shape whose leading slots
 * hold the layout's keys as writable data, and one prototype through which every
 * layout method resolves to its expected function. A field site then needs only
 * the shape compare; a method site also compares the prototype. Any change to
 * an object on that prototype chain zeroes `ic`, which closes both guards.
 *
 * Cells admit only `MAL_HEAP_OBJECT` receivers, but shapes are shared by every
 * object family: a String wrapper, arguments object or Map reaches the same
 * shapes, the empty root included, and may own virtual properties (`length`,
 * indices) outside them. So a guard must establish the heap type, not just the
 * shape and prototype. It does so without loading the type for compact receivers:
 * only ordinary-object allocators create compact storage under the object value
 * tag (Arrays and functions carry their own tags), exotic cells start embedded or
 * deferred, and storage only ever moves to external. An object-tagged compact
 * cell is therefore a `MAL_HEAP_OBJECT`, and other storage kinds read the type.
 */
typedef struct MalClassLayoutCell {
    /** `shape` and `obj` (the prototype) of the admitted receiver; zeroed by invalidation. */
    MalInlineCache ic;
    const MalClassLayoutDesc *desc;
    /** The resolved method values, parallel to `desc->methods`. */
    MalValue *methods;
    /** Bound the work of inspecting misses, failed validations and replacing admitted rows. */
    u32 probes;
    u32 attempts;
} MalClassLayoutCell;

/** A cell stops learning after this many rejections or replacements. */
#define MAL_CLASS_CELL_ATTEMPTS 64u
/** Maximum misses a cell inspects, including receivers whose fields are still initializing. */
#define MAL_CLASS_CELL_PROBES 65536u

/** The receiver of a class-member site, or null unless it carries the object value tag. */
static inline __attribute__((always_inline)) MalObject *mal_class_receiver(MalValue value) {
    if ((value & MAL_VALUE_CLASS_MASK) != MAL_VALUE_OBJECT) return nullptr;
    MalObject *object = (MalObject *) mal_value_to_heap(value);
    // Lets a guard's null test fold into the tag compare.
    __builtin_assume(object != nullptr);
    return object;
}

/** Whether an object-tagged receiver is a `MAL_HEAP_OBJECT`; compact storage proves it. */
static inline __attribute__((always_inline)) bool mal_class_receiver_is_ordinary(
    const MalObject *object
) {
    return __builtin_expect(object->storage_kind == MAL_OBJECT_COMPACT, 1) ||
        object->header.type == MAL_HEAP_OBJECT;
}

/**
 * `this` as the receiver of a function's class-member sites: the object when it is a
 * `MAL_HEAP_OBJECT`, otherwise null. A heap type never changes, so a function tests it
 * once and its `this` sites compare only the shape (and, for methods, the prototype).
 */
static inline __attribute__((always_inline)) MalObject *mal_class_ordinary_receiver(MalValue value) {
    MalObject *object = mal_class_receiver(value);
    return object != nullptr && mal_class_receiver_is_ordinary(object) ? object : nullptr;
}

static inline __attribute__((always_inline)) bool mal_class_cell_matches_shape(
    const MalClassLayoutCell *cell, const MalObject *object
) {
    return object->shape == cell->ic.shape && mal_class_receiver_is_ordinary(object);
}

/** A method site also needs the prototype and no own name outside the shape. */
static inline __attribute__((always_inline)) bool mal_class_cell_matches(
    const MalClassLayoutCell *cell, const MalObject *object
) {
    return mal_class_cell_matches_shape(cell, object) &&
        !mal_object_has_public_overflow(object) &&
        mal_object_prototype(object) == cell->ic.obj;
}

static inline __attribute__((always_inline)) bool mal_class_cell_learnable(
    const MalClassLayoutCell *cell, const MalObject *object
) {
    return cell->attempts < MAL_CLASS_CELL_ATTEMPTS && cell->probes < MAL_CLASS_CELL_PROBES &&
        (cell->ic.shape == nullptr ||
         (cell->desc->method_count != 0 && mal_object_prototype(object) != cell->ic.obj));
}

// Generated class-member sites; `vm` is the enclosing compiled function's VM and
// `o` is the site's `mal_class_receiver`.
#if MAL_PERF_STATS
#define MAL_CLASS_COUNT(field) (mal_perf_stats_enabled ? (void) mal_perf_stats.field++ : (void) 0)
#else
#define MAL_CLASS_COUNT(field) ((void) 0)
#endif
#define MAL_CLASS_SLOT(o, l) \
    ((o) != nullptr && mal_class_cell_matches_shape(&vm->class_cells[l], (o)) && \
     (MAL_CLASS_COUNT(class_layout_slot_hits), true))
#define MAL_CLASS_METHOD(o, l) \
    ((o) != nullptr && mal_class_cell_matches(&vm->class_cells[l], (o)) && \
     (MAL_CLASS_COUNT(class_layout_method_hits), true))
// Sites whose receiver came from `mal_class_ordinary_receiver`.
#define MAL_CLASS_ORDINARY_SLOT(o, l) \
    ((o) != nullptr && (o)->shape == vm->class_cells[l].ic.shape && \
     (MAL_CLASS_COUNT(class_layout_slot_hits), true))
#define MAL_CLASS_ORDINARY_METHOD(o, l) \
    ((o) != nullptr && (o)->shape == vm->class_cells[l].ic.shape && \
     !mal_object_has_public_overflow(o) && mal_object_prototype(o) == vm->class_cells[l].ic.obj && \
     (MAL_CLASS_COUNT(class_layout_method_hits), true))
// Only ordinary objects can be admitted, so other receivers must not spend probes.
#define MAL_CLASS_LEARN(o, v, l) \
    ((o) != nullptr && (o)->header.type == MAL_HEAP_OBJECT && \
     __builtin_expect(mal_class_cell_learnable(&vm->class_cells[l], (o)), 0) \
         ? (void) mal_vm_class_cell_learn(vm, &vm->class_cells[l], (v)) : (void) 0)
#define MAL_CLASS_MISS(o, v, l) (MAL_CLASS_COUNT(class_layout_misses), MAL_CLASS_LEARN(o, v, l))

/*
 * Class accessor reads. A call whose callee is a class method with a layout accessor
 * runs the method's guarded read path in place of the call once the callee is the
 * method the cell resolved and the receiver has the cell's shape, so the receiver's
 * layout slots hold the method's private fields. Generated code emits each path once
 * per layout method, as a function built from the helpers below. The path writes
 * nothing, allocates nothing and runs no user code, so any helper below that returns
 * false hands the site to its unchanged call, which then sees exactly the state the
 * path read.
 */

bool mal_class_accessor_named_miss(
    MalVm *vm, MalValue object, i32 string_index, MalInlineCache *ic, MalValue *out
);

typedef enum MalClassAccessorComparison {
    MAL_CLASS_ACCESSOR_LT,
    MAL_CLASS_ACCESSOR_LE,
    MAL_CLASS_ACCESSOR_GT,
    MAL_CLASS_ACCESSOR_GE,
    MAL_CLASS_ACCESSOR_EQ,
    MAL_CLASS_ACCESSOR_NE,
} MalClassAccessorComparison;

/**
 * What a class accessor function returns when its read path cannot complete, so the
 * site makes its call. A method never returns the TDZ sentinel, and a field holding it
 * only sends the site to that call.
 */
#define MAL_CLASS_ACCESSOR_MISS MAL_VALUE_EMPTY

/*
 * Out-of-line accessor functions preserve the caller's scratch registers, so a site's
 * hit path keeps its live values in registers across the call; the leaf functions
 * barely use any.
 */
#if (defined(__aarch64__) || defined(__x86_64__)) && !defined(_WIN32) && \
    __has_attribute(preserve_most)
#define MAL_CLASS_ACCESSOR_CC __attribute__((preserve_most))
#else
#define MAL_CLASS_ACCESSOR_CC
#endif

/** Admit `receiver`'s layout into the cell when it matches; never runs user code. */
bool mal_vm_class_cell_learn(MalVm *vm, MalClassLayoutCell *cell, MalValue receiver);

void mal_vm_class_cells_init(MalVm *vm, const MalRuntimeImage *image);
void mal_vm_class_cells_free(MalVm *vm);

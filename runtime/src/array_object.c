#include "array_object.h"

#include <assert.h>

#include <stdlib.h>
#include <string.h>

#include "gc.h"
#include "heap_string.h"
#include "object_ops.h"
#include "perf_stats.h"
#include "profile.h"

// A store beyond the dense gap limit can still fill a bounded preallocated length.
#define MAL_ARRAY_DENSE_PREALLOCATED_MAX_BYTES (512u * 1024u)

#if MAL_PERF_STATS
static void mal_array_object_perf_observe_value(
    MalArrayObject *array, MalValue value
) {
    if (!mal_value_is_array_hole(value)) {
        mal_perf_array_element_write(array, value);
    }
}
#else
#define mal_array_object_perf_observe_value(array, value) ((void) 0)
#endif

void mal_array_object_init(MalHeap *heap, MalArrayObject *array, MalObject *prototype) {
    mal_heap_header_retype(&array->object.header, MAL_HEAP_ARRAY_OBJECT);
    mal_object_init_deferred(heap, &array->object, prototype);
    array->length = 0;
    array->length_writable = true;
    array->length_shown_writable = false;
    array->elements = nullptr;
    array->capacity = 0;
    array->dense_count = 0;
    array->dense_has_head = false;
    array->minor_scan_start = 0;
    array->inline_capacity = 0;
    array->dense_deopted = false;
    array->dense_maybe_holey = false;
    array->dense_elements_writable = true;
    array->dense_elements_configurable = true;
    array->dense_pointer_free = true;
    mal_perf_collection_new(array, MAL_PERF_COLLECTION_ARRAY);
}

bool mal_array_object_dense_pair(
    const MalArrayObject *array, MalValue *first_out, MalValue *second_out
) {
    return mal_array_object_dense_get(array, 0, first_out) &&
        mal_array_object_dense_get(array, 1, second_out);
}

static bool mal_array_object_layout_begin(MalArrayObject *array) {
    return mal_heap_concurrent_objects_possible() &&
        mal_heap_layout_begin(mal_gc_current_heap(), &array->object.header);
}

/* Helpers that trace arrays concurrently may read a slot past dense_count before the
 * mutator publishes the element it stores there, so such slots hold no stale bytes. */
static void mal_array_object_clear_spare(MalValue *elements, u32 from, u32 to) {
    if (!mal_heap_concurrent_objects_possible() || !mal_gc_current_heap()->concurrent_objects) return;
    // The C compiler calls the library for a loop of plain stores, which costs more than a few of them.
    for (; from < to && to - from <= 16; from++)
        __atomic_store_n(&elements[from], mal_value_new_array_hole(), __ATOMIC_RELAXED);
    for (u32 i = from; i < to; i++) elements[i] = mal_value_new_array_hole();
}

static void mal_array_object_dense_compact(MalArrayObject *array, u32 head) {
    bool layout = mal_array_object_layout_begin(array);
    MalValue *base = array->elements - head;
    if (array->dense_count != 0) {
        memmove(base, array->elements, sizeof(MalValue) * (usize) array->dense_count);
    }
    array->elements = base;
    array->capacity += head;
    array->dense_has_head = false;
    // The move leaves stale copies of the last `head` elements past the dense region.
    mal_array_object_clear_spare(base, array->dense_count, array->dense_count + head);
    mal_heap_layout_end(&array->object.header, layout);
}

static bool mal_array_object_dense_grow(MalArrayObject *array, u32 needed, u32 head) {
    if (array->elements == nullptr && needed <= array->inline_capacity) {
        array->elements = mal_array_object_inline_elements(array);
        array->capacity = array->inline_capacity;
        return true;
    }
    if (needed > MAL_ARRAY_DENSE_MAX) {
        return false;
    }
    // Route the dense vector through the RAW space so its bytes count toward the
    // GC trigger (element-heavy workloads used to under-trigger) and so an empty
    // RAW block returns to the OS. Growth may move the buffer; no safepoint runs
    // inside the allocator, so the detached old buffer is never observed by the
    // collector.
    bool was_inline = mal_array_object_elements_inline(array);
    // A moving reallocation frees the old vector, which a helper may be reading.
    bool layout = mal_array_object_layout_begin(array);
    MalValue *grown = mal_heap_grow_storage_raw(
        mal_gc_current_heap(), &array->object.header,
        was_inline ? nullptr : mal_array_object_elements_base(array),
        was_inline ? 0 : sizeof(MalValue) * ((usize) head + array->dense_count),
        sizeof(MalValue) * (usize) needed, MAL_PROFILE_ALLOCATION_FAMILY_ARRAY);
    if (grown == nullptr) {
        mal_heap_layout_end(&array->object.header, layout);
        return false;
    }
    usize live_bytes = sizeof(MalValue) * (usize) array->dense_count;
    if (was_inline) {
        memcpy(grown, array->elements, live_bytes);
    } else if (head != 0) {
        memmove(grown, grown + head, live_bytes);
    }
    // Growth leaves the rest zero for concurrent helpers, apart from the stale copies of
    // the last `head` elements the move leaves behind.
    mal_array_object_clear_spare(grown, array->dense_count, array->dense_count + head);
    array->elements = grown;
    array->dense_has_head = false;
    mal_heap_cell_needs_finalizer(&array->object.header);
    array->capacity = needed;
    MAL_PERF_COUNT(array_dense_raw_growths);
    mal_heap_layout_end(&array->object.header, layout);
    return true;
}

bool mal_array_object_dense_reserve_exact(MalArrayObject *array, u32 needed) {
    if (needed <= array->capacity) {
        return true;
    }
    u32 head = mal_array_object_dense_head(array);
    if (needed <= array->capacity + head) {
        mal_array_object_dense_compact(array, head);
        return true;
    }
    return mal_array_object_dense_grow(array, needed, head);
}

/** Ensure `elements` has room for at least `needed` slots (geometric growth). */
bool mal_array_object_dense_reserve(MalArrayObject *array, u32 needed) {
    if (needed <= array->capacity) {
        return true;
    }
    const u32 max_capacity = MAL_ARRAY_DENSE_MAX;
    if (needed > max_capacity) {
        return false;
    }
    u32 head = mal_array_object_dense_head(array);
    u32 capacity = array->capacity + head;
    // A steady queue pays for compaction only after consuming at least half the
    // buffer. Below that threshold, grow to leave room for subsequent appends.
    if (needed <= capacity && (head >= array->capacity || capacity == max_capacity)) {
        mal_array_object_dense_compact(array, head);
        return true;
    }
    do {
        capacity = capacity == 0 ? 4 :
            (capacity > max_capacity / 2 ? max_capacity : capacity * 2);
    } while (capacity < needed);
    // An array outgrowing its cell's inline slots has shown that it grows, and every
    // RAW reallocation costs an allocation, a copy and a free. Its first RAW vector
    // starts past the smallest size classes so short-lived growing arrays reallocate once.
    if (needed > array->inline_capacity && capacity < MAL_ARRAY_FIRST_RAW_CAPACITY &&
        (array->elements == nullptr || mal_array_object_elements_inline(array))) {
        capacity = MAL_ARRAY_FIRST_RAW_CAPACITY;
    }
    return mal_array_object_dense_grow(array, capacity, head);
}

bool mal_array_object_fresh_dense_reserve_exact(MalArrayObject *array, u32 needed) {
    if (array->dense_deopted || !array->object.extensible || !array->length_writable ||
        array->length != 0 || array->dense_count != 0 || array->capacity != 0 ||
        array->elements != nullptr) {
        return false;
    }
    if (needed == 0) {
        return true;
    }
    if (!mal_array_object_dense_reserve_exact(array, needed)) {
        return false;
    }

    return true;
}

bool mal_array_object_try_fresh_dense_reserve_exact(
    MalArrayObject *array, u32 needed
) {
    if (array->dense_deopted || !array->object.extensible || !array->length_writable ||
        array->length != 0 || array->dense_count != 0 || array->capacity != 0 ||
        array->elements != nullptr) {
        return false;
    }
    if (needed == 0) {
        return true;
    }
    if (needed > MAL_ARRAY_DENSE_MAX) {
        return false;
    }
    if (needed <= array->inline_capacity) {
        array->elements = mal_array_object_inline_elements(array);
        array->capacity = array->inline_capacity;
    } else {
        MalValue *elements = mal_heap_try_alloc_raw_profiled(
            mal_gc_current_heap(), sizeof(MalValue) * (usize) needed,
            MAL_PROFILE_ALLOCATION_FAMILY_ARRAY);
        if (elements == nullptr) {
            return false;
        }
        mal_array_object_clear_spare(elements, 0, needed);
        bool layout = mal_array_object_layout_begin(array);
        array->elements = elements;
        mal_heap_cell_needs_finalizer(&array->object.header);
        array->capacity = needed;
        mal_heap_layout_end(&array->object.header, layout);
    }

    return true;
}

// Apart, as it keeps registers over calls that an append into spare room doesn't make.
static __attribute__((noinline)) bool mal_array_object_fresh_dense_append_growing(
    MalArrayObject *array, MalValue value
) {
    return mal_array_object_dense_reserve(array, array->dense_count + 1) &&
        mal_array_object_fresh_dense_append(array, value);
}

bool mal_array_object_fresh_dense_append(MalArrayObject *array, MalValue value) {
    u32 index = array->dense_count;
    if (array->dense_deopted || !array->object.extensible || !array->length_writable ||
        array->length != index) {
        return false;
    }

    if (index >= array->capacity) return mal_array_object_fresh_dense_append_growing(array, value);

    // This slot was outside the traced [0, dense_count) region, so no SATB deletion
    // barrier is needed. Publish the value before extending that traced region.
    array->elements[index] = value;
    mal_array_object_perf_observe_value(array, value);
    array->dense_count = index + 1;
    array->length = index + 1;
    mal_array_object_card(array, index, value);
    mal_perf_collection_mutation(array);
    return true;
}

bool mal_array_object_dense_append_many(
    MalArrayObject *array, const MalValue *values, u32 count
) {
    u32 start = array->length;
    if (array->dense_deopted || !array->object.extensible || !array->length_writable ||
        array->dense_count != start || (start != 0 && array->elements == nullptr) ||
        count > UINT32_MAX - start) {
        return false;
    }
    if (count == 0) {
        return true;
    }
    u32 end = start + count;
    if (!mal_array_object_dense_reserve(array, end)) {
        return false;
    }

    for (u32 i = 0; i < count; i++) {
        MalValue value = values[i];
        array->elements[start + i] = value;
        mal_array_object_perf_observe_value(array, value);
        mal_array_object_card(array, start + i, value);
    }
    array->dense_count = end;
    array->length = end;
    mal_perf_collection_mutation(array);
    return true;
}

/*
 * The first vector of an Array that fills the slots in its cell. Most Arrays that grow do so
 * once, and then there is no old vector to read, to free or to keep for a collection.
 */
static inline __attribute__((always_inline)) bool mal_array_object_first_vector(
    MalHeap *heap, MalArrayObject *array
) {
    static_assert(MAL_ARRAY_FIRST_RAW_CAPACITY > MAL_ARRAY_INLINE_CAPACITY_MAX);
    MalValue *grown = mal_heap_try_alloc_raw_profiled(
        heap, sizeof(MalValue) * MAL_ARRAY_FIRST_RAW_CAPACITY, MAL_PROFILE_ALLOCATION_FAMILY_ARRAY);
    if (grown == nullptr) return false;
    // Helpers that trace arrays concurrently may read past the elements.
    memset(grown, 0, sizeof(MalValue) * MAL_ARRAY_FIRST_RAW_CAPACITY);
    for (u32 index = 0; index < array->dense_count; index++) grown[index] = array->elements[index];
    bool layout = mal_heap_layout_begin(heap, &array->object.header);
    array->elements = grown;
    array->capacity = MAL_ARRAY_FIRST_RAW_CAPACITY;
    mal_heap_cell_needs_finalizer(&array->object.header);
    MAL_PERF_COUNT(array_dense_raw_growths);
    mal_heap_layout_end(&array->object.header, layout);
    return true;
}

bool mal_array_object_dense_push(MalHeap *heap, MalArrayObject *array, MalValue value) {
    u32 length = array->length;
    if (array->dense_deopted || !array->object.extensible || !array->length_writable ||
        array->dense_count != length || length == UINT32_MAX) return false;
    if (length >= array->capacity) {
        bool in_cell = array->capacity == array->inline_capacity && !array->dense_has_head &&
            (array->elements == nullptr || array->elements == mal_array_object_inline_elements(array));
        // A larger cell doubles to more than the first vector has.
        if (!(in_cell && array->capacity <= MAL_ARRAY_FIRST_RAW_CAPACITY / 2
                ? mal_array_object_first_vector(heap, array)
                : mal_array_object_dense_reserve(array, length + 1))) return false;
    }
    array->elements[length] = value;
    mal_array_object_perf_observe_value(array, value);
    mal_array_object_card(array, length, value);
    array->dense_count = length + 1;
    array->length = length + 1;
    mal_perf_collection_mutation(array);
    return true;
}

bool mal_array_object_contained_dense_push(
    MalArrayObject *array, const MalValue *values, u32 count
) {
    assert(!array->dense_deopted);
    assert(array->object.extensible);
    assert(array->length_writable);
    assert(array->dense_count == array->length);
    assert(array->length == 0 || array->elements != nullptr);

    u32 start = array->length;
    if (count > UINT32_MAX - start) {
        return false;
    }
    if (count == 0) {
        return true;
    }
    u32 end = start + count;
    if (!mal_array_object_dense_reserve(array, end)) {
        abort();
    }
    for (u32 i = 0; i < count; i++) {
        MalValue value = values[i];
        array->elements[start + i] = value;
        mal_array_object_perf_observe_value(array, value);
        mal_array_object_card(array, start + i, value);
    }
    array->dense_count = end;
    array->length = end;
    mal_perf_collection_mutation(array);
    return true;
}

bool mal_array_object_contained_dense_pop(MalArrayObject *array, MalValue *value_out) {
    assert(!array->dense_deopted);
    assert(array->object.extensible);
    assert(array->length_writable);
    assert(array->dense_count == array->length);
    assert(array->length == 0 || array->elements != nullptr);

    if (array->length == 0) return false;
    u32 index = array->length - 1;
    *value_out = array->elements[index];
    mal_array_object_remove_dense_tail(array, index, *value_out);
    return true;
}

static bool mal_array_object_dense_build_prepare(
    MalArrayObject *array, u32 start, u32 count
) {
    if (array->dense_deopted || !array->object.extensible ||
        array->dense_count != start ||
        count > UINT32_MAX - start) {
        return false;
    }
    u32 end = start + count;
    if (end > array->length && !array->length_writable) {
        return false;
    }
    if (array->length != start && array->length < end) {
        return false;
    }
    return mal_array_object_dense_reserve(array, end);
}

static void mal_array_object_dense_build_values_reserved(
    MalArrayObject *array, u32 start, const MalValue *values, u32 count
) {
    for (u32 index = 0; index < count; index++) {
        MalValue value = values[index];
        array->elements[start + index] = value;
        mal_array_object_perf_observe_value(array, value);
        mal_array_object_note_element(array, value);
        mal_gc_card(&array->object.header, value);
    }
    array->dense_count = start + count;
    if (array->length < array->dense_count) {
        array->length = array->dense_count;
    }
    mal_perf_collection_mutation(array);
}

bool mal_array_object_dense_build_values(
    MalArrayObject *array, u32 start, const MalValue *values, u32 count
) {
    if (!mal_array_object_dense_build_prepare(array, start, count)) {
        return false;
    }
    mal_array_object_dense_build_values_reserved(array, start, values, count);
    return true;
}

bool mal_array_object_dense_build_fill(
    MalArrayObject *array, u32 start, u32 count, MalValue value
) {
    if (!mal_array_object_dense_build_prepare(array, start, count)) {
        return false;
    }
    for (u32 index = 0; index < count; index++) {
        array->elements[start + index] = value;
        mal_array_object_perf_observe_value(array, value);
    }
    if (count > 0) {
        mal_array_object_note_element(array, value);
        mal_gc_card(&array->object.header, value);
    }
    array->dense_count = start + count;
    if (array->length < array->dense_count) {
        array->length = array->dense_count;
    }
    mal_perf_collection_mutation(array);
    return true;
}

static void mal_array_object_dense_barrier_range(
    MalArrayObject *array, u32 start, u32 end
) {
    // Marking starts and ends at safepoints, and this reaches none.
    if (!mal_gc_marking_active) return;
    for (u32 index = start; index < end; index++) {
        mal_gc_write_barrier(array->elements[index]);
    }
}

/* Cards and notes the elements a raw copy published in [start, end). */
static void mal_array_object_dense_card_range(
    MalArrayObject *array, u32 start, u32 end
) {
    // A young array needs no card, and one that may hold heap values no note.
    if (!array->dense_pointer_free &&
        !mal_heap_mark_is_old(mal_heap_mark_load(&array->object.header))) {
        return;
    }
    for (u32 index = start; index < end; index++) {
        MalValue value = array->elements[index];
        if (!mal_value_is_heap(value)) continue;
        array->dense_pointer_free = false;
        mal_gc_card(&array->object.header, value);
        if (array->object.header.dirty == MAL_REMEMBERED_FULL) return;
    }
}

static void mal_array_object_dense_copy_sparse_reserved(
    MalArrayObject *array, u32 start,
    const MalArrayObject *source, u32 source_start, u32 count,
    bool reverse, bool holes_as_undefined
) {
    u32 stored = source_start < source->dense_count ? source->dense_count - source_start : 0;
    if (stored > count) stored = count;
    u32 missing = count - stored;
    u32 copied_start = start + (reverse ? missing : 0);
    bool convert = holes_as_undefined && source->dense_maybe_holey;
    if (stored != 0) {
        const MalValue *from = source->elements + source_start;
        MalValue *to = array->elements + copied_start;
        if (reverse) {
            for (u32 index = 0; index < stored; index++) {
                MalValue value = from[stored - index - 1];
                to[index] = convert && mal_value_is_array_hole(value) ? MAL_VALUE_UNDEFINED : value;
            }
        } else if (convert) {
            for (u32 index = 0; index < stored; index++) {
                MalValue value = from[index];
                to[index] = mal_value_is_array_hole(value) ? MAL_VALUE_UNDEFINED : value;
            }
        } else {
            memcpy(to, from, sizeof(MalValue) * (usize) stored);
        }
        if (!source->dense_pointer_free) {
            array->dense_pointer_free = false;
            mal_array_object_dense_card_range(array, copied_start, copied_start + stored);
        }
        // A hole outside the copied range need not make a packed result holey.
        if (!holes_as_undefined && !array->dense_maybe_holey && missing == 0 && source->dense_maybe_holey) {
            for (u32 index = 0; index < stored; index++) {
                if (!mal_value_is_array_hole(to[index])) continue;
                array->dense_maybe_holey = true;
                break;
            }
        }
    }
    if (missing != 0) {
        MalValue *to = array->elements + start + (reverse ? 0 : stored);
        MalValue value = holes_as_undefined ? MAL_VALUE_UNDEFINED : MAL_VALUE_ARRAY_HOLE;
        for (u32 index = 0; index < missing; index++) to[index] = value;
        if (!holes_as_undefined) array->dense_maybe_holey = true;
    }
}

bool mal_array_object_dense_build_range(
    MalArrayObject *array, u32 start,
    const MalArrayObject *source, u32 source_start, u32 count,
    bool reverse, bool holes_as_undefined
) {
    if (array == source || source_start > source->length ||
        count > source->length - source_start ||
        !mal_array_object_dense_build_prepare(array, start, count)) {
        return false;
    }

    if (!reverse && !source->dense_maybe_holey && source_start + count <= source->dense_count) {
        if (count != 0) {
            memcpy(array->elements + start, source->elements + source_start, sizeof(MalValue) * (usize) count);
        }
        if (!source->dense_pointer_free) {
            array->dense_pointer_free = false;
            mal_array_object_dense_card_range(array, start, start + count);
        }
    } else {
        mal_array_object_dense_copy_sparse_reserved(
            array, start, source, source_start, count, reverse, holes_as_undefined);
    }
    for (u32 index = start; index < start + count; index++) {
        mal_array_object_perf_observe_value(array, array->elements[index]);
    }
    // The unpublished tail cannot have an old edge. Publish it only after the
    // slots are initialized and any old-to-young edges are recorded.
    array->dense_count = start + count;
    if (array->length < array->dense_count) array->length = array->dense_count;
    mal_perf_collection_mutation(array);
    return true;
}

void mal_array_object_dense_shift(MalArrayObject *array) {
    u32 count = array->dense_count;
    if (count > 0) {
        bool layout = mal_array_object_layout_begin(array);
        u32 head = mal_array_object_dense_head(array);
        mal_gc_write_barrier(array->elements[0]);
        array->dense_count = count - 1;
        if (count > 1) {
            array->elements[0] = head + 1;
            array->elements++;
            array->capacity--;
            array->dense_has_head = true;
            // The remembered prefix loses its first slot along with the vector.
            if (array->minor_scan_start != 0) array->minor_scan_start--;
        } else {
            if (head != 0) mal_array_object_dense_compact(array, head);
            array->minor_scan_start = 0;
        }
        mal_heap_layout_end(&array->object.header, layout);
    }
    array->length--;
    mal_perf_collection_mutation(array);
}

bool mal_array_object_dense_unshift_many(
    MalArrayObject *array, const MalValue *values, u32 count
) {
    if (count == 0) {
        return true;
    }
    if (count > UINT32_MAX - array->length ||
        count > UINT32_MAX - array->dense_count) {
        return false;
    }
    u32 old_count = array->dense_count;
    u32 new_count = old_count + count;
    u32 head = mal_array_object_dense_head(array);
    bool layout = mal_array_object_layout_begin(array);
    if (count <= head) {
        head -= count;
        array->elements -= count;
        array->capacity += count;
        array->dense_has_head = head != 0;
        if (head != 0) array->elements[-1] = head;
    } else {
        if (!mal_array_object_dense_reserve(array, new_count)) {
            mal_heap_layout_end(&array->object.header, layout);
            return false;
        }

        if (old_count > 0) {
            memmove(array->elements + count, array->elements,
                sizeof(MalValue) * (usize) old_count);
        }
    }
    // Every old edge stays in the same owner. Shift the known old prefix as
    // well, then card only the new values, which may shorten that prefix.
    if (array->minor_scan_start != 0) {
        u64 frontier = (u64) array->minor_scan_start + count;
        array->minor_scan_start = frontier <= MAL_ARRAY_MINOR_SCAN_MAX
            ? (u32) frontier : MAL_ARRAY_MINOR_SCAN_MAX;
    }
    memcpy(array->elements, values, sizeof(MalValue) * (usize) count);
    for (u32 index = 0; index < count; index++) {
        MalValue value = values[index];
        mal_array_object_perf_observe_value(array, value);
        mal_array_object_card(array, index, value);
    }
    array->dense_count = new_count;
    array->length += count;
    mal_heap_layout_end(&array->object.header, layout);
    mal_perf_collection_mutation(array);
    return true;
}

void mal_array_object_dense_reverse(MalArrayObject *array) {
    u32 count = array->dense_count;
    // No safepoint interrupts this permutation, so whole-array tracing sees the same
    // edges; a concurrent helper reading mid-swap revalidates instead.
    bool layout = mal_array_object_layout_begin(array);
    for (u32 left = 0; left < count / 2; left++) {
        u32 right = count - 1 - left;
        MalValue swap = array->elements[left];
        array->elements[left] = array->elements[right];
        array->elements[right] = swap;
    }
    mal_heap_layout_end(&array->object.header, layout);
    // A range card holds young elements only from the scan frontier up; reversing moves
    // them below it, so the next minor scans the whole array.
    if (array->object.header.dirty == MAL_REMEMBERED_ARRAY_RANGE) array->minor_scan_start = 0;
    mal_perf_collection_mutation(array);
}

bool mal_array_object_dense_fill(
    MalArrayObject *array, u32 start, u32 end, MalValue value
) {
    u32 count = array->dense_count;
    if (end > count) {
        if (start > count || end > MAL_ARRAY_DENSE_PREALLOCATED_MAX_BYTES / sizeof(MalValue) ||
            !mal_array_object_dense_reserve_exact(array, end)) {
            return false;
        }
        mal_array_object_dense_barrier_range(array, start, count);
    } else {
        mal_array_object_dense_barrier_range(array, start, end);
    }
    for (u32 index = start; index < end; index++) {
        array->elements[index] = value;
        mal_array_object_perf_observe_value(array, value);
    }
    if (end > count) array->dense_count = end;
    if (start < end) {
        mal_array_object_note_element(array, value);
        mal_gc_card(&array->object.header, value);
    }
    mal_perf_collection_mutation(array);
    return true;
}

void mal_array_object_dense_copy_within(
    MalArrayObject *array, u32 target, u32 start, u32 count
) {
    if (count == 0 || target == start) {
        return;
    }
    mal_array_object_dense_barrier_range(array, target, target + count);
    bool layout = mal_array_object_layout_begin(array);
    memmove(array->elements + target, array->elements + start,
        sizeof(MalValue) * (usize) count);
    mal_heap_layout_end(&array->object.header, layout);
    mal_array_object_dense_card_range(array, target, target + count);
    mal_perf_collection_mutation(array);
}

bool mal_array_object_dense_splice(
    MalArrayObject *array, u32 start, u32 delete_count,
    const MalValue *values, u32 insert_count
) {
    u32 old_length = array->length;
    if (delete_count > old_length - start ||
        insert_count > UINT32_MAX - (old_length - delete_count)) {
        return false;
    }
    u32 new_length = old_length - delete_count + insert_count;
    if (!mal_array_object_dense_reserve(array, new_length)) {
        return false;
    }

    // A concurrent tracer validates the layout after reading it. The move
    // keeps every tail edge reachable, so only the deleted interval needs SATB.
    u32 tail_start = start + delete_count;
    u32 tail_target = start + insert_count;
    u32 tail_count = old_length - tail_start;
    mal_array_object_dense_barrier_range(array, start, tail_start);
    bool layout = mal_array_object_layout_begin(array);
    if (tail_count > 0 && tail_target != tail_start) {
        memmove(array->elements + tail_target, array->elements + tail_start,
            sizeof(MalValue) * (usize) tail_count);
    }
    // A left move can put an existing young edge below the remembered frontier.
    u32 frontier = array->minor_scan_start;
    if (tail_target < tail_start && frontier > tail_target) {
        array->minor_scan_start = frontier > tail_start
            ? frontier - (tail_start - tail_target) : tail_target;
    }
    if (insert_count > 0) {
        memcpy(array->elements + start, values,
            sizeof(MalValue) * (usize) insert_count);
        for (u32 index = 0; index < insert_count; index++) {
            MalValue value = values[index];
            mal_array_object_perf_observe_value(array, value);
            mal_array_object_card(array, start + index, value);
        }
    }
    array->dense_count = new_length;
    array->length = new_length;
    if (new_length < old_length) mal_array_object_clear_spare(array->elements, new_length, old_length);
    if (new_length == 0 && array->dense_has_head) {
        mal_array_object_dense_compact(array, mal_array_object_dense_head(array));
        array->minor_scan_start = 0;
    }
    mal_heap_layout_end(&array->object.header, layout);
    mal_perf_collection_mutation(array);
    return true;
}

MalArrayDenseStore mal_array_object_dense_store_general(MalArrayObject *array, u32 index, MalValue value) {
    if (array->elements != nullptr && index < array->dense_count) {
        MalValue old = array->elements[index];
        if (mal_value_is_heap(old)) mal_gc_write_barrier(old);
        array->elements[index] = value;
        mal_array_object_perf_observe_value(array, value);
        mal_array_object_card(array, index, value);
        mal_perf_collection_mutation(array);
        return MAL_ARRAY_DENSE_APPLIED;
    }

    // A declared length can span a larger gap during an out-of-order fill.
    // Reserve exactly through the new index to bound the cost of a lone write.
    u32 start = array->dense_count;
    u32 gap = index - start;
    if (gap >= MAL_ARRAY_DENSE_MAX_GAP) {
        if (index >= array->length ||
            index >= MAL_ARRAY_DENSE_PREALLOCATED_MAX_BYTES / sizeof(MalValue) ||
            !mal_array_object_dense_reserve_exact(array, index + 1)) {
            return MAL_ARRAY_DENSE_NEEDS_TABLE;
        }
        // The hole sentinel spans a word. A fixed block lets the compiler
        // issue wide stores even when it leaves the gap loop scalar.
        static const MalValue hole_block[] = {
            MAL_VALUE_ARRAY_HOLE, MAL_VALUE_ARRAY_HOLE, MAL_VALUE_ARRAY_HOLE, MAL_VALUE_ARRAY_HOLE,
            MAL_VALUE_ARRAY_HOLE, MAL_VALUE_ARRAY_HOLE, MAL_VALUE_ARRAY_HOLE, MAL_VALUE_ARRAY_HOLE,
        };
        MalValue *holes = array->elements + start;
        u32 i = 0;
        for (; gap - i >= countof(hole_block); i += countof(hole_block)) {
            memcpy(holes + i, hole_block, sizeof(hole_block));
        }
        for (; i < gap; i++) holes[i] = mal_value_new_array_hole();
    } else {
        if (!mal_array_object_dense_reserve(array, index + 1)) {
            return MAL_ARRAY_DENSE_NEEDS_TABLE;
        }
        for (u32 i = start; i < index; i++) {
            array->elements[i] = mal_value_new_array_hole();
        }
    }
    if (gap != 0) {
        array->dense_maybe_holey = true;
    }
    array->elements[index] = value;
    mal_array_object_perf_observe_value(array, value);
    array->dense_count = index + 1;
    mal_array_object_card(array, index, value);
    mal_perf_collection_mutation(array);
    return MAL_ARRAY_DENSE_APPLIED;
}

void mal_array_object_dense_delete(MalArrayObject *array, u32 index) {
    if (array->elements == nullptr || index >= array->dense_count) {
        return;
    }
    mal_gc_write_barrier(array->elements[index]);
    array->elements[index] = mal_value_new_array_hole();
    array->dense_maybe_holey = true;
    mal_perf_collection_mutation(array);
}

// An empty array's first push reserves four slots, so its cell carries them.
static u32 mal_array_object_inline_capacity_for(u32 reserved) {
    if (reserved <= 4) return 4;
    return reserved <= MAL_ARRAY_INLINE_CAPACITY_MAX ? (reserved + 1) & ~1u : 0;
}

static MalArrayObject *mal_array_object_new_inline(
    MalHeap *heap, MalObject *prototype, u32 inline_capacity
) {
    MalArrayObject *array = mal_heap_alloc(
        heap, sizeof(MalArrayObject) + sizeof(MalValue) * inline_capacity,
        MAL_HEAP_ARRAY_OBJECT);
    mal_array_object_init(heap, array, prototype);
    array->inline_capacity = inline_capacity;
    return array;
}

MalArrayObject *mal_array_object_new(MalHeap *heap, MalObject *prototype) {
    return mal_array_object_new_inline(heap, prototype, mal_array_object_inline_capacity_for(0));
}

MalArrayObject *mal_array_object_new_compact_empty(MalHeap *heap, MalObject *prototype) {
    MalArrayObject *array = mal_array_object_new_inline(heap, prototype, 2);
    // Adopt the inline storage before geometric growth computes its first allocation.
    array->elements = mal_array_object_inline_elements(array);
    array->capacity = array->inline_capacity;
    return array;
}

MalArrayObject *mal_array_object_new_from_values_slow(
    MalHeap *heap, MalObject *prototype, const MalValue *values, u32 count
) {
    u32 inline_capacity = mal_array_object_inline_capacity_for(count);
    MalArrayObject *array = mal_array_object_new_inline(heap, prototype, inline_capacity);
    if (count == 0) return array;
    // A literal that fits its cell needs no reservation call to adopt the inline elements.
    if (count <= inline_capacity) {
        array->elements = mal_array_object_inline_elements(array);
        array->capacity = inline_capacity;
    } else if (!mal_array_object_fresh_dense_reserve_exact(array, count)) {
        abort();
    }
    mal_array_object_dense_build_values_reserved(array, 0, values, count);
    return array;
}

__attribute__((noinline)) MalArrayObject *mal_array_object_new_reserved(
    MalHeap *heap, MalObject *prototype, u32 capacity
) {
    const u32 inline_capacity = mal_array_object_inline_capacity_for(capacity);
#if !MAL_PERF_STATS
    if (capacity != 0 && inline_capacity != 0) {
        MalArrayObject *held = mal_array_object_new_inline_values(heap, prototype, 0, inline_capacity, nullptr);
        held->elements = mal_array_object_inline_elements(held);
        held->capacity = inline_capacity;
        return held;
    }
#endif
    MalArrayObject *array = mal_array_object_new_inline(heap, prototype, inline_capacity);
    if (capacity > 0 && !mal_array_object_fresh_dense_reserve_exact(array, capacity)) abort();
    return array;
}

MalArrayObject *mal_array_object_new_from_range(
    MalHeap *heap, MalObject *prototype, const MalArrayObject *source,
    u32 start, u32 count, bool holes_as_undefined
) {
    assert(!source->dense_deopted && start <= source->length && count <= source->length - start);
    MalArrayObject *array = mal_array_object_new_reserved(heap, prototype, count);
    if (!mal_array_object_dense_build_range(array, 0, source, start, count, false, holes_as_undefined)) abort();
    return array;
}

MalArrayObject *mal_array_object_new_joined(
    MalHeap *heap, MalObject *prototype, const MalValue *first, u32 first_count,
    const MalArrayObject *source, u32 second_count, u32 room
) {
    u32 count = first_count + second_count;
    u32 capacity = count + room;
#if !MAL_PERF_STATS
    if (first_count == 0 && count != 0 && capacity <= MAL_ARRAY_INLINE_CAPACITY_MAX)
        return mal_array_object_new_inline_values(
            heap, prototype, count, capacity <= 4 ? 4 : (capacity + 1) & ~1u, source->elements);
#endif
    MalArrayObject *array = mal_array_object_new_reserved(heap, prototype, capacity);
    if (count == 0) return array;
    mal_array_object_dense_build_values_reserved(array, 0, first, first_count);
    if (second_count > MAL_ARRAY_INLINE_CAPACITY_MAX && source->dense_pointer_free &&
        mal_array_object_dense_build_range(array, first_count, source, 0, second_count, false, false)) {
        return array;
    }
    mal_array_object_dense_build_values_reserved(
        array, first_count, second_count == 0 ? nullptr : source->elements, second_count);
    return array;
}

MalArrayObject *mal_array_object_new_shaped_reserved(
    MalHeap *heap, MalObject *prototype, u32 capacity,
    MalShape *shape, const MalValue *values, u32 count
) {
    assert(shape->inline_count == count && count <= MAL_SHAPE_MAX_INLINE_SLOTS);
    u32 inline_capacity = capacity <= MAL_ARRAY_INLINE_CAPACITY_MAX ? capacity : 0;
    MalArrayObject *array = mal_heap_alloc(
        heap, sizeof(*array) + sizeof(MalValue) * inline_capacity +
            sizeof(MalObjectFieldStorage) + sizeof(MalValue) * count,
        MAL_HEAP_ARRAY_OBJECT);
    mal_array_object_init(heap, array, prototype);
    array->inline_capacity = inline_capacity;
    MalObjectFieldStorage *storage = (MalObjectFieldStorage *)
        (mal_array_object_inline_elements(array) + inline_capacity);
    storage->storage = (MalObjectStorage) {
        .prototype = prototype,
        .fields = storage->fields,
    };
    array->object_storage.external = &storage->storage;
    mal_object_set_storage_kind(&array->object, MAL_OBJECT_EXTERNAL);
    array->object.slot_capacity = (u8) count;
    memcpy(storage->fields, values, sizeof(MalValue) * count);
    mal_object_set_shape(&array->object, shape);
    for (u32 i = 0; i < count; ++i) mal_gc_card(&array->object.header, values[i]);
    if (capacity > 0 && !mal_array_object_fresh_dense_reserve_exact(array, capacity)) abort();
    return array;
}

MalArrayObject *mal_array_object_new_shaped_from_values(
    MalHeap *heap, MalObject *prototype, MalShape *shape, const MalValue *named,
    u32 named_count, const MalValue *elements, u32 count
) {
    assert(shape->inline_count == named_count && named_count <= MAL_SHAPE_MAX_INLINE_SLOTS);
#if !MAL_PERF_STATS
    if (count <= MAL_ARRAY_INLINE_CAPACITY_MAX) {
        // Every traced word is written below before anything can allocate or reach a
        // safepoint, so the cell needs no clearing.
        MalArrayObject *array = mal_array_object_new_shaped_cell(heap, prototype, shape, named_count, count);
        MalValue *dense = array->elements;
        MalValue *fields = (MalValue *) array->object_storage.external->fields;
        for (u32 i = 0; i < named_count; i++) fields[i] = named[i];
        bool pointer_free = true;
        for (u32 i = 0; i < count; i++) {
            dense[i] = elements[i];
            pointer_free = pointer_free && !mal_value_is_heap(elements[i]);
        }
        array->dense_pointer_free = pointer_free;
        array->dense_count = count;
        array->length = count;
        // Incremental major marking allocates black/old cells; those still need cards.
        if (mal_heap_mark_is_old(array->object.header.mark)) {
            for (u32 i = 0; i < named_count; i++) mal_gc_card(&array->object.header, named[i]);
            for (u32 i = 0; i < count; i++) mal_gc_card(&array->object.header, elements[i]);
        }
        return array;
    }
#endif
    // Stats builds observe each element through the generic appends.
    MalArrayObject *array = mal_array_object_new_shaped_reserved(
        heap, prototype, count, shape, named, named_count);
    for (u32 i = 0; i < count; i++) {
        mal_array_object_fresh_dense_append_reserved(array, elements[i]);
    }
    return array;
}

/** 512 KiB of elements: what a sparse `new Array(n)` may hold before its first store. */
#define MAL_ARRAY_CREATE_RESERVE_MAX 65536u

static MalArrayObject *mal_array_object_new_with_length_slow(
    MalHeap *heap, MalObject *prototype, u32 length
) {
    // Longer arrays are often sparse and grow on demand.
    MalArrayObject *array = length <= MAL_ARRAY_CREATE_RESERVE_MAX
        ? mal_array_object_new_reserved(heap, prototype, length)
        : mal_array_object_new(heap, prototype);
    mal_array_object_set_length(array, length);
    return array;
}

MalArrayObject *mal_array_object_new_with_length(MalHeap *heap, MalObject *prototype, u32 length) {
#if !MAL_PERF_STATS
    if (length <= 4) return mal_array_object_new_inline_values(heap, prototype, length, 4, nullptr);
    if (length <= MAL_ARRAY_INLINE_CAPACITY_MAX) {
        return mal_array_object_new_inline_values(heap, prototype, length, (length + 1) & ~1u, nullptr);
    }
#endif
    return mal_array_object_new_with_length_slow(heap, prototype, length);
}

MalArrayObject *mal_array_object_try_new(MalHeap *heap, MalObject *prototype) {
    u32 inline_capacity = mal_array_object_inline_capacity_for(0);
    MalArrayObject *array = mal_heap_try_alloc(
        heap, sizeof(MalArrayObject) + sizeof(MalValue) * inline_capacity,
        MAL_HEAP_ARRAY_OBJECT);
    if (array == nullptr) return nullptr;
    mal_array_object_init(heap, array, prototype);
    array->inline_capacity = inline_capacity;
    return array;
}

static int mal_array_compare_indices_descending(const void *left, const void *right) {
    u32 left_index = *(const u32 *) left;
    u32 right_index = *(const u32 *) right;
    return (left_index < right_index) - (left_index > right_index);
}

static void mal_array_sort_indices_descending(u32 *indices, usize count) {
    if (count > 16) {
        qsort(indices, count, sizeof(u32), mal_array_compare_indices_descending);
        return;
    }
    // Tiny sparse shrinks avoid the platform sort's indirect comparator calls.
    for (usize i = 1; i < count; i++) {
        u32 index = indices[i];
        usize position = i;
        while (position > 0 && indices[position - 1] < index) {
            indices[position] = indices[position - 1];
            position--;
        }
        indices[position] = index;
    }
}

/**
 * Spec ArraySetLength deletion: drop own index elements at or past
 * new_length, highest first, stopping at the first non-configurable one.
 * Returns the length actually achieved (one past a blocking element, or
 * new_length when all deletions succeeded).
 */
static u32 mal_array_object_shrink(MalArrayObject *array, u32 new_length) {
    if (array->elements != nullptr && !array->dense_elements_configurable &&
        new_length < array->dense_count) {
        return array->dense_count;
    }
    // Index keys reach the property table only after deoptimization; the caller
    // truncates the dense region. Viewing the table would dictionarize the Array.
    if (!array->dense_deopted) {
        return new_length;
    }
    MalTable *properties = mal_object_properties(&array->object);

    // A narrow truncation can visit the deleted range directly, even when earlier
    // deletes left many tombstones in the ordered property table.
    if (array->length - new_length <= properties->entry_count) {
        for (u32 end = array->length; end > new_length; end--) {
            if (!mal_object_delete_own(&array->object, mal_key_index(end - 1))) return end;
        }
        return new_length;
    }

    // Collect the index keys at or past new_length.
    u32 *indices = nullptr;
    usize count = 0;
    usize capacity = 0;

    MalTableIter iter;
    mal_table_iter_init(&iter, properties, MAL_TABLE_ITER_STORAGE);

    MalKey key;
    void *entry;
    while (mal_table_iter_next(&iter, &key, &entry)) {
        if (key.kind != MAL_KEY_INDEX) {
            continue;
        }

        u32 index = mal_key_index_value(key);
        if (index >= new_length) {
            if (count == capacity) {
                capacity = capacity == 0 ? 8 : capacity * 2;
                indices = realloc(indices, sizeof(u32) * capacity);
            }
            indices[count++] = index;
        }
    }

    // Descending order so a non-configurable element fixes the final length.
    mal_array_sort_indices_descending(indices, count);

    u32 achieved = new_length;
    for (usize i = 0; i < count; i++) {
        MalKey index_key = mal_key_index(indices[i]);
        if (!mal_object_delete_own(&array->object, index_key)) {
            achieved = indices[i] + 1;
            break;
        }
    }

    free(indices);
    return achieved;
}

/** The rest of cutting the dense elements where a collection may see them, a lot of them go or the Array moved up. */
static __attribute__((noinline)) void mal_array_object_drop_dense(MalArrayObject *array, u32 length) {
    // SATB: shrinking dense_count drops elements [length, dense_count) from
    // the traced region (trace walks only [0, dense_count)); shade each
    // dropped reference. Folds out off-cycle.
    for (u32 i = length; mal_gc_marking_active && i < array->dense_count; i++) {
        mal_gc_write_barrier(array->elements[i]);
    }
    u32 dropped_end = array->dense_count;
    array->dense_count = length;
    mal_array_object_clear_spare(array->elements, length, dropped_end);
    if (length == 0 && array->dense_has_head) {
        mal_array_object_dense_compact(array, mal_array_object_dense_head(array));
        array->minor_scan_start = 0;
    }
}

void mal_array_object_set_dense_length(const MalHeap *heap, MalArrayObject *array, u32 length) {
    if (length != array->length) mal_perf_collection_mutation(array);
    array->length = length;
    const u32 end = array->dense_count;
    if (array->elements == nullptr || end <= length) return;
    if (end - length > 16 || mal_gc_marking_active || (length == 0 && array->dense_has_head)) {
        mal_array_object_drop_dense(array, length);
        return;
    }
    array->dense_count = length;
    if (!mal_heap_concurrent_objects_possible() || !heap->concurrent_objects) return;
    for (u32 i = length; i < end; i++)
        __atomic_store_n(&array->elements[i], mal_value_new_array_hole(), __ATOMIC_RELAXED);
}

void mal_array_object_set_length(MalArrayObject *array, u32 length) {
    // Non-configurable elements may block the shrink.
    if (length < array->length) length = mal_array_object_shrink(array, length);
    if (length != array->length) mal_perf_collection_mutation(array);
    array->length = length;
    if (array->elements != nullptr && array->dense_count > length) mal_array_object_drop_dense(array, length);
}

bool mal_array_key_is_length(MalKey key) {
    if (key.kind != MAL_KEY_STRING || !mal_value_is_string(key.value)) {
        return false;
    }

    MalString *string = mal_value_to_string(key.value);
    if (mal_string_length(string) != 6) return false;
    MalStringSegment segment;
    if (mal_string_try_get_segment(string, 0, 6, &segment)) {
        if (segment.latin1) return memcmp(segment.latin1_units, "length", 6) == 0;
        const c16 *units = segment.utf16_units;
        return units[0] == 'l' && units[1] == 'e' && units[2] == 'n'
            && units[3] == 'g' && units[4] == 't' && units[5] == 'h';
    }
    return mal_string_code_unit_at(string, 0) == 'l'
        && mal_string_code_unit_at(string, 1) == 'e'
        && mal_string_code_unit_at(string, 2) == 'n'
        && mal_string_code_unit_at(string, 3) == 'g'
        && mal_string_code_unit_at(string, 4) == 't'
        && mal_string_code_unit_at(string, 5) == 'h';
}

/**
 * "length" and ordinary-key tail shared by the index-define store and the index
 * [[Set]] variant. Only the integer-index branch differs between them.
 */
static bool mal_array_object_store_tail(MalArrayObject *array, MalKey key, MalValue value) {
    if (mal_array_key_is_length(key)) {
        // Accept an int32 or an f64 that is a valid array length (some callers
        // pass 𝔽(len) as a double); other numbers are left for [[Set]] to ignore.
        f64 number = mal_value_is_int32(value)
            ? (f64) mal_value_to_i32(value)
            : (mal_value_is_f64(value) ? mal_value_to_f64(value) : -1.0);
        if (number >= 0 && number <= UINT32_MAX && (f64) (u32) number == number) {
            u32 new_length = (u32) number;
            // This is the array [[Set]] path (arrays don't override [[Set]], so a
            // write delegates here). OrdinarySetWithOwnDescriptor rejects any write
            // to a non-writable data property regardless of whether the new value
            // equals the current one, so `Set(frozenArray, "length", len)` fails and
            // the caller throws (e.g. `Object.freeze([]).push()` must throw).
            if (!array->length_writable) {
                return false;
            }
            mal_array_object_set_length(array, new_length);
            // ArraySetLength returns false when a non-configurable element blocks
            // the shrink (set_length then leaves length at that element + 1).
            return array->length == new_length;
        }
        return true;
    }

    return mal_object_set(&array->object, key, value);
}

bool mal_array_object_store(MalArrayObject *array, MalKey key, MalValue value) {
    if (key.kind == MAL_KEY_INDEX) {
        u32 index = mal_key_index_value(key);
        bool grows = index >= array->length;
        // Growing an index past length also writes length, which is refused when
        // length is non-writable.
        if (grows && !array->length_writable) {
            return false;
        }
        MalPropertyFlags flags =
            MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE;
        // Default own elements need no descriptor transition; prototypes still invalidate watchers.
        if (!array->dense_deopted && array->object.extensible && !array->object.is_prototype &&
            mal_array_object_dense_element_flags(array) == flags &&
            mal_array_object_dense_store(array, index, value) == MAL_ARRAY_DENSE_APPLIED) {
            if (grows) array->length = index + 1;
            return true;
        }
        MalPropertyDesc desc = {
            .flags = MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE,
            .value = value,
            .getter = mal_value_new_undefined(),
            .setter = mal_value_new_undefined(),
        };
        if (mal_object_define_own(&array->object, key, &desc) != MAL_DEFINE_OWN_APPLIED) {
            return false;
        }
        if (grows) {
            array->length = index + 1;
        }
        return true;
    }

    return mal_array_object_store_tail(array, key, value);
}

bool mal_array_object_set(MalArrayObject *array, MalKey key, MalValue value) {
    if (key.kind == MAL_KEY_INDEX) {
        u32 index = mal_key_index_value(key);
        bool grows = index >= array->length;
        if (grows && !array->length_writable) {
            return false;
        }
        // Genuine [[Set]]: OrdinarySet walks the prototype chain, so an inherited
        // non-writable data property or a getter-only accessor at this index
        // rejects the write (e.g. `Array.prototype.push` onto an array that
        // inherits a frozen index must throw). Store first, commit length only on
        // success (ArrayDefineOwnProperty 10.4.2.1 steps 3-4).
        if (!mal_object_set(&array->object, key, value)) {
            return false;
        }
        if (grows) {
            array->length = index + 1;
        }
        return true;
    }

    return mal_array_object_store_tail(array, key, value);
}

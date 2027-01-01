#include "./heap.h"

#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <unistd.h>
#include <pthread.h>

#include "./gc.h"
#include "./leak_roots.h"
#include "./gc_process.h"
#include "./array_buffer_object.h"
#include "./array_object.h"
#include "./function_object.h"
#include "./heap_string.h"
#include "./iterator_object.h"
#include "./map_object.h"
#include "./object.h"
#include "./promise_object.h"
#include "./generator_object.h"
#include "./set_object.h"
#include "./perf_stats.h"
#include "./profile.h"
#include "./shape.h"

static _Atomic(u64) g_next_heap_identity = 1;

_Atomic bool mal_heap_every_dead_cell_finalizes = false;
_Atomic bool mal_heap_concurrent_objects_enabled = false;

static inline bool mal_heap_finalizes_every_dead_cell(const MalHeap *heap) {
    return heap->finalize_every_dead_cell ||
        atomic_load_explicit(&mal_heap_every_dead_cell_finalizes, memory_order_relaxed);
}
/* Each pinned mutator binds header initialization to its own heap's major color. */

static inline u8 mal_heap_sweep_mark_load(const MalHeapHeader *header) {
    return atomic_load_explicit(&header->mark, memory_order_relaxed);
}

static inline void mal_heap_sweep_mark_store(MalHeapHeader *header, u8 mark) {
    atomic_store_explicit(&header->mark, mark, memory_order_relaxed);
}

/* Poll only requests mutator service; it does not publish heap or worker data. */
static inline void mal_heap_maybe_trigger_gc(const MalHeap *heap) {
    if (heap->bytes_allocated >= heap->next_gc_at || mal_heap_over_limit(heap))
        mal_isolate_request_poll(mal_isolate_locals());
}

void mal_heap_charge_external(MalHeap *heap, usize bytes) {
    mal_gc_process_charge(bytes);
    heap->bytes_allocated += bytes;
    mal_heap_maybe_trigger_gc(heap);
}

#define MAL_GC_CHUNK_SIZE (2u * 1024u * 1024u)

typedef enum MalGcBlockKind {
    MAL_GC_BLOCK_CELL,
    MAL_GC_BLOCK_RAW,
} MalGcBlockKind;

struct MalGcChunk {
    void *base;          /* BLOCK_SIZE-aligned, CHUNK_SIZE usable bytes */
    void *mmap_base;     /* original mmap address (for munmap) */
    usize mmap_size;     /* original mmap length */
    usize next_block;    /* index of the next unused block in this chunk */
    usize block_count;   /* CHUNK_SIZE / BLOCK_SIZE */
    struct MalGcChunk *next;
    u64 sweep_epoch;
    /* Bit i: block i is free and its pages, header included, went back to the OS.
     * Walkers test this before touching a block, so they never fault its pages in. */
    u64 decommitted;
};

static_assert(MAL_GC_CHUNK_SIZE / MAL_GC_BLOCK_SIZE == 64, "one decommit bit per block");

static inline bool mal_gc_chunk_block_decommitted(const MalGcChunk *chunk, usize index) {
    return (chunk->decommitted >> index) & 1u;
}

struct MalGcLarge {
    struct MalGcLarge *next;
    struct MalGcLarge *prev;
    struct MalGcLarge *young_next;
    struct MalGcLarge *young_prev;
    usize size; /* payload bytes */
    u8 kind;    /* MalGcBlockKind */
    u8 accounted;
    u8 finalized; /* teardown already ran its finalizer */
};

static inline usize mal_gc_align_up(usize value) {
    return (value + (MAL_GC_CELL_ALIGN - 1)) & ~(usize) (MAL_GC_CELL_ALIGN - 1);
}

/* Payload offset within a LOS record (record header rounded up to cell align). */
static inline usize mal_gc_large_data_offset(void) {
    return mal_gc_align_up(sizeof(struct MalGcLarge));
}

#if MAL_OPERATION_ASSERTIONS
static _Atomic(u64) allocation_epoch;

u64 mal_heap_allocation_epoch(void) {
    return atomic_load_explicit(&allocation_epoch, memory_order_relaxed);
}

#define MAL_GC_STAMP_UNIT_SHIFT 4u
#define MAL_GC_STAMP_BITS 11u
#define MAL_GC_STAMP_FANOUT (1u << MAL_GC_STAMP_BITS)
#define MAL_GC_STAMP_TOP_SHIFT (MAL_GC_STAMP_UNIT_SHIFT + 3u * MAL_GC_STAMP_BITS)

static_assert(1u << MAL_GC_STAMP_UNIT_SHIFT == MAL_GC_CELL_ALIGN, "one stamp per alignment unit");
static_assert(MAL_GC_BLOCK_SIZE / MAL_GC_CELL_ALIGN == MAL_GC_STAMP_FANOUT, "one leaf per block");
static_assert(sizeof(uptr) <= sizeof(u64), "a slot holds a table's address");

// The stamp belongs to a cell's allocation, even when a sweep reuses its address. It lives in
// a table over addresses and not in the block or the large record: a header that grows takes
// cells from a block, and the heap that runs under the assertions has to be the one that
// ships. Three levels of tables split the address bits above a block, and a leaf holds the
// stamps of the units of one block. Heaps of several threads share the table, so its slots
// are atomic and a table is never freed.
typedef struct MalGcStampTable {
    _Atomic(u64) slots[MAL_GC_STAMP_FANOUT];
} MalGcStampTable;

static MalGcStampTable allocation_stamps;

/* The slot of the stamp of the cell at an address. Without `create` it is nullptr when no
 * cell near the address was ever stamped. */
static _Atomic(u64) *mal_gc_stamp_slot(const MalHeapHeader *cell, bool create) {
    uptr address = (uptr) cell;
    if (address >> (MAL_GC_STAMP_TOP_SHIFT + MAL_GC_STAMP_BITS) != 0) abort();
    MalGcStampTable *table = &allocation_stamps;
    for (unsigned shift = MAL_GC_STAMP_TOP_SHIFT; shift > MAL_GC_STAMP_UNIT_SHIFT;
        shift -= MAL_GC_STAMP_BITS) {
        _Atomic(u64) *slot = &table->slots[(address >> shift) & (MAL_GC_STAMP_FANOUT - 1)];
        u64 next = atomic_load_explicit(slot, memory_order_acquire);
        if (next == 0) {
            if (!create) return nullptr;
            MalGcStampTable *made = calloc(1, sizeof(MalGcStampTable));
            if (made == nullptr) abort();
            if (atomic_compare_exchange_strong_explicit(
                    slot, &next, (u64) (uptr) made, memory_order_acq_rel, memory_order_acquire)) {
                next = (u64) (uptr) made;
            } else {
                free(made);
            }
        }
        table = (MalGcStampTable *) (uptr) next;
    }
    return &table->slots[(address >> MAL_GC_STAMP_UNIT_SHIFT) & (MAL_GC_STAMP_FANOUT - 1)];
}

void mal_heap_cell_stamp_allocation(const MalHeapHeader *cell) {
    u64 epoch = atomic_fetch_add_explicit(&allocation_epoch, 1, memory_order_relaxed) + 1;
    if (epoch == 0) abort();
    atomic_store_explicit(mal_gc_stamp_slot(cell, true), epoch, memory_order_relaxed);
}

u64 mal_heap_cell_allocation_epoch(const MalHeapHeader *cell) {
    if (cell->storage == MAL_HEAP_STORAGE_IMMORTAL) return 0;
    _Atomic(u64) *slot = mal_gc_stamp_slot(cell, false);
    return slot == nullptr ? 0 : atomic_load_explicit(slot, memory_order_relaxed);
}
#endif

/*
 * Size classes (cell sizes in bytes), 16-aligned with jemalloc-style spacing
 * (four classes per power-of-two band) so internal fragmentation stays under
 * ~15%. The last entry is the in-block ceiling; requests above MAL_GC_LARGE_
 * THRESHOLD never reach this table. Keep MAL_GC_NUM_SIZE_CLASSES in sync.
 */
static const u32 g_class_cell_size[MAL_GC_NUM_SIZE_CLASSES] = {
    16, 32, 48, 64, 80, 96, 112, 128,         //
    160, 192, 224, 256,                        //
    320, 384, 448, 512,                        //
    640, 768, 896, 1024,                       //
    1280, 1536, 1792, 2048,                    //
    2560, 3072, 3584, 4096,                    //
    5120, 6144, 7168, 8192,                    //
};

static_assert(
    sizeof(g_class_cell_size) / sizeof(g_class_cell_size[0]) == MAL_GC_NUM_SIZE_CLASSES,
    "size class table length must equal MAL_GC_NUM_SIZE_CLASSES");
static_assert(MAL_GC_BLOCK_SIZE != 0 && (MAL_GC_BLOCK_SIZE & (MAL_GC_BLOCK_SIZE - 1)) == 0,
    "block size must be a power of two for the masking trick");

typedef struct MalGcCellClass {
    u64 last_word;
    u32 reciprocal;
    u16 cell_count;
    u8 word_count;
} MalGcCellClass;

static MalGcCellClass g_cell_classes[MAL_GC_NUM_SIZE_CLASSES];
/* Concurrent isolates may allocate first at the same time; the table is published once. */
static _Atomic bool g_tables_ready = false;

static void mal_gc_build_tables(void) {
    for (usize size_class = 0; size_class < MAL_GC_NUM_SIZE_CLASSES; size_class++) {
        u32 cell_size = g_class_cell_size[size_class];
        if (mal_heap_size_class(cell_size) != size_class) abort();
        u32 count = (u32) ((MAL_GC_BLOCK_SIZE - MAL_GC_CELL_DATA_OFFSET) / cell_size);
        g_cell_classes[size_class] = (MalGcCellClass) {
            .last_word = UINT64_MAX >> ((64 - count % 64) % 64),
            .reciprocal = UINT32_MAX / cell_size + 1,
            .cell_count = (u16) count,
            .word_count = (u8) ((count + 63) / 64),
        };
    }
    atomic_store_explicit(&g_tables_ready, true, memory_order_release);
}

static void mal_gc_ensure_tables(void) {
    if (atomic_load_explicit(&g_tables_ready, memory_order_acquire)) return;
    static pthread_once_t once = PTHREAD_ONCE_INIT;
    if (pthread_once(&once, mal_gc_build_tables) != 0) abort();
}

static inline u64 mal_gc_valid_cells(const MalGcBlock *block, usize word) {
    return word + 1 == block->word_count ? g_cell_classes[block->size_class].last_word : UINT64_MAX;
}

usize mal_heap_allocation_charge(usize alloc_size) {
    usize size = alloc_size == 0 ? 1 : alloc_size;
    if (size > MAL_GC_LARGE_THRESHOLD) {
        return size;
    }
    return g_class_cell_size[mal_heap_size_class(size)];
}

/* mmap a region of `size` bytes aligned to `align` (a power of two). Records the
 * raw mapping in *mmap_base_out / *mmap_size_out for later munmap. */
static void *mal_gc_aligned_mmap(usize size, usize align, void **mmap_base_out, usize *mmap_size_out) {
    usize total = size + align;
    void *raw = mmap(nullptr, total, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANON, -1, 0);
    if (raw == MAP_FAILED) {
        return nullptr;
    }
    uptr aligned = ((uptr) raw + (align - 1)) & ~(uptr) (align - 1);
    *mmap_base_out = raw;
    *mmap_size_out = total;
    return (void *) aligned;
}

static bool mal_gc_index_chunk(MalHeap *heap, MalGcChunk *chunk) {
    if (heap->chunk_count == heap->chunk_capacity) {
        usize next_capacity = heap->chunk_capacity == 0 ? 16 : heap->chunk_capacity * 2;
        if (next_capacity < heap->chunk_capacity ||
            next_capacity > (usize) -1 / sizeof(MalGcChunk *)) {
            return false;
        }
        MalGcChunk **grown = realloc(heap->chunk_index, next_capacity * sizeof(MalGcChunk *));
        if (grown == nullptr) {
            return false;
        }
        heap->chunk_index = grown;
        uptr *bases = realloc(heap->chunk_bases, next_capacity * sizeof(uptr));
        if (bases == nullptr) {
            return false;
        }
        heap->chunk_bases = bases;
        heap->chunk_capacity = next_capacity;
    }

    uptr base = (uptr) chunk->base;
    usize low = 0;
    usize high = heap->chunk_count;
    while (low < high) {
        usize middle = low + (high - low) / 2;
        if (heap->chunk_bases[middle] < base) {
            low = middle + 1;
        } else {
            high = middle;
        }
    }
    memmove(&heap->chunk_index[low + 1], &heap->chunk_index[low],
        (heap->chunk_count - low) * sizeof(MalGcChunk *));
    memmove(&heap->chunk_bases[low + 1], &heap->chunk_bases[low],
        (heap->chunk_count - low) * sizeof(uptr));
    heap->chunk_index[low] = chunk;
    heap->chunk_bases[low] = base;
    heap->chunk_count++;
    return true;
}

static MalGcChunk *mal_gc_new_chunk(MalHeap *heap) {
#if MAL_PERF_STATS
    if (heap->fail_next_chunk_allocation) {
        heap->fail_next_chunk_allocation = false;
        return nullptr;
    }
#endif
    void *mmap_base;
    usize mmap_size;
    void *base = mal_gc_aligned_mmap(MAL_GC_CHUNK_SIZE, MAL_GC_BLOCK_SIZE, &mmap_base, &mmap_size);
    if (base == nullptr) {
        return nullptr;
    }
    MalGcChunk *chunk = malloc(sizeof(MalGcChunk));
    if (chunk == nullptr) {
        munmap(mmap_base, mmap_size);
        return nullptr;
    }
    chunk->base = base;
    chunk->mmap_base = mmap_base;
    chunk->mmap_size = mmap_size;
    chunk->block_count = MAL_GC_CHUNK_SIZE / MAL_GC_BLOCK_SIZE;
    chunk->next_block = 0;
    chunk->sweep_epoch = heap->sweeping ? heap->sweep_epoch : 0;
    chunk->decommitted = 0;
    if (!mal_gc_index_chunk(heap, chunk)) {
        free(chunk);
        munmap(mmap_base, mmap_size);
        return nullptr;
    }
    __lsan_register_root_region(chunk->base, MAL_GC_CHUNK_SIZE);
    chunk->next = heap->chunks;
    heap->chunks = chunk;
    heap->current_usage.chunk_mapped_bytes += mmap_size;
    mal_gc_process_charge(mmap_size);
    return chunk;
}

static void mal_gc_trim_empty_raw_blocks(MalHeap *heap);

static void mal_gc_raw_partial_unlink(MalHeap *heap, MalGcBlock *block) {
    if (!block->on_partial) return;
    if (block->prev_free != nullptr) block->prev_free->next_free = block->next_free;
    else heap->raw_partial[block->size_class] = block->next_free;
    if (block->next_free != nullptr) block->next_free->prev_free = block->prev_free;
    block->next_free = nullptr;
    block->prev_free = nullptr;
    block->on_partial = 0;
}

static int mal_gc_advise_block_payload(MalGcBlock *block, int advice);

/* Take the lowest-addressed block mal_heap_release_free_blocks returned, if any. Its
 * header no longer links it anywhere, so only its chunk's mask finds it. The scan
 * runs only once the chunks have no fresh block left, in place of mapping a new one.
 * The block's sweep state is that of a block carved at its position: behind the
 * cursor once the sweep has passed it. */
static u8 *mal_gc_take_decommitted_block(MalHeap *heap, u64 *sweep_epoch) {
    for (usize position = 0; position < heap->chunk_count; position++) {
        MalGcChunk *chunk = heap->chunk_index[position];
        if (chunk->decommitted == 0) continue;
        usize index = (usize) __builtin_ctzll(chunk->decommitted);
        chunk->decommitted &= chunk->decommitted - 1;
        *sweep_epoch = heap->sweeping && chunk == heap->sweep_chunk && index < heap->sweep_block
            ? heap->sweep_epoch
            : chunk->sweep_epoch;
        return (u8 *) chunk->base + index * MAL_GC_BLOCK_SIZE;
    }
    return nullptr;
}

static MalGcBlock *mal_gc_new_block(MalHeap *heap, u16 size_class, u8 kind) {
    MalGcChunk *chunk = nullptr;
    u8 *recommitted = nullptr;
    u64 recommitted_epoch = 0;
    if (heap->free_blocks == nullptr) {
        chunk = heap->chunks;
        if (chunk == nullptr || chunk->next_block >= chunk->block_count) {
            recommitted = mal_gc_take_decommitted_block(heap, &recommitted_epoch);
            if (recommitted == nullptr) chunk = mal_gc_new_chunk(heap);
            if (recommitted == nullptr && chunk == nullptr) {
                // Idle reserves must not turn recoverable allocation pressure into OOM.
                mal_gc_trim_empty_raw_blocks(heap);
                if (heap->free_blocks == nullptr) return nullptr;
            }
        }
    }
    MalGcBlock *recycled = heap->free_blocks;
    u8 *block_base;
    u64 sweep_epoch;
    if (recommitted != nullptr) {
        block_base = recommitted;
        sweep_epoch = recommitted_epoch;
    } else if (recycled != nullptr) {
        heap->free_blocks = recycled->next_free;
        block_base = (u8 *) recycled;
        sweep_epoch = recycled->sweep_epoch;
#if defined(__APPLE__) && defined(MADV_FREE_REUSABLE) && defined(MADV_FREE_REUSE)
        // Reused payload is charged as active before any allocator writes reach it.
        if (recycled->recycled == MAL_GC_RECYCLED_RETURNED) {
            mal_gc_advise_block_payload(recycled, MADV_FREE_REUSE);
        }
#endif
    } else {
        block_base = (u8 *) chunk->base + chunk->next_block * MAL_GC_BLOCK_SIZE;
        chunk->next_block++;
        sweep_epoch = chunk->sweep_epoch;
    }

    MalGcBlock *block = (MalGcBlock *) block_base;
    block->kind = kind;
    block->on_young = 0;
    block->recycled = 0;
    block->on_partial = 0;
    block->size_class = (u8) size_class;
    block->scan_word = 0;
    const MalGcCellClass *cell_class = &g_cell_classes[size_class];
    block->word_count = cell_class->word_count;
    block->cell_size = g_class_cell_size[size_class];
    block->cell_reciprocal = cell_class->reciprocal;
    block->live = 0;
    block->young_count = 0;
    block->sweep_epoch = sweep_epoch;
    block->free_list = nullptr;
    block->next_free = nullptr;
    block->prev_free = nullptr;
    block->next_young = nullptr;
    block->deferred = 0;
    block->next_deferred = nullptr;
    block->prev_deferred = nullptr;
    block->bump = block_base + MAL_GC_CELL_DATA_OFFSET;
    block->limit = block_base + MAL_GC_BLOCK_SIZE;
    memset(block->young_cells, 0, sizeof(block->young_cells));
    memset(block->finalizable, 0, sizeof(block->finalizable));
    if (kind == MAL_GC_BLOCK_CELL) {
        usize last_word = cell_class->word_count - 1;
        memset(block->free_cells, 0xff, last_word * sizeof(*block->free_cells));
        block->free_cells[last_word] = cell_class->last_word;
    }
    return block;
}

static void mal_gc_clear_young_blocks(MalHeap *heap) {
    MalGcBlock *block = heap->young_blocks;
    heap->young_blocks = nullptr;
    while (block != nullptr) {
        MalGcBlock *next = block->next_young;
        block->on_young = 0;
        block->next_young = nullptr;
        block->young_count = 0;
        memset(block->young_cells, 0, sizeof(block->young_cells));
        block = next;
    }
}

static void mal_gc_cell_block_available(MalHeap *heap, MalGcBlock *block) {
    if (heap->cell_blocks[block->size_class] == block) {
        block->scan_word = 0;
        return;
    }
    if (block->on_partial) return;
    block->on_partial = 1;
    block->next_free = heap->cell_avail[block->size_class];
    heap->cell_avail[block->size_class] = block;
}

/* A major rebuilds the lists from its sweep; blocks it recycles must not stay linked. */
static void mal_gc_clear_cell_avail(MalHeap *heap) {
    for (usize size_class = 0; size_class < MAL_GC_NUM_SIZE_CLASSES; size_class++) {
        MalGcBlock *block = heap->cell_avail[size_class];
        heap->cell_avail[size_class] = nullptr;
        while (block != nullptr) {
            MalGcBlock *next = block->next_free;
            block->on_partial = 0;
            block->next_free = nullptr;
            block = next;
        }
    }
}

static void mal_gc_untrack_young_large(MalHeap *heap, MalGcLarge *rec) {
    if (rec->young_prev != nullptr) {
        rec->young_prev->young_next = rec->young_next;
    } else if (heap->young_large == rec) {
        heap->young_large = rec->young_next;
    }
    if (rec->young_next != nullptr) rec->young_next->young_prev = rec->young_prev;
    rec->young_next = nullptr;
    rec->young_prev = nullptr;
}

static void mal_gc_clear_young_large(MalHeap *heap) {
    MalGcLarge *rec = heap->young_large;
    heap->young_large = nullptr;
    while (rec != nullptr) {
        MalGcLarge *next = rec->young_next;
        rec->young_next = nullptr;
        rec->young_prev = nullptr;
        rec = next;
    }
}

/* Whether a dead cell owns storage by its type and current state. Block cells carry
 * the answer in their finalizable bit; large cells and the verifier ask here. */
static bool mal_heap_dead_cell_finalizes(const MalHeap *heap, const MalHeapHeader *cell) {
    if (mal_heap_finalizes_every_dead_cell(heap) || mal_heap_type_finalizes_at_birth(cell->type)) {
        return true;
    }
    switch (cell->type) {
        case MAL_HEAP_OBJECT:
        case MAL_HEAP_ARGUMENTS_OBJECT:
        case MAL_HEAP_FUNCTION_OBJECT:
        case MAL_HEAP_BOUND_FUNCTION_OBJECT:
        case MAL_HEAP_PRIMITIVE_WRAPPER_OBJECT:
        case MAL_HEAP_TYPED_ARRAY_OBJECT:
        case MAL_HEAP_DATA_VIEW_OBJECT:
        case MAL_HEAP_PROXY_OBJECT:
        case MAL_HEAP_DATE_OBJECT:
            return mal_object_finalizes((const MalObject *) cell);
        case MAL_HEAP_ARRAY_OBJECT:
            return mal_array_object_finalizes((const MalArrayObject *) cell);
        case MAL_HEAP_MAP_OBJECT: {
            const MalMapObject *map = (const MalMapObject *) cell;
            return mal_map_object_owns_storage(map) || mal_object_finalizes(&map->object);
        }
        case MAL_HEAP_SET_OBJECT: {
            const MalSetObject *set = (const MalSetObject *) cell;
            return set->entries != nullptr || mal_object_finalizes(&set->object);
        }
        case MAL_HEAP_STRING: {
            MalStringStorage storage = ((const MalString *) cell)->storage;
            return storage == MAL_STRING_STORAGE_OWNED ||
                storage == MAL_STRING_STORAGE_PREPARED_UTF8 ||
                storage == MAL_STRING_STORAGE_BUILDER;
        }
        case MAL_HEAP_ITERATOR_OBJECT: {
            const MalIteratorObject *iterator = (const MalIteratorObject *) cell;
            return iterator->collection_pinned || mal_object_finalizes(&iterator->object);
        }
        case MAL_HEAP_NATIVE_FUNCTION_OBJECT: {
            const MalNativeFunctionObject *function = (const MalNativeFunctionObject *) cell;
            return (function->slots != nullptr && !function->slots_inline) ||
                mal_object_finalizes(&function->object);
        }
        case MAL_HEAP_ARRAY_BUFFER_OBJECT: {
            const MalArrayBufferObject *buffer = (const MalArrayBufferObject *) cell;
            return mal_array_buffer_object_owns_storage(buffer) ||
                mal_object_finalizes(&buffer->object);
        }
        case MAL_HEAP_PROMISE_OBJECT: {
            const MalPromiseObject *promise = (const MalPromiseObject *) cell;
            return promise->reactions_head != nullptr || mal_object_finalizes(&promise->object);
        }
        case MAL_HEAP_GENERATOR_OBJECT: {
            const MalGeneratorObject *generator = (const MalGeneratorObject *) cell;
            bool suspended = generator->activation.state == MAL_GENERATOR_SUSPENDED_START ||
                generator->activation.state == MAL_GENERATOR_SUSPENDED_YIELD;
            return (suspended && mal_generator_owns_frame_buffers(generator)) ||
                (generator->activation.is_async_generator && generator->activation.async_data->queue_head != nullptr) ||
                mal_object_finalizes(&generator->object);
        }
        case MAL_HEAP_ASYNC_FUNCTION_STATE: {
            const MalAsyncFunctionState *state = (const MalAsyncFunctionState *) cell;
            return (state->activation.state == MAL_GENERATOR_SUSPENDED_START ||
                    state->activation.state == MAL_GENERATOR_SUSPENDED_YIELD) &&
                ((state->activation.frame.registers != nullptr && state->activation.frame.registers != state->registers) ||
                 state->activation.frame.arguments != nullptr);
        }
        default:
            return false;
    }
}

static void mal_gc_unlink_large(MalGcLarge **head, MalGcLarge *rec) {
    if (rec->prev != nullptr) rec->prev->next = rec->next;
    else *head = rec->next;
    if (rec->next != nullptr) rec->next->prev = rec->prev;
}

static bool mal_gc_sweep_large(MalHeap *heap, MalGcLarge *rec, MalHeapFinalizeFn finalize, bool major) {
    MalHeapHeader *header = (MalHeapHeader *) ((u8 *) rec + mal_gc_large_data_offset());
    bool live = major ? mal_heap_mark_is_current(header->mark, heap->mark_color)
        : mal_heap_mark_is_old(header->mark);
    if (live) {
        if (major) header->mark |= MAL_MARK_OLD;
        rec->accounted = 1;
        return true;
    }
    mal_gc_untrack_young_large(heap, rec);
    mal_gc_unlink_large(&heap->large, rec);
    if (mal_heap_dead_cell_finalizes(heap, header)) finalize(header);
    if (heap->current_usage.managed_owned_bytes < rec->size ||
        heap->current_usage.managed_large_bytes < rec->size) abort();
    heap->current_usage.managed_owned_bytes -= rec->size;
    heap->current_usage.managed_large_bytes -= rec->size;
    mal_gc_process_release(mal_gc_large_data_offset() + rec->size);
    free(rec);
    return false;
}

/* A black cell behind the sweep cursor needs immediate survivor accounting. */
static inline void mal_gc_count_black(MalHeap *heap, MalGcBlock *block, u8 kind, usize size) {
    if (kind == MAL_GC_BLOCK_CELL && heap->black_alloc) {
        heap->black_alloc_bytes += size;
        if (block != nullptr && heap->sweeping && block->sweep_epoch == heap->sweep_epoch) {
            heap->sweep_live_bytes += size;
            block->live++;
        }
    }
}

static void *mal_gc_alloc_large(MalHeap *heap, usize size, u8 kind) {
    usize offset = mal_gc_large_data_offset();
    if (size > SIZE_MAX - offset) return nullptr;
    MalGcLarge *rec = malloc(offset + size);
    if (rec == nullptr) {
        return nullptr;
    }
    if (kind == MAL_GC_BLOCK_CELL) memset((u8 *) rec + offset, 0, size);
    rec->size = size;
    rec->kind = kind;
    rec->accounted = 0;
    rec->finalized = 0;
    rec->prev = nullptr;
    rec->young_next = nullptr;
    rec->young_prev = nullptr;
    MalGcLarge **head = kind == MAL_GC_BLOCK_CELL ? &heap->large : &heap->raw_large;
    rec->next = *head;
    if (*head != nullptr) (*head)->prev = rec;
    *head = rec;
    if (kind == MAL_GC_BLOCK_CELL) {
        rec->young_next = heap->young_large;
        if (heap->young_large != nullptr) heap->young_large->young_prev = rec;
        heap->young_large = rec;
        if (heap->sweeping) {
            heap->sweep_live_bytes += size;
            rec->accounted = 1;
        }
    }
    heap->bytes_allocated += size;
    if (kind == MAL_GC_BLOCK_CELL) {
        heap->current_usage.managed_owned_bytes += size;
        heap->current_usage.managed_large_bytes += size;
    } else {
        heap->current_usage.raw_owned_bytes += size;
    }
    mal_gc_process_charge(offset + size);
    mal_gc_count_black(heap, nullptr, kind, size);
    mal_heap_maybe_trigger_gc(heap);
    return (u8 *) rec + offset;
}

static_assert(MAL_GC_CURSOR_ADDRESS_TAG > MAKS_PTR &&
    (MAL_GC_CURSOR_ADDRESS_TAG | MAKS_PTR) < MAL_VALUE_STRING, "conservative cursor address tag");

/* Charge and enroll one word of free cells, then hand them to the class cursor.
 * Accounting that depends on the collector's state is settled here and undone for
 * unused cells by mal_heap_retire_cursors, which runs before that state changes. */
static void mal_gc_claim_word(MalHeap *heap, MalGcBlock *block, usize word, u64 bits) {
    block->free_cells[word] = 0;
    u32 cell_size = block->cell_size;
    u32 count = (u32) __builtin_popcountll(bits);
    usize bytes = (usize) count * cell_size;
    if (!heap->black_alloc) {
        block->young_cells[word] |= bits;
        block->young_count += count;
        if (!block->on_young) {
            block->on_young = 1;
            block->next_young = heap->young_blocks;
            heap->young_blocks = block;
        }
    } else {
        heap->black_alloc_bytes += bytes;
        if (heap->sweeping && block->sweep_epoch == heap->sweep_epoch) {
            heap->sweep_live_bytes += bytes;
            block->live += count;
        }
    }
    heap->bytes_allocated += bytes;
    heap->current_usage.managed_owned_bytes += bytes;
    u64 address = (uptr) block + MAL_GC_CELL_DATA_OFFSET + word * 64 * cell_size;
    heap->cell_cursors[block->size_class] = (MalHeapCellCursor) {
        .bits = bits, .block = block, .tagged_word_address = address | MAL_GC_CURSOR_ADDRESS_TAG,
    };
    mal_heap_maybe_trigger_gc(heap);
}

static inline usize mal_gc_cursor_word(const MalHeapCellCursor *cursor) {
    usize offset = cursor->tagged_word_address & (MAL_GC_BLOCK_SIZE - 1);
    return mal_heap_block_cell_index(cursor->block, offset) / 64;
}

/* Give `rest`, some of the cells at a class cursor, back to their block. */
static void mal_gc_return_cells(MalHeap *heap, MalHeapCellCursor *cursor, u64 rest) {
    cursor->bits &= ~rest;
    MalGcBlock *block = cursor->block;
    usize word = mal_gc_cursor_word(cursor);
    u32 count = (u32) __builtin_popcountll(rest);
    usize bytes = (usize) count * block->cell_size;
    block->free_cells[word] |= rest;
    block->finalizable[word] &= ~rest;
    if (!heap->black_alloc) {
        block->young_cells[word] &= ~rest;
        block->young_count -= count;
    } else {
        heap->black_alloc_bytes -= bytes;
        if (heap->sweeping && block->sweep_epoch == heap->sweep_epoch) {
            heap->sweep_live_bytes -= bytes;
            block->live -= count;
        }
    }
    // `bytes_allocated` stays monotonic; the unused claim only advances the trigger.
    heap->current_usage.managed_owned_bytes -= bytes;
    if (block->scan_word > word) block->scan_word = (u8) word;
}

void mal_heap_retire_cursors(MalHeap *heap) {
    for (usize size_class = 0; size_class < MAL_GC_NUM_SIZE_CLASSES; size_class++) {
        MalHeapCellCursor *cursor = &heap->cell_cursors[size_class];
        if (cursor->bits != 0) mal_gc_return_cells(heap, cursor, cursor->bits);
    }
}

static bool mal_gc_refill_cells(MalHeap *heap, u32 size_class) {
    // Deferred finalization advances at safepoints in step with allocation.
    if (heap->deferred_blocks != nullptr) mal_isolate_request_poll(mal_isolate_locals());
    MalGcBlock *block = heap->cell_blocks[size_class];
    for (;;) {
        if (block != nullptr) {
            for (usize word = block->scan_word; word < block->word_count; word++) {
                u64 bits = block->free_cells[word];
                if (bits != 0) {
                    block->scan_word = (u8) (word + 1);
                    mal_gc_claim_word(heap, block, word, bits);
                    return true;
                }
            }
            block->scan_word = block->word_count;
        }
        // A warm block of this class keeps young allocations together without
        // repurposing storage that another size class can still use.
        const MalGcBlock *recycled = heap->free_blocks;
        bool warm_same_class = recycled != nullptr && recycled->recycled == MAL_GC_RECYCLED_WARM &&
            recycled->kind == MAL_GC_BLOCK_CELL && recycled->size_class == size_class;
        block = heap->cell_avail[size_class];
        // A block deferred while listed rejoins the list once its owners are finalized.
        while (block != nullptr && block->deferred) {
            heap->cell_avail[size_class] = block->next_free;
            block->next_free = nullptr;
            block->on_partial = 0;
            block = heap->cell_avail[size_class];
        }
        if (block != nullptr && !warm_same_class) {
            heap->cell_avail[size_class] = block->next_free;
            block->next_free = nullptr;
            block->on_partial = 0;
            block->scan_word = 0;
        } else {
            block = mal_gc_new_block(heap, (u16) size_class, MAL_GC_BLOCK_CELL);
            if (block == nullptr) return false;
        }
        heap->cell_blocks[size_class] = block;
    }
}

void mal_heap_offer_cells(MalHeap *heap) {
    for (u32 size_class = 0; size_class < MAL_GC_NUM_SIZE_CLASSES; size_class++) {
        MalHeapCellCursor *cursor = &heap->cell_cursors[size_class];
        if (heap->cell_blocks[size_class] == nullptr) continue; // nothing allocates such cells
        // Without memory for more, the next allocation of the class is the one to say so.
        if (cursor->bits == 0 && !mal_gc_refill_cells(heap, size_class)) continue;
        u64 others = cursor->bits & (cursor->bits - 1);
        if (others != 0) mal_gc_return_cells(heap, cursor, others);
    }
}

/* A managed cell with an initialized header and zeroed payload, or nullptr when memory
 * is exhausted. */
static MalHeapHeader *mal_gc_alloc_cell(MalHeap *heap, usize size, MalHeapType type) {
    if (size == 0) size = 1;
    if (size > MAL_GC_LARGE_THRESHOLD) {
        MalHeapHeader *cell = mal_gc_alloc_large(heap, size, MAL_GC_BLOCK_CELL);
        if (cell == nullptr) return nullptr;
        mal_heap_header_init(cell, type, MAL_HEAP_STORAGE_DYNAMIC, heap->alloc_mark, heap->layout_readers);
#if MAL_OPERATION_ASSERTIONS
        mal_heap_cell_stamp_allocation(cell);
#endif
        return cell;
    }
    u32 size_class = mal_heap_size_class(size);
    MalHeapCellCursor *cursor = &heap->cell_cursors[size_class];
    if (cursor->bits == 0 && !mal_gc_refill_cells(heap, size_class)) return nullptr;
    u64 bits = cursor->bits;
    cursor->bits = bits & (bits - 1);
    u32 cell_size = g_class_cell_size[size_class];
    MalHeapHeader *cell = mal_heap_cursor_cell(cursor, (usize) __builtin_ctzll(bits) * cell_size);
    mal_heap_cell_init(heap, cell, type, cell_size, true);
    return cell;
}

/* RAW cells carry their free link at offset 0; both lists are empty until something is
 * reclaimed, so an uncollected run is still pure bump allocation. */
static inline __attribute__((always_inline)) void *mal_gc_alloc_raw_in_class(
    MalHeap *heap, u16 size_class
) {
    if (heap->raw_partial[size_class] != nullptr) {
        MalGcBlock *partial = heap->raw_partial[size_class];
        void *cell = partial->free_list;
        partial->free_list = *(void **) cell;
        partial->live++;
        if (partial->free_list == nullptr) {
            mal_gc_raw_partial_unlink(heap, partial);
        }
        heap->bytes_allocated += g_class_cell_size[size_class];
        heap->current_usage.raw_owned_bytes += g_class_cell_size[size_class];
        mal_heap_maybe_trigger_gc(heap);
        return cell;
    }

    MalGcBlock *block = heap->raw_blocks[size_class];
    if (block == nullptr || block->bump + block->cell_size > block->limit) return nullptr;

    void *cell = block->bump;
    block->bump += block->cell_size;
    block->live++; // per-block live count drives empty-block reclamation
    heap->bytes_allocated += block->cell_size;
    heap->current_usage.raw_owned_bytes += block->cell_size;
    mal_heap_maybe_trigger_gc(heap);
    return cell;
}

static __attribute__((noinline)) void *mal_gc_alloc_raw_slow(MalHeap *heap, usize size) {
    if (size == 0) {
        size = 1;
    }
    if (size > MAL_GC_LARGE_THRESHOLD) {
        return mal_gc_alloc_large(heap, size, MAL_GC_BLOCK_RAW);
    }
    u16 size_class = (u16) mal_heap_size_class(size);
    void *cell = mal_gc_alloc_raw_in_class(heap, size_class);
    if (cell != nullptr) return cell;
    MalGcBlock *block = mal_gc_new_block(heap, size_class, MAL_GC_BLOCK_RAW);
    if (block == nullptr) return nullptr;
    heap->raw_blocks[size_class] = block;
    return mal_gc_alloc_raw_in_class(heap, size_class);
}

/* Reclaimed cells and the current block's bump serve nearly every RAW allocation
 * without a call; block refills and large buffers go out of line. */
static inline __attribute__((always_inline)) void *mal_gc_alloc_raw(MalHeap *heap, usize size) {
    if (size - 1 < MAL_GC_LARGE_THRESHOLD) {
        void *cell = mal_gc_alloc_raw_in_class(heap, (u16) mal_heap_size_class(size));
        if (cell != nullptr) return cell;
    }
    return mal_gc_alloc_raw_slow(heap, size);
}

void mal_heap_init(MalHeap *heap, usize capacity) {
    (void) capacity; // the block allocator sizes itself; capacity is now advisory
    mal_gc_ensure_tables();
    heap->chunks = nullptr;
    heap->raw_lookup_chunk = nullptr;
    heap->chunk_index = nullptr;
    heap->chunk_bases = nullptr;
    heap->chunk_count = 0;
    heap->chunk_capacity = 0;
    heap->large = nullptr;
    heap->raw_large = nullptr;
    heap->young_large = nullptr;
    heap->mark_color = 0;
    heap->black_alloc = false;
    heap->alloc_mark = 0;
    heap->black_alloc_bytes = 0;
    memset(heap->cell_cursors, 0, sizeof(heap->cell_cursors));
    memset(heap->cell_blocks, 0, sizeof(heap->cell_blocks));
    memset(heap->raw_blocks, 0, sizeof(heap->raw_blocks));
    memset(heap->cell_avail, 0, sizeof(heap->cell_avail));
    memset(heap->raw_partial, 0, sizeof(heap->raw_partial));
    heap->free_blocks = nullptr;
    heap->keeps_free_pages = false;
    heap->young_blocks = nullptr;
    heap->deferred_blocks = nullptr;
    heap->deferred_cells = 0;
    heap->bytes_allocated = 0;
    heap->current_usage = (MalHeapCurrentUsage) {0};
    heap->next_gc_at = (usize) -1;
    heap->next_backing_store_gc_at = SIZE_MAX;
    heap->max_heap_bytes = 0;
    heap->heap_limit_exceeded = false;
    heap->poison_on_free = false;
    heap->finalize_every_dead_cell = true;
    heap->concurrent_objects = false;
    heap->layout_readers = false;
    heap->layout_epoch = 0;
    heap->retired_raw = nullptr;
    heap->retired_raw_count = 0;
    heap->retired_raw_capacity = 0;
    heap->retired_raw_bytes = 0;
    heap->live_bytes = 0;
    heap->gc_stats = false;
    heap->minor_cells_inspected = 0;
    heap->minor_blocks_inspected = 0;
    heap->deferred_blocks_swept = 0;
    mal_shape_heap_init(heap);
    heap->native_function_length_key = nullptr;
    heap->native_function_name_key = nullptr;
    memset(heap->function_metadata_shapes, 0, sizeof(heap->function_metadata_shapes));
    memset(heap->for_in_silent_prototypes, 0, sizeof(heap->for_in_silent_prototypes));
    memset(heap->constructor_prototype_shapes, 0, sizeof(heap->constructor_prototype_shapes));
    memset(heap->constructor_prototype_rows, 0, sizeof(heap->constructor_prototype_rows));
    memset(heap->has_instance_free_tables, 0, sizeof(heap->has_instance_free_tables));
    memset(heap->has_instance_rows, 0, sizeof(heap->has_instance_rows));
    memset(heap->json_plain_shapes, 0, sizeof(heap->json_plain_shapes));
    memset(heap->json_plain_prototypes, 0, sizeof(heap->json_plain_prototypes));
    heap->json_plain_prototype_next = 0;
    heap->constructor_prototype_shape_next = 0;
    heap->constructor_prototype_row_next = 0;
    heap->has_instance_free_next = 0;
    heap->has_instance_row_next = 0;
    do {
        heap->identity = atomic_fetch_add(&g_next_heap_identity, 1);
    } while (heap->identity == 0);
    heap->epoch = 0;
	heap->cells_watched = false;
	mal_heap_set_fail_next_cell(heap, false);
#if MAL_PERF_STATS
    heap->fail_next_raw_allocation = false;
    heap->fail_next_chunk_allocation = false;
#endif
    heap->sweep_chunk = nullptr;
    heap->sweep_block = 0;
    heap->sweep_large = nullptr;
    heap->sweep_live_bytes = 0;
    heap->sweep_epoch = 0;
    heap->sweeping = false;
#if MAL_REALMS
    // Set once the VM creates its initial realm (mal_realm_switch). Null until then,
    // and no function object is allocated before that point.
    heap->current_realm = nullptr;
#endif
}

void mal_heap_free(MalHeap *heap) {
    mal_shape_heap_free(heap);
    // Retired RAW buffers live in the chunks and the large list released below.
    free(heap->retired_raw);
    heap->retired_raw = nullptr;
    heap->retired_raw_count = 0;
    heap->retired_raw_capacity = 0;
    heap->retired_raw_bytes = 0;
    MalGcChunk *chunk = heap->chunks;
    while (chunk != nullptr) {
        MalGcChunk *next = chunk->next;
        __lsan_unregister_root_region(chunk->base, MAL_GC_CHUNK_SIZE);
        munmap(chunk->mmap_base, chunk->mmap_size);
        mal_gc_process_release(chunk->mmap_size);
        free(chunk);
        chunk = next;
    }
    free(heap->chunk_index);
    free(heap->chunk_bases);
    MalGcLarge *large = heap->large;
    while (large != nullptr) {
        MalGcLarge *next = large->next;
        mal_gc_process_release(mal_gc_large_data_offset() + large->size);
        free(large);
        large = next;
    }
    large = heap->raw_large;
    while (large != nullptr) {
        MalGcLarge *next = large->next;
        mal_gc_process_release(mal_gc_large_data_offset() + large->size);
        free(large);
        large = next;
    }
    heap->chunks = nullptr;
    heap->raw_lookup_chunk = nullptr;
    heap->chunk_index = nullptr;
    heap->chunk_bases = nullptr;
    heap->chunk_count = 0;
    heap->chunk_capacity = 0;
    heap->large = nullptr;
    heap->raw_large = nullptr;
    heap->young_large = nullptr;
    heap->sweep_large = nullptr;
    memset(heap->cell_cursors, 0, sizeof(heap->cell_cursors));
    memset(heap->cell_blocks, 0, sizeof(heap->cell_blocks));
    memset(heap->raw_blocks, 0, sizeof(heap->raw_blocks));
    memset(heap->cell_avail, 0, sizeof(heap->cell_avail));
    memset(heap->raw_partial, 0, sizeof(heap->raw_partial));
    heap->free_blocks = nullptr; // the blocks themselves are freed via the chunks above
    heap->young_blocks = nullptr;
    heap->deferred_blocks = nullptr;
    heap->deferred_cells = 0;
    heap->bytes_allocated = 0;
    heap->current_usage = (MalHeapCurrentUsage) {0};
    heap->next_gc_at = (usize) -1;
    heap->next_backing_store_gc_at = SIZE_MAX;
    heap->max_heap_bytes = 0;
    heap->heap_limit_exceeded = false;
    heap->poison_on_free = false;
    heap->finalize_every_dead_cell = true;
    heap->live_bytes = 0;
    heap->gc_stats = false;
    heap->minor_cells_inspected = 0;
    heap->minor_blocks_inspected = 0;
    heap->deferred_blocks_swept = 0;
}

MalHeapUsage mal_heap_usage(const MalHeap *heap) {
    MalHeapUsage usage = {0};
    for (const MalGcChunk *chunk = heap->chunks; chunk != nullptr; chunk = chunk->next) {
        usage.chunk_mapped_bytes += chunk->mmap_size;
        usage.unclaimed_chunk_bytes +=
            (chunk->block_count - chunk->next_block) * MAL_GC_BLOCK_SIZE;
        usage.decommitted_block_bytes +=
            (usize) __builtin_popcountll(chunk->decommitted) * MAL_GC_BLOCK_SIZE;
        for (usize index = 0; index < chunk->next_block; ++index) {
            if (mal_gc_chunk_block_decommitted(chunk, index)) continue;
            const MalGcBlock *block =
                (const MalGcBlock *) ((const u8 *) chunk->base + index * MAL_GC_BLOCK_SIZE);
            if (block->recycled) continue;
            if (block->kind == MAL_GC_BLOCK_RAW) {
                usize occupied = (usize) block->live * block->cell_size;
                usize handed_out =
                    (usize) (block->bump - ((const u8 *) block + MAL_GC_CELL_DATA_OFFSET));
                if (occupied > handed_out) abort();
                usage.raw_owned_bytes += occupied;
                usage.raw_free_cell_bytes += handed_out - occupied;
            } else {
                for (usize word = 0; word < block->word_count; word++) {
                    usize allocated =
                        (usize) __builtin_popcountll(mal_gc_valid_cells(block, word) & ~block->free_cells[word]);
                    usize free = (usize) __builtin_popcountll(block->free_cells[word]);
                    usage.managed_owned_bytes += allocated * block->cell_size;
                    usage.managed_free_cell_bytes += free * block->cell_size;
                }
            }
        }
    }
    for (const MalGcLarge *large = heap->raw_large; large != nullptr; large = large->next) {
        usage.raw_owned_bytes += large->size;
    }
    for (const MalGcLarge *large = heap->large; large != nullptr; large = large->next) {
        usage.managed_owned_bytes += large->size;
        usage.managed_large_bytes += large->size;
    }
    for (usize size_class = 0; size_class < MAL_GC_NUM_SIZE_CLASSES; ++size_class) {
        // Claimed cells are out of the bitmap but not yet handed out.
        usize claimed = (usize) __builtin_popcountll(heap->cell_cursors[size_class].bits) *
            g_class_cell_size[size_class];
        usage.managed_owned_bytes -= claimed;
        usage.managed_free_cell_bytes += claimed;
        const MalGcBlock *raw_block = heap->raw_blocks[size_class];
        if (raw_block != nullptr) {
            if (raw_block->live == 0) usage.raw_warm_block_bytes += MAL_GC_BLOCK_SIZE;
            usage.bump_free_bytes +=
                (usize) (raw_block->limit - raw_block->bump) / raw_block->cell_size *
                raw_block->cell_size;
        }
    }
    for (const MalGcBlock *block = heap->free_blocks; block != nullptr;
        block = block->next_free) {
        usage.recycled_block_bytes += MAL_GC_BLOCK_SIZE;
    }
    return usage;
}

void mal_heap_census(const MalHeap *heap, MalHeapCensus *census) {
    memset(census, 0, sizeof(*census));
    memcpy(census->class_cell_size, g_class_cell_size, sizeof(census->class_cell_size));
    for (const MalGcChunk *chunk = heap->chunks; chunk != nullptr; chunk = chunk->next) {
        for (usize index = 0; index < chunk->next_block; ++index) {
            if (mal_gc_chunk_block_decommitted(chunk, index)) continue;
            const MalGcBlock *block =
                (const MalGcBlock *) ((const u8 *) chunk->base + index * MAL_GC_BLOCK_SIZE);
            if (block->recycled) continue;
            if (block->kind == MAL_GC_BLOCK_RAW) {
                census->raw_count[block->size_class] += block->live;
                census->raw_bytes[block->size_class] += (u64) block->live * block->cell_size;
                continue;
            }
            // A class cursor holds cells claimed from the bitmap but not handed out.
            const MalHeapCellCursor *cursor = &heap->cell_cursors[block->size_class];
            usize cursor_word = cursor->block == block
                ? mal_gc_cursor_word(cursor) : block->word_count;
            census->class_blocks[block->size_class]++;
            for (usize word = 0; word < block->word_count; word++) {
                u64 allocated = mal_gc_valid_cells(block, word) & ~block->free_cells[word];
                if (word == cursor_word) allocated &= ~cursor->bits;
                census->class_free_cells[block->size_class] +=
                    (u64) __builtin_popcountll(mal_gc_valid_cells(block, word) & ~allocated);
                for (u64 rest = allocated; rest != 0; rest &= rest - 1) {
                    const MalHeapHeader *cell =
                        mal_heap_block_cell(block, word * 64 + (usize) __builtin_ctzll(rest));
                    census->cells[cell->type][block->size_class]++;
                }
            }
        }
    }
    for (const MalGcLarge *large = heap->large; large != nullptr; large = large->next) {
        const MalHeapHeader *cell =
            (const MalHeapHeader *) ((const u8 *) large + mal_gc_large_data_offset());
        census->cells[cell->type][MAL_GC_NUM_SIZE_CLASSES]++;
        census->large_bytes[cell->type] += large->size;
    }
    for (const MalGcLarge *large = heap->raw_large; large != nullptr; large = large->next) {
        census->raw_count[MAL_GC_NUM_SIZE_CLASSES]++;
        census->raw_bytes[MAL_GC_NUM_SIZE_CLASSES] += large->size;
    }
}

MalHeapCurrentUsage mal_heap_current_usage(const MalHeap *heap) {
    MalHeapCurrentUsage usage = heap->current_usage;
    // Claims charge whole bitmap words; cells still in a cursor are not handed out.
    for (usize size_class = 0; size_class < MAL_GC_NUM_SIZE_CLASSES; size_class++) {
        usage.managed_owned_bytes -= (usize) __builtin_popcountll(heap->cell_cursors[size_class].bits) *
            g_class_cell_size[size_class];
    }
    return usage;
}

static void mal_heap_backing_store_acquire(MalHeap *heap, usize *counter, usize bytes) {
    if (bytes > SIZE_MAX - mal_heap_backing_store_bytes(heap)) abort();
    *counter += bytes;
    if (mal_heap_backing_store_bytes(heap) >= heap->next_backing_store_gc_at || mal_heap_over_limit(heap))
        mal_isolate_request_poll(mal_isolate_locals());
}

static void mal_heap_backing_store_release(usize *counter, usize bytes) {
    if (bytes > *counter) abort();
    *counter -= bytes;
}

void mal_heap_array_buffer_acquire(MalHeap *heap, usize bytes) {
    mal_heap_backing_store_acquire(heap, &heap->current_usage.array_buffer_bytes, bytes);
}

void mal_heap_array_buffer_release(MalHeap *heap, usize bytes) {
    mal_heap_backing_store_release(&heap->current_usage.array_buffer_bytes, bytes);
}

void mal_heap_code_acquire(MalHeap *heap, usize bytes) {
    mal_heap_backing_store_acquire(heap, &heap->current_usage.code_bytes, bytes);
}

void mal_heap_code_release(MalHeap *heap, usize bytes) {
    mal_heap_backing_store_release(&heap->current_usage.code_bytes, bytes);
}

static void mal_heap_update_alloc_mark(MalHeap *heap) {
    heap->alloc_mark = heap->mark_color | (heap->black_alloc ? MAL_MARK_OLD : 0);
    mal_heap_update_fresh_mark(heap);
}

void mal_heap_begin_major(MalHeap *heap) {
    mal_heap_retire_cursors(heap);
    heap->mark_color ^= MAL_MARK_COLOR;
    mal_heap_update_alloc_mark(heap);
}

void mal_heap_set_black_alloc(MalHeap *heap, bool black_alloc) {
    mal_heap_retire_cursors(heap);
    heap->black_alloc = black_alloc;
    mal_heap_update_alloc_mark(heap);
}

MalHeapType mal_heap_header_type(const MalHeapHeader *header) {
    return header->type;
}

#if MAL_PROFILE
static MalProfileAllocationFamily mal_profile_family_for_heap_type(MalHeapType type) {
    switch (type) {
        case MAL_HEAP_STRING:
            return MAL_PROFILE_ALLOCATION_FAMILY_STRING;
        case MAL_HEAP_FUNCTION_OBJECT:
        case MAL_HEAP_NATIVE_FUNCTION_OBJECT:
        case MAL_HEAP_BOUND_FUNCTION_OBJECT:
            return MAL_PROFILE_ALLOCATION_FAMILY_FUNCTION;
        case MAL_HEAP_ARRAY_OBJECT:
            return MAL_PROFILE_ALLOCATION_FAMILY_ARRAY;
        case MAL_HEAP_MAP_OBJECT:
        case MAL_HEAP_SET_OBJECT:
        case MAL_HEAP_WEAK_MAP_OBJECT:
        case MAL_HEAP_WEAK_SET_OBJECT:
            return MAL_PROFILE_ALLOCATION_FAMILY_COLLECTION;
        case MAL_HEAP_ARRAY_BUFFER_OBJECT:
        case MAL_HEAP_TYPED_ARRAY_OBJECT:
        case MAL_HEAP_DATA_VIEW_OBJECT:
            return MAL_PROFILE_ALLOCATION_FAMILY_BUFFER;
        case MAL_HEAP_PROMISE_OBJECT:
        case MAL_HEAP_PROMISE_COMBINATOR_STATE:
        case MAL_HEAP_ASYNC_FUNCTION_STATE:
            return MAL_PROFILE_ALLOCATION_FAMILY_PROMISE;
        case MAL_HEAP_ITERATOR_OBJECT:
        case MAL_HEAP_STRING_CURSOR:
        case MAL_HEAP_GENERATOR_OBJECT:
        case MAL_HEAP_ITERATOR_HELPER_OBJECT:
        case MAL_HEAP_REGEXP_STRING_ITERATOR_OBJECT:
            return MAL_PROFILE_ALLOCATION_FAMILY_ITERATOR;
        case MAL_HEAP_REGEXP_OBJECT:
            return MAL_PROFILE_ALLOCATION_FAMILY_REGEXP;
        case MAL_HEAP_ENV:
        case MAL_HEAP_SHAPE:
            return MAL_PROFILE_ALLOCATION_FAMILY_METADATA;
        case MAL_HEAP_RESPONSE_OBJECT:
        case MAL_HEAP_REQUEST_OBJECT:
        case MAL_HEAP_HEADERS_OBJECT:
        case MAL_HEAP_HEADERS_ITERATOR_OBJECT:
        case MAL_HEAP_BLOB_OBJECT:
        case MAL_HEAP_FORM_DATA_OBJECT:
        case MAL_HEAP_FORM_DATA_ITERATOR_OBJECT:
        case MAL_HEAP_URL_PATTERN_OBJECT:
        case MAL_HEAP_URL_OBJECT:
        case MAL_HEAP_URL_SEARCH_PARAMS_OBJECT:
        case MAL_HEAP_URL_SEARCH_PARAMS_ITERATOR_OBJECT:
        case MAL_HEAP_EVENT_TARGET_OBJECT:
        case MAL_HEAP_READABLE_STREAM_OBJECT:
        case MAL_HEAP_NODE_ZLIB_OBJECT:
        case MAL_HEAP_NODE_CRYPTO_KEY_OBJECT:
        case MAL_HEAP_NODE_STREAM_STATE_OBJECT:
        case MAL_HEAP_NODE_SQLITE_DATABASE_OBJECT:
        case MAL_HEAP_NODE_SQLITE_STATEMENT_OBJECT:
        case MAL_HEAP_NODE_SQLITE_ITERATOR_OBJECT:
        case MAL_HEAP_NODE_SQLITE_SESSION_OBJECT:
        case MAL_HEAP_NODE_SQLITE_TAG_STORE_OBJECT:
        case MAL_HEAP_NODE_FS_FILE_HANDLE_OBJECT:
        case MAL_HEAP_NODE_FS_DIR_OBJECT:
        case MAL_HEAP_FFI_HANDLE_OBJECT:
        case MAL_HEAP_ASYNC_CONTEXT:
        case MAL_HEAP_ASYNC_LOCAL_STORAGE_STATE:
        case MAL_HEAP_ASYNC_RESOURCE_STATE:
        case MAL_HEAP_ASYNC_RUN_SCOPE_STATE:
            return MAL_PROFILE_ALLOCATION_FAMILY_HOST;
        default:
            return MAL_PROFILE_ALLOCATION_FAMILY_OBJECT;
    }
}

#define mal_heap_profile_allocation mal_profile_allocation
#else
#define mal_heap_profile_allocation(...) ((void) 0)
#endif

void *mal_heap_try_alloc_slow(MalHeap *heap, usize alloc_size, MalHeapType type) {
    if (heap->fail_next_cell_allocation) {
        mal_heap_set_fail_next_cell(heap, false);
        return nullptr;
    }
    MalHeapHeader *cell = mal_gc_alloc_cell(heap, alloc_size, type);
    if (cell != nullptr) {
        mal_heap_profile_allocation(
            heap, alloc_size, mal_heap_allocation_charge(alloc_size),
            MAL_PROFILE_ALLOCATION_MANAGED_CELL, mal_profile_family_for_heap_type(type),
            (u8) type);
    }
    return cell;
}

void *mal_heap_alloc_slow(MalHeap *heap, usize alloc_size, MalHeapType type) {
    MalHeapHeader *cell = mal_gc_alloc_cell(heap, alloc_size, type);
    if (cell == nullptr) abort();
    mal_heap_profile_allocation(
        heap, alloc_size, mal_heap_allocation_charge(alloc_size),
        MAL_PROFILE_ALLOCATION_MANAGED_CELL, mal_profile_family_for_heap_type(type),
        (u8) type);
    return cell;
}

void *mal_heap_alloc_raw(MalHeap *heap, usize alloc_size) {
    return mal_heap_alloc_raw_profiled(
        heap, alloc_size, MAL_PROFILE_ALLOCATION_FAMILY_UNKNOWN);
}

void *mal_heap_alloc_raw_profiled(MalHeap *heap, usize alloc_size, u8 profile_family) {
    void *ptr = mal_gc_alloc_raw(heap, alloc_size);
    if (ptr == nullptr) abort();
    mal_heap_profile_allocation(
        heap, alloc_size, mal_heap_allocation_charge(alloc_size),
        MAL_PROFILE_ALLOCATION_RAW_PAYLOAD,
        (MalProfileAllocationFamily) profile_family, MAL_PROFILE_OBJECT_TYPE_NONE);
    return ptr;
}

void *mal_heap_try_alloc_raw(MalHeap *heap, usize alloc_size) {
    return mal_heap_try_alloc_raw_profiled(
        heap, alloc_size, MAL_PROFILE_ALLOCATION_FAMILY_UNKNOWN);
}

void *mal_heap_try_alloc_raw_profiled(MalHeap *heap, usize alloc_size, u8 profile_family) {
#if MAL_PERF_STATS
    if (heap->fail_next_raw_allocation) {
        heap->fail_next_raw_allocation = false;
        return nullptr;
    }
#endif
    void *ptr = mal_gc_alloc_raw(heap, alloc_size);
    if (ptr != nullptr) {
        mal_heap_profile_allocation(
            heap, alloc_size, mal_heap_allocation_charge(alloc_size),
            MAL_PROFILE_ALLOCATION_RAW_PAYLOAD,
            (MalProfileAllocationFamily) profile_family, MAL_PROFILE_OBJECT_TYPE_NONE);
    }
    return ptr;
}

static inline bool mal_gc_ptr_in_chunk(const MalGcChunk *chunk, const void *ptr) {
    uptr address = (uptr) ptr;
    uptr base = (uptr) chunk->base;
    return address >= base && address - base < MAL_GC_CHUNK_SIZE;
}

static bool mal_gc_ptr_in_chunks(MalHeap *heap, const void *ptr) {
    if (heap->raw_lookup_chunk != nullptr && mal_gc_ptr_in_chunk(heap->raw_lookup_chunk, ptr)) {
        return true;
    }
    uptr address = (uptr) ptr;
    usize low = 0;
    usize high = heap->chunk_count;
    while (low < high) {
        usize middle = low + (high - low) / 2;
        if (heap->chunk_bases[middle] <= address) {
            low = middle + 1;
        } else {
            high = middle;
        }
    }
    if (low > 0 && address - heap->chunk_bases[low - 1] < MAL_GC_CHUNK_SIZE) {
        heap->raw_lookup_chunk = heap->chunk_index[low - 1];
        return true;
    }
    return false;
}

/* OS page size, cached. madvise ranges must be page-aligned. */
static usize mal_gc_page_size(void) {
    static usize cached = 0;
    if (cached == 0) {
        long ps = sysconf(_SC_PAGESIZE);
        cached = ps > 0 ? (usize) ps : 4096u;
    }
    return cached;
}

#ifdef MADV_FREE
#define MAL_GC_MADV_DISCARD MADV_FREE
#else
#define MAL_GC_MADV_DISCARD MADV_DONTNEED
#endif

static int mal_gc_advise_block_payload(MalGcBlock *block, int advice) {
    usize page = mal_gc_page_size();
    uptr start = ((uptr) block + MAL_GC_CELL_DATA_OFFSET + (page - 1)) & ~(uptr) (page - 1);
    uptr end = (uptr) block + MAL_GC_BLOCK_SIZE;
    return end > start ? madvise((void *) start, (usize) (end - start), advice) : 0;
}

/*
 * Put an empty block on the free list with its pages kept. Blocks empty and refill
 * many times between majors when short-lived buffers cycle through a size class, and
 * returning their pages each time cost a pair of syscalls per block;
 * mal_gc_age_free_blocks returns those that nothing takes.
 */
static void mal_gc_recycle_block(MalHeap *heap, MalGcBlock *block) {
    block->bump = (u8 *) block + MAL_GC_CELL_DATA_OFFSET;
    block->free_list = nullptr;
    block->recycled = MAL_GC_RECYCLED_WARM;
    block->next_free = heap->free_blocks;
    heap->free_blocks = block;
}

/* Preserve the header and free-list metadata; only complete payload pages can
 * become undefined. Darwin's reusable advice also removes idle payload from
 * physical-footprint accounting, paired with REUSE before the next payload write. */
static void mal_gc_return_block_pages(MalGcBlock *block) {
#if defined(__APPLE__) && defined(MADV_FREE_REUSABLE) && defined(MADV_FREE_REUSE)
    if (mal_gc_advise_block_payload(block, MADV_FREE_REUSABLE) != 0)
#endif
        mal_gc_advise_block_payload(block, MAL_GC_MADV_DISCARD);
    block->recycled = MAL_GC_RECYCLED_RETURNED;
}

/* At major completion: a program that keeps running soon fills the blocks that the major
 * emptied, so only those that nothing took since the last one give their pages back. */
static void mal_gc_age_free_blocks(MalHeap *heap) {
    for (MalGcBlock *block = heap->free_blocks; block != nullptr; block = block->next_free) {
        if (block->recycled == MAL_GC_RECYCLED_KEPT) mal_gc_return_block_pages(block);
        else if (block->recycled == MAL_GC_RECYCLED_WARM) {
            block->recycled = MAL_GC_RECYCLED_KEPT;
            heap->keeps_free_pages = true;
        }
    }
}

void mal_heap_return_kept_pages(MalHeap *heap) {
    if (!heap->keeps_free_pages) return;
    heap->keeps_free_pages = false;
    for (MalGcBlock *block = heap->free_blocks; block != nullptr; block = block->next_free) {
        if (block->recycled == MAL_GC_RECYCLED_KEPT) mal_gc_return_block_pages(block);
    }
}

/* Darwin keeps advised pages in the resident set: MADV_FREE_REUSABLE only drops them
 * from the physical footprint, and MADV_DONTNEED and MADV_ZERO leave them resident.
 * Only a fresh mapping over the range releases them; a failed overwrite keeps the old
 * one. Linux releases private anonymous pages on MADV_DONTNEED. */
static bool mal_gc_decommit_range(u8 *start, usize bytes) {
#if defined(__APPLE__)
    return mmap(start, bytes, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANON | MAP_FIXED, -1, 0) ==
        (void *) start;
#elif defined(__linux__)
    return madvise(start, bytes, MADV_DONTNEED) == 0;
#else
    (void) start;
    (void) bytes;
    return false;
#endif
}

/* The block's chunk's position in the address-sorted chunk index. */
static usize mal_gc_block_chunk_position(const MalHeap *heap, const MalGcBlock *block) {
    uptr address = (uptr) block;
    usize low = 0;
    usize high = heap->chunk_count;
    while (low < high) {
        usize middle = low + (high - low) / 2;
        if (heap->chunk_bases[middle] <= address) low = middle + 1;
        else high = middle;
    }
    if (low == 0 || address - heap->chunk_bases[low - 1] >= MAL_GC_CHUNK_SIZE) abort();
    return low - 1;
}

usize mal_heap_release_free_blocks(MalHeap *heap) {
    if (heap->sweeping || heap->free_blocks == nullptr) return 0;
    // Collect each chunk's free blocks into a mask first, so runs of adjacent blocks
    // go back with one call; the free list's order follows the sweep, not addresses.
    u64 *pending = calloc(heap->chunk_count, sizeof(u64));
    if (pending == nullptr) return 0;
    for (MalGcBlock *block = heap->free_blocks; block != nullptr; block = block->next_free) {
        usize position = mal_gc_block_chunk_position(heap, block);
        usize index = ((uptr) block - heap->chunk_bases[position]) / MAL_GC_BLOCK_SIZE;
        pending[position] |= (u64) 1 << index;
    }
    MalGcBlock *kept = nullptr;
    usize released = 0;
    for (usize position = 0; position < heap->chunk_count; position++) {
        MalGcChunk *chunk = heap->chunk_index[position];
        u64 rest = pending[position];
        while (rest != 0) {
            usize first = (usize) __builtin_ctzll(rest);
            usize end = first;
            while (end < 64 && ((rest >> end) & 1u)) end++;
            u64 run = (end == 64 ? ~(u64) 0 : ((u64) 1 << end) - 1) & ~(((u64) 1 << first) - 1);
            rest &= ~run;
            u8 *start = (u8 *) chunk->base + first * MAL_GC_BLOCK_SIZE;
            if (mal_gc_decommit_range(start, (end - first) * MAL_GC_BLOCK_SIZE)) {
                chunk->decommitted |= run;
                released += (end - first) * MAL_GC_BLOCK_SIZE;
                continue;
            }
            for (usize index = first; index < end; index++) {
                MalGcBlock *block = (MalGcBlock *) (start + (index - first) * MAL_GC_BLOCK_SIZE);
                block->next_free = kept;
                kept = block;
            }
        }
    }
    free(pending);
    heap->free_blocks = kept;
    return released;
}

static void mal_gc_trim_empty_raw_blocks(MalHeap *heap) {
    for (usize size_class = 0; size_class < MAL_GC_NUM_SIZE_CLASSES; size_class++) {
        MalGcBlock *block = heap->raw_blocks[size_class];
        if (block == nullptr || block->live != 0) continue;
        heap->raw_blocks[size_class] = nullptr;
        mal_gc_raw_partial_unlink(heap, block);
        mal_gc_recycle_block(heap, block);
    }
}

/* Stomp a reclaimed cell's payload with a recognizable pattern. */
static inline void mal_gc_poison_cell(u8 *cell, u32 cell_size, usize start) {
    if (cell_size > start) {
        memset(cell + start, MAL_GC_POISON_BYTE, cell_size - start);
    }
}

/* Return one word's dead cells, their owners already finalized, to the bitmap. */
static void mal_heap_settle_finalized(MalHeap *heap, MalGcBlock *block, usize word, u64 dead) {
    if (heap->poison_on_free) {
        for (u64 rest = dead; rest != 0; rest &= rest - 1) {
            mal_gc_poison_cell((u8 *) mal_heap_block_cell(block, word * 64 + (usize) __builtin_ctzll(rest)),
                block->cell_size, sizeof(MalHeapHeader));
        }
    }
    block->finalizable[word] &= ~dead;
    block->free_cells[word] |= dead;
}

/* Finalize the owners among one word's dead cells and return them all to the bitmap.
 * Verification also proves no dead cell without the finalizable bit owned anything. */
static void mal_heap_settle_dead(
    MalHeap *heap, MalGcBlock *block, usize word, u64 dead, MalHeapFinalizeFn finalize
) {
    u64 owners = mal_heap_finalizes_every_dead_cell(heap) ? dead : dead & block->finalizable[word];
    if (heap->poison_on_free) {
        for (u64 rest = dead & ~owners; rest != 0; rest &= rest - 1) {
            MalHeapHeader *cell =
                mal_heap_block_cell(block, word * 64 + (usize) __builtin_ctzll(rest));
            if (mal_heap_dead_cell_finalizes(heap, cell)) {
                fprintf(stderr, "[gc verify] dead cell type=%d owns storage but never "
                    "reported mal_heap_cell_needs_finalizer\n", cell->type);
                abort();
            }
        }
    }
    for (; owners != 0; owners &= owners - 1) {
        finalize(mal_heap_block_cell(block, word * 64 + (usize) __builtin_ctzll(owners)));
    }
    mal_heap_settle_finalized(heap, block, word, dead);
}

static void mal_gc_defer_block(MalHeap *heap, MalGcBlock *block) {
    block->deferred = 1;
    block->prev_deferred = nullptr;
    block->next_deferred = heap->deferred_blocks;
    if (heap->deferred_blocks != nullptr) heap->deferred_blocks->prev_deferred = block;
    heap->deferred_blocks = block;
    if (heap->cell_blocks[block->size_class] == block) heap->cell_blocks[block->size_class] = nullptr;
}

/* How far ahead of the owner being finalized the deferred sweep reaches. A deferred
 * owner was last touched before the minor that left it, often a whole nursery of
 * allocation earlier, so its finalizer would begin with a cache miss on the cell and
 * then another on the storage the cell points to. The sweep prefetches the cells of
 * later owners and, once those have arrived, the storage they point to, so the misses
 * of several owners overlap instead of stalling one after another. */
#define MAL_HEAP_DEFERRED_CELL_AHEAD 12u
#define MAL_HEAP_DEFERRED_STORAGE_AHEAD 6u

/* Walks dead owners in the order the deferred sweep finalizes them. With a heap it
 * continues into the block the sweep takes next: the following one on the list, or the
 * list's head once the sweep has unlinked the current block. */
typedef struct MalHeapOwnerCursor {
    const MalHeap *heap;
    const MalGcBlock *block;
    usize word;
    u64 bits;
} MalHeapOwnerCursor;

static inline MalHeapOwnerCursor mal_heap_owner_cursor(const MalHeap *heap, const MalGcBlock *block) {
    return (MalHeapOwnerCursor) {.heap = heap, .block = block, .word = 0, .bits = block->young_cells[0]};
}

static inline MalHeapHeader *mal_heap_owner_cursor_next(MalHeapOwnerCursor *cursor) {
    while (cursor->bits == 0) {
        if (cursor->word + 1 < cursor->block->word_count) {
            cursor->bits = cursor->block->young_cells[++cursor->word];
            continue;
        }
        const MalGcBlock *next = cursor->heap == nullptr ? nullptr
            : cursor->block->deferred ? cursor->block->next_deferred : cursor->heap->deferred_blocks;
        if (next == nullptr || next == cursor->block) return nullptr;
        *cursor = mal_heap_owner_cursor(cursor->heap, next);
    }
    MalHeapHeader *cell =
        mal_heap_block_cell(cursor->block, cursor->word * 64 + (usize) __builtin_ctzll(cursor->bits));
    cursor->bits &= cursor->bits - 1;
    return cell;
}

typedef struct MalHeapOwnerPrefetch {
    MalHeapOwnerCursor cells;
    MalHeapOwnerCursor storage;
    MalHeapPrefetchFn prefetch;
} MalHeapOwnerPrefetch;

static inline void mal_heap_owner_prefetch_advance(MalHeapOwnerPrefetch *ahead) {
    MalHeapHeader *cell = mal_heap_owner_cursor_next(&ahead->cells);
    // Finalizers clear the pointers they release, so the line is wanted for writing.
    if (cell != nullptr) __builtin_prefetch(cell, 1, 3);
    if (ahead->prefetch == nullptr) return;
    cell = mal_heap_owner_cursor_next(&ahead->storage);
    if (cell != nullptr) ahead->prefetch(cell);
}

/* Start both cursors at `block` and run them to their distances ahead. */
static void mal_heap_owner_prefetch_start(
    MalHeapOwnerPrefetch *ahead, const MalHeap *heap, const MalGcBlock *block,
    MalHeapPrefetchFn prefetch
) {
    ahead->cells = mal_heap_owner_cursor(heap, block);
    ahead->storage = ahead->cells;
    ahead->prefetch = nullptr;
    for (u32 i = MAL_HEAP_DEFERRED_STORAGE_AHEAD; i < MAL_HEAP_DEFERRED_CELL_AHEAD; i++) {
        mal_heap_owner_prefetch_advance(ahead);
    }
    ahead->prefetch = prefetch;
    for (u32 i = 0; i < MAL_HEAP_DEFERRED_STORAGE_AHEAD; i++) mal_heap_owner_prefetch_advance(ahead);
}

/* Finalize a deferred block's dead owners and return them to its bitmap. The caller
 * decides where the block goes next. The cursors read owner bits only of words and
 * blocks the loop has not reached, so it clears each word once its owners are done. */
static usize mal_gc_sweep_deferred_block(
    MalHeap *heap, MalGcBlock *block, MalHeapFinalizeFn finalize, MalHeapOwnerPrefetch *ahead
) {
    if (block->prev_deferred != nullptr) block->prev_deferred->next_deferred = block->next_deferred;
    else heap->deferred_blocks = block->next_deferred;
    if (block->next_deferred != nullptr) block->next_deferred->prev_deferred = block->prev_deferred;
    block->next_deferred = nullptr;
    block->prev_deferred = nullptr;
    block->deferred = 0;
    MalHeapOwnerPrefetch local;
    if (ahead == nullptr) {
        mal_heap_owner_prefetch_start(&local, nullptr, block, nullptr);
        ahead = &local;
    }
    usize finalized = 0;
    for (usize word = 0; word < block->word_count; word++) {
        u64 owners = block->young_cells[word];
        if (owners == 0) continue;
        for (u64 rest = owners; rest != 0; rest &= rest - 1) {
            mal_heap_owner_prefetch_advance(ahead);
            finalize(mal_heap_block_cell(block, word * 64 + (usize) __builtin_ctzll(rest)));
        }
        block->young_cells[word] = 0;
        mal_heap_settle_finalized(heap, block, word, owners);
        finalized += (usize) __builtin_popcountll(owners);
    }
    usize freed = finalized * block->cell_size;
    if (heap->deferred_cells < finalized || heap->current_usage.managed_owned_bytes < freed) abort();
    heap->deferred_cells -= finalized;
    heap->current_usage.managed_owned_bytes -= freed;
    return finalized;
}

/* Sweep one managed block after a major mark: unmarked allocated cells die, survivors
 * become old, and a block with no survivor returns its pages to the OS. Shared by the
 * full and incremental sweeps. */
static void mal_heap_sweep_block(
    MalHeap *heap, MalGcBlock *block, MalHeapFinalizeFn finalize, usize *live_bytes
) {
    if (block->kind != MAL_GC_BLOCK_CELL || block->recycled) {
        return;
    }
    // Dead owners a minor deferred are unmarked garbage the major must not count.
    if (block->deferred) mal_gc_sweep_deferred_block(heap, block, finalize, nullptr);
    usize block_live = 0;
    usize dead_count = 0;
    bool any_free = false;
    for (usize word = 0; word < block->word_count; word++) {
        u64 allocated = mal_gc_valid_cells(block, word) & ~block->free_cells[word];
        u64 dead = 0;
            for (u64 rest = allocated; rest != 0; rest &= rest - 1) {
            u32 bit = (u32) __builtin_ctzll(rest);
            MalHeapHeader *header = mal_heap_block_cell(block, word * 64 + bit);
            u8 mark = mal_heap_sweep_mark_load(header);
            if (mal_heap_mark_is_current(mark, heap->mark_color)) {
                // Marking has completed before the mutator owns sweep.
                mal_heap_sweep_mark_store(header, mark | MAL_MARK_OLD);
                block_live++;
            } else {
                dead |= UINT64_C(1) << bit;
            }
        }
        if (dead != 0) {
            mal_heap_settle_dead(heap, block, word, dead, finalize);
            dead_count += (usize) __builtin_popcountll(dead);
        }
        any_free |= block->free_cells[word] != 0;
    }
    usize freed = dead_count * block->cell_size;
    if (heap->current_usage.managed_owned_bytes < freed) abort();
    heap->current_usage.managed_owned_bytes -= freed;
    block->live = (u32) block_live;
    *live_bytes += block_live * block->cell_size;
    if (block_live == 0) {
        mal_gc_recycle_block(heap, block);
        if (heap->cell_blocks[block->size_class] == block) {
            heap->cell_blocks[block->size_class] = nullptr;
        }
    } else if (any_free) {
        mal_gc_cell_block_available(heap, block);
    }
}

void mal_heap_sweep(MalHeap *heap, MalHeapFinalizeFn finalize) {
    mal_heap_retire_cursors(heap);
    // A cell may be freed (below) and its address later reused, so any identity cache
    // keyed on a raw cell pointer is only valid within one epoch (see MalHeap.epoch).
    heap->epoch++;
    mal_gc_clear_young_blocks(heap);
    mal_gc_clear_young_large(heap);
    mal_gc_clear_cell_avail(heap);
    usize live_bytes = 0;

    for (MalGcChunk *chunk = heap->chunks; chunk != nullptr; chunk = chunk->next) {
        for (usize block_index = 0; block_index < chunk->next_block; ++block_index) {
            if (mal_gc_chunk_block_decommitted(chunk, block_index)) continue;
            MalGcBlock *block = (MalGcBlock *) ((u8 *) chunk->base + block_index * MAL_GC_BLOCK_SIZE);
            mal_heap_sweep_block(heap, block, finalize, &live_bytes);
        }
    }

    MalGcLarge *large = heap->large;
    while (large != nullptr) {
        MalGcLarge *next = large->next;
        if (mal_gc_sweep_large(heap, large, finalize, true)) live_bytes += large->size;
        large = next;
    }

    heap->live_bytes = live_bytes;
    mal_gc_trim_empty_raw_blocks(heap);
    mal_gc_age_free_blocks(heap);
    // Whoever asks for a whole collection gets the memory that it frees.
    mal_heap_return_kept_pages(heap);
}

/* After a minor or deferred sweep: recycle an empty block, or offer freed cells to
 * its size class. A block linked on a partial list shares `next_free` with the
 * free-block list, so it stays there until a refill unlinks it. */
static void mal_gc_place_swept_block(MalHeap *heap, MalGcBlock *block, bool freed) {
    if (block->live == 0 && heap->cell_blocks[block->size_class] != block && !block->on_partial) {
        mal_gc_recycle_block(heap, block);
    } else if (freed) {
        mal_gc_cell_block_available(heap, block);
    }
}

/* The mark already removed survivors. Deferred owners keep their finalizable bits,
 * and every cell returned here has none, so the three bitmaps suffice for the sweep. */
static void mal_heap_sweep_minor_words(MalGcBlock *block, usize *freed, usize *deferred) {
    for (usize word = 0; word < block->word_count; word++) {
        u64 dead = block->young_cells[word];
        u64 owners = dead & block->finalizable[word];
        u64 available = dead ^ owners;
        block->young_cells[word] = owners;
        block->free_cells[word] |= available;
        *freed += (usize) __builtin_popcountll(available);
        *deferred += (usize) __builtin_popcountll(owners);
    }
}

usize mal_heap_sweep_minor(MalHeap *heap, MalHeapFinalizeFn finalize) {
    mal_heap_retire_cursors(heap);
    const usize owned_before = heap->current_usage.managed_owned_bytes;
    heap->epoch++;
    // Observers of every death expect to see it at the collection.
    bool defer = !mal_heap_finalizes_every_dead_cell(heap);
    bool bulk = defer && !heap->poison_on_free;
    MalGcBlock *block = heap->young_blocks;
    heap->young_blocks = nullptr;
    while (block != nullptr) {
        MalGcBlock *next = block->next_young;
        block->on_young = 0;
        block->next_young = nullptr;
        // Marking cleared each survivor's young bit, so the bits left are the dead.
        usize freed_cells = 0;
        usize deferred = 0;
        if (bulk) {
            mal_heap_sweep_minor_words(block, &freed_cells, &deferred);
        } else {
            for (usize word = 0; word < block->word_count; word++) {
                u64 dead = block->young_cells[word];
                if (dead == 0) continue;
                u64 owners = defer ? dead & block->finalizable[word] : 0;
                block->young_cells[word] = owners;
                if (dead != owners) mal_heap_settle_dead(heap, block, word, dead ^ owners, finalize);
                freed_cells += (usize) __builtin_popcountll(dead ^ owners);
                deferred += (usize) __builtin_popcountll(owners);
            }
        }
        usize dead_count = freed_cells + deferred;
        usize young = block->young_count;
        block->young_count = 0;
        if (heap->gc_stats) {
            heap->minor_blocks_inspected++;
            heap->minor_cells_inspected += young;
        }
        if (dead_count > young) abort();
        // Deferred owners keep occupying their cells until they are finalized.
        usize freed = freed_cells * block->cell_size;
        if (heap->current_usage.managed_owned_bytes < freed) abort();
        heap->current_usage.managed_owned_bytes -= freed;
        usize survivors = young - dead_count;
        heap->live_bytes += survivors * block->cell_size;
        block->live += (u32) survivors;
        if (deferred != 0) {
            heap->deferred_cells += deferred;
            mal_gc_defer_block(heap, block);
        } else {
            mal_gc_place_swept_block(heap, block, dead_count != 0);
        }
        block = next;
    }
    MalGcLarge *large = heap->young_large;
    heap->young_large = nullptr;
    while (large != nullptr) {
        MalGcLarge *next = large->young_next;
        large->young_next = nullptr;
        large->young_prev = nullptr;
        if (large->kind == MAL_GC_BLOCK_CELL) {
            bool accounted = large->accounted;
            if (mal_gc_sweep_large(heap, large, finalize, false) && !accounted) {
                heap->live_bytes += large->size;
            }
        }
        large = next;
    }
    const usize owned_after = heap->current_usage.managed_owned_bytes;
    return owned_before > owned_after ? owned_before - owned_after : 0;
}

bool mal_heap_sweep_deferred(
    MalHeap *heap, MalHeapFinalizeFn finalize, MalHeapPrefetchFn prefetch, usize max_cells
) {
    if (heap->deferred_blocks == nullptr) return true;
    MalHeapOwnerPrefetch ahead;
    mal_heap_owner_prefetch_start(&ahead, heap, heap->deferred_blocks, prefetch);
    usize finalized = 0;
    while (heap->deferred_blocks != nullptr && finalized < max_cells) {
        MalGcBlock *block = heap->deferred_blocks;
        finalized += mal_gc_sweep_deferred_block(heap, block, finalize, &ahead);
        if (heap->gc_stats) heap->deferred_blocks_swept++;
        mal_gc_place_swept_block(heap, block, true);
    }
    return heap->deferred_blocks == nullptr;
}

void mal_heap_sweep_begin(MalHeap *heap) {
    mal_heap_retire_cursors(heap);
    // Bump the epoch BEFORE any reclaimed cell can be handed back out (the ABA
    // guard for identity caches — see MalHeap.epoch). Clear the reclaimed-cell free
    // lists; the incremental step re-populates them per block as it sweeps. During
    // the gap the allocator carves fresh blocks (whose cells are black-allocated).
    heap->epoch++;
    if (++heap->sweep_epoch == 0) {
        for (MalGcChunk *chunk = heap->chunks; chunk != nullptr; chunk = chunk->next) {
            chunk->sweep_epoch = 0;
            for (usize index = 0; index < chunk->next_block; index++) {
                if (mal_gc_chunk_block_decommitted(chunk, index)) continue;
                MalGcBlock *block =
                    (MalGcBlock *) ((u8 *) chunk->base + index * MAL_GC_BLOCK_SIZE);
                block->sweep_epoch = 0;
            }
        }
        heap->sweep_epoch = 1;
    }
    // Swept blocks rejoin the lists as the cursor passes them.
    mal_gc_clear_cell_avail(heap);
    // Black allocations during sweep are already OLD and accounted for by the
    // sweep cursor or the claim, so they need no minor enrollment.
    mal_gc_clear_young_blocks(heap);
    mal_gc_clear_young_large(heap);
    // Walk only the chunks that exist NOW: chunks prepended during the sweep sit
    // ahead of this cursor in the (newest-first) list, hold only black-allocated
    // mid-cycle cells, and so are never garbage this cycle. The head chunk's
    // block count is bounded (a full chunk triggers a fresh prepended head), so the
    // walk terminates even as the mutator allocates.
    heap->sweep_chunk = heap->chunks;
    heap->sweep_block = 0;
    heap->sweep_large = heap->large;
    heap->sweep_live_bytes = 0;
    heap->sweeping = true;
}

bool mal_heap_sweep_step(MalHeap *heap, MalHeapFinalizeFn finalize, usize max_blocks) {
    if (!heap->sweeping) {
        return true;
    }
    mal_heap_retire_cursors(heap);
    usize swept = 0;
    while (heap->sweep_chunk != nullptr) {
        MalGcChunk *chunk = heap->sweep_chunk;
        while (heap->sweep_block < chunk->next_block) {
            if (swept >= max_blocks) {
                return false; // budget spent; more blocks remain
            }
            usize index = heap->sweep_block++;
            swept++;
            if (mal_gc_chunk_block_decommitted(chunk, index)) continue;
            MalGcBlock *block = (MalGcBlock *) ((u8 *) chunk->base + index * MAL_GC_BLOCK_SIZE);
            if (block->kind != MAL_GC_BLOCK_CELL || block->recycled) {
                block->sweep_epoch = heap->sweep_epoch;
                continue;
            }
            mal_heap_sweep_block(heap, block, finalize, &heap->sweep_live_bytes);
            block->sweep_epoch = heap->sweep_epoch;
        }
        chunk->sweep_epoch = heap->sweep_epoch;
        heap->sweep_chunk = chunk->next;
        heap->sweep_block = 0;
    }
    while (heap->sweep_large != nullptr) {
        if (swept >= max_blocks) return false;
        MalGcLarge *large = heap->sweep_large;
        heap->sweep_large = large->next;
        if (mal_gc_sweep_large(heap, large, finalize, true)) heap->sweep_live_bytes += large->size;
        swept++;
    }
    // Cursor exhausted: the whole heap is swept.
    heap->live_bytes = heap->sweep_live_bytes;
    mal_gc_trim_empty_raw_blocks(heap);
    mal_gc_age_free_blocks(heap);
    heap->sweeping = false;
    return true;
}

void mal_heap_walk_cells(MalHeap *heap, MalHeapFinalizeFn visit) {
    mal_heap_retire_cursors(heap);
    for (MalGcChunk *chunk = heap->chunks; chunk != nullptr; chunk = chunk->next) {
        for (usize block_index = 0; block_index < chunk->next_block; ++block_index) {
            if (mal_gc_chunk_block_decommitted(chunk, block_index)) continue;
            MalGcBlock *block = (MalGcBlock *) ((u8 *) chunk->base + block_index * MAL_GC_BLOCK_SIZE);
            if (block->kind != MAL_GC_BLOCK_CELL || block->recycled) {
                continue;
            }
            for (usize word = 0; word < block->word_count; word++) {
                u64 dead = block->deferred ? block->young_cells[word] : 0;
                for (u64 rest = mal_gc_valid_cells(block, word) & ~block->free_cells[word] & ~dead; rest != 0;
                    rest &= rest - 1) {
                    visit(mal_heap_block_cell(block, word * 64 + (usize) __builtin_ctzll(rest)));
                }
            }
        }
    }
    for (MalGcLarge *large = heap->large; large != nullptr; large = large->next) {
        visit((MalHeapHeader *) ((u8 *) large + mal_gc_large_data_offset()));
    }
}

void mal_heap_finalize_all(MalHeap *heap, MalHeapFinalizeFn finalize) {
    mal_heap_retire_cursors(heap);
    for (MalGcChunk *chunk = heap->chunks; chunk != nullptr; chunk = chunk->next) {
        for (usize block_index = 0; block_index < chunk->next_block; ++block_index) {
            if (mal_gc_chunk_block_decommitted(chunk, block_index)) continue;
            MalGcBlock *block = (MalGcBlock *) ((u8 *) chunk->base + block_index * MAL_GC_BLOCK_SIZE);
            if (block->kind != MAL_GC_BLOCK_CELL || block->recycled) {
                continue;
            }
            for (usize word = 0; word < block->word_count; word++) {
                u64 allocated = mal_gc_valid_cells(block, word) & ~block->free_cells[word];
                            for (u64 rest = allocated; rest != 0; rest &= rest - 1) {
                    finalize(mal_heap_block_cell(block, word * 64 + (usize) __builtin_ctzll(rest)));
                }
                block->free_cells[word] |= allocated;
                block->finalizable[word] = 0;
                block->young_cells[word] = 0;
            }
            block->deferred = 0;
            block->next_deferred = nullptr;
            block->prev_deferred = nullptr;
        }
    }
    heap->deferred_blocks = nullptr;
    heap->deferred_cells = 0;
    for (MalGcLarge *large = heap->large; large != nullptr; large = large->next) {
        if (large->finalized) continue;
        large->finalized = 1;
        finalize((MalHeapHeader *) ((u8 *) large + mal_gc_large_data_offset()));
    }
}

static usize mal_gc_raw_capacity(MalHeap *heap, const void *ptr, MalGcLarge **large_out) {
    if (mal_gc_ptr_in_chunks(heap, ptr)) {
        const MalGcBlock *block = (const MalGcBlock *) ((uptr) ptr & ~(uptr) (MAL_GC_BLOCK_SIZE - 1));
        if (block->kind != MAL_GC_BLOCK_RAW) abort();
        if (large_out != nullptr) *large_out = nullptr;
        return block->cell_size;
    }
    MalGcLarge *large = (MalGcLarge *) ((const u8 *) ptr - mal_gc_large_data_offset());
    if (large->kind != MAL_GC_BLOCK_RAW) abort();
    if (large_out != nullptr) *large_out = large;
    return large->size;
}

usize mal_heap_raw_capacity(MalHeap *heap, const void *ptr) {
    return mal_gc_raw_capacity(heap, ptr, nullptr);
}

void gc_free_raw(MalHeap *heap, void *ptr) {
    if (ptr == nullptr) {
        return;
    }
    if (mal_gc_ptr_in_chunks(heap, ptr)) {
        MalGcBlock *block = (MalGcBlock *) ((uptr) ptr & ~(uptr) (MAL_GC_BLOCK_SIZE - 1));
        if (heap->current_usage.raw_owned_bytes < block->cell_size) abort();
        heap->current_usage.raw_owned_bytes -= block->cell_size;
        block->live--;
        if (block->live == 0 && heap->raw_blocks[block->size_class] != block) {
            mal_gc_raw_partial_unlink(heap, block);
            mal_gc_recycle_block(heap, block);
            return;
        }
        // Only the current block can stay empty; free-list reuse precedes bump growth.
        if (heap->poison_on_free) mal_gc_poison_cell(ptr, block->cell_size, sizeof(void *));
        *(void **) ptr = block->free_list;
        block->free_list = ptr;
        if (!block->on_partial) {
            block->on_partial = 1;
            block->prev_free = nullptr;
            block->next_free = heap->raw_partial[block->size_class];
            if (block->next_free != nullptr) {
                block->next_free->prev_free = block;
            }
            heap->raw_partial[block->size_class] = block;
        }
        return;
    }
    // Large-object buffer: unlink its record from the LOS list and free it.
    MalGcLarge *target = (MalGcLarge *) ((u8 *) ptr - mal_gc_large_data_offset());
    if (target->kind != MAL_GC_BLOCK_RAW) abort();
    if (heap->current_usage.raw_owned_bytes < target->size) abort();
    heap->current_usage.raw_owned_bytes -= target->size;
    mal_gc_unlink_large(&heap->raw_large, target);
    mal_gc_process_release(mal_gc_large_data_offset() + target->size);
    free(target);
}

/* Whether GC helpers may be reading this owner's storage: a concurrent batch is
 * outstanding and the owner is old. Helpers read young cells only while the mutator is
 * parked. */
static inline bool mal_heap_storage_shared(const MalHeap *heap, const MalHeapHeader *owner) {
    return heap->layout_readers && mal_heap_mark_is_old(mal_heap_mark_load(owner));
}

static void mal_heap_retire_raw(MalHeap *heap, void *ptr, usize bytes) {
    if (heap->retired_raw_count == heap->retired_raw_capacity) {
        usize capacity = heap->retired_raw_capacity == 0 ? 64 : heap->retired_raw_capacity * 2;
        void **buffers = realloc(heap->retired_raw, capacity * sizeof(void *));
        if (buffers == nullptr) abort();
        heap->retired_raw = buffers;
        heap->retired_raw_capacity = capacity;
    }
    heap->retired_raw[heap->retired_raw_count++] = ptr;
    heap->retired_raw_bytes += bytes;
}

void mal_heap_free_storage_raw(MalHeap *heap, const MalHeapHeader *owner, void *ptr) {
    if (ptr == nullptr) return;
    if (mal_heap_storage_shared(heap, owner)) {
        mal_heap_retire_raw(heap, ptr, mal_gc_raw_capacity(heap, ptr, nullptr));
        return;
    }
    gc_free_raw(heap, ptr);
}

usize mal_heap_release_retired_raw(MalHeap *heap) {
    usize count = heap->retired_raw_count;
    heap->retired_raw_count = 0;
    heap->retired_raw_bytes = 0;
    for (usize i = 0; i < count; i++) gc_free_raw(heap, heap->retired_raw[i]);
    return count;
}

void *gc_realloc_raw(MalHeap *heap, void *ptr, usize new_size) {
    return gc_realloc_raw_profiled(
        heap, ptr, new_size, MAL_PROFILE_ALLOCATION_FAMILY_UNKNOWN);
}

void *gc_realloc_raw_profiled(MalHeap *heap, void *ptr, usize new_size, u8 profile_family) {
    void *grown = mal_heap_try_realloc_raw_profiled(heap, ptr, new_size, profile_family);
    if (grown == nullptr) abort();
    return grown;
}

void *mal_heap_try_realloc_raw_profiled(
    MalHeap *heap, void *ptr, usize new_size, u8 profile_family
) {
    if (ptr == nullptr) {
        return mal_heap_try_alloc_raw_profiled(heap, new_size, profile_family);
    }
    // Recover the current cell's byte capacity (size-class cell size for an in-block
    // cell, recorded payload size for a LOS record) to decide whether the request
    // still fits and how much content to carry over.
    MalGcLarge *large;
    usize old_size = mal_gc_raw_capacity(heap, ptr, &large);
    if (new_size <= old_size) {
        return ptr; // fits the current cell already (grow within slack, or a shrink)
    }
    if (large != nullptr) {
        // LOS records have no managed identity; libc can grow or remap them without
        // copying the payload. Capture links before realloc can release the record.
        if (large->kind != MAL_GC_BLOCK_RAW) abort();
        usize offset = mal_gc_large_data_offset();
        if (new_size > SIZE_MAX - offset) return nullptr;
#if MAL_PERF_STATS
        if (heap->fail_next_raw_allocation) {
            heap->fail_next_raw_allocation = false;
            return nullptr;
        }
#endif
        MalGcLarge *previous = large->prev;
        MalGcLarge *next = large->next;
        MalGcLarge *grown = realloc(large, offset + new_size);
        if (grown == nullptr) return nullptr;
        grown->size = new_size;
        heap->current_usage.raw_owned_bytes += new_size - old_size;
        mal_gc_process_charge(new_size - old_size);
        if (previous != nullptr) previous->next = grown;
        else heap->raw_large = grown;
        if (next != nullptr) next->prev = grown;
        heap->bytes_allocated += new_size;
        mal_heap_maybe_trigger_gc(heap);
        mal_heap_profile_allocation(
            heap, new_size, new_size, MAL_PROFILE_ALLOCATION_RAW_PAYLOAD,
            (MalProfileAllocationFamily) profile_family, MAL_PROFILE_OBJECT_TYPE_NONE);
        return (u8 *) grown + offset;
    }
    // A size-classed cell cannot grow in place; copy into a larger cell or LOS.
    void *fresh = mal_heap_try_alloc_raw_profiled(heap, new_size, profile_family);
    if (fresh == nullptr) return nullptr;
    memcpy(fresh, ptr, old_size); // old_size < new_size, so the copy stays in bounds
    gc_free_raw(heap, ptr);
    return fresh;
}

#if defined(__APPLE__) && defined(MADV_ZERO)
#define MAL_HEAP_MADV_ZERO MADV_ZERO
#elif defined(__linux__)
// Private anonymous pages read as zero after MADV_DONTNEED.
#define MAL_HEAP_MADV_ZERO MADV_DONTNEED
#endif

/* Zero [from, to) of a RAW buffer. Whole pages are handed back to the OS's zero fill
 * instead of written, so a large vector's unused capacity stays out of the resident
 * set until it is used, as it would after an uncleared realloc. */
static void mal_heap_zero_raw(u8 *from, u8 *to) {
#if defined(MAL_HEAP_MADV_ZERO)
    usize page = mal_gc_page_size();
    u8 *first = (u8 *) (((uptr) from + page - 1) & ~(uptr) (page - 1));
    u8 *last = (u8 *) ((uptr) to & ~(uptr) (page - 1));
    // A few pages are cheaper to write than to advise.
    if (last > first && (usize) (last - first) >= 4 * page &&
        madvise(first, (usize) (last - first), MAL_HEAP_MADV_ZERO) == 0) {
        memset(from, 0, (usize) (first - from));
        memset(last, 0, (usize) (to - last));
        return;
    }
#endif
    memset(from, 0, (usize) (to - from));
}

void *mal_heap_grow_storage_raw(
    MalHeap *heap, const MalHeapHeader *owner, void *ptr, usize keep, usize new_size,
    u8 profile_family
) {
    // Without concurrent readers no storage is shared, and the tail may hold anything.
    if (!heap->concurrent_objects) return gc_realloc_raw_profiled(heap, ptr, new_size, profile_family);
    if (keep > new_size || (ptr == nullptr && keep != 0)) abort();
    void *grown;
    if (ptr != nullptr && mal_heap_storage_shared(heap, owner)) {
        usize old_size = mal_gc_raw_capacity(heap, ptr, nullptr);
        if (keep > old_size) abort();
        if (new_size <= old_size) {
            grown = ptr;
        } else {
            // libc's realloc could release the old buffer, which helpers may be reading.
            grown = mal_heap_alloc_raw_profiled(heap, new_size, profile_family);
            memcpy(grown, ptr, keep);
            mal_heap_retire_raw(heap, ptr, old_size);
        }
    } else {
        grown = gc_realloc_raw_profiled(heap, ptr, new_size, profile_family);
    }
    mal_heap_zero_raw((u8 *) grown + keep, (u8 *) grown + new_size);
    return grown;
}

struct MalHeapLargeRange {
    uptr start;
    uptr end;
};

static int mal_heap_large_range_compare(const void *left, const void *right) {
    uptr a = ((const MalHeapLargeRange *) left)->start;
    uptr b = ((const MalHeapLargeRange *) right)->start;
    return a < b ? -1 : a > b ? 1 : 0;
}

void mal_heap_cell_index_init(MalHeap *heap, MalHeapCellIndex *index) {
    mal_heap_retire_cursors(heap);
    index->heap = heap;
    index->chunk_low = heap->chunk_count == 0 ? 0 : heap->chunk_bases[0];
    index->chunk_high = heap->chunk_count == 0
        ? 0 : heap->chunk_bases[heap->chunk_count - 1] + MAL_GC_CHUNK_SIZE;
    usize count = 0;
    for (const MalGcLarge *large = heap->large; large != nullptr; large = large->next) count++;
    index->large = count == 0 ? nullptr : malloc(count * sizeof(MalHeapLargeRange));
    if (count != 0 && index->large == nullptr) abort();
    index->large_count = count;
    usize next = 0;
    for (const MalGcLarge *large = heap->large; large != nullptr; large = large->next) {
        uptr start = (uptr) large + mal_gc_large_data_offset();
        index->large[next++] = (MalHeapLargeRange) {.start = start, .end = start + large->size};
    }
    if (count > 1) qsort(index->large, count, sizeof(MalHeapLargeRange), mal_heap_large_range_compare);
}

void mal_heap_cell_index_free(MalHeapCellIndex *index) {
    free(index->large);
    index->large = nullptr;
    index->large_count = 0;
}

MalHeapHeader *mal_heap_cell_index_find(const MalHeapCellIndex *index, uptr address) {
    const MalHeap *heap = index->heap;
    if (address >= index->chunk_low && address < index->chunk_high) {
        usize low = 0;
        usize high = heap->chunk_count;
        while (low < high) {
            usize middle = low + (high - low) / 2;
            if (heap->chunk_bases[middle] <= address) low = middle + 1;
            else high = middle;
        }
        if (low > 0 && address - heap->chunk_bases[low - 1] < MAL_GC_CHUNK_SIZE) {
            const MalGcChunk *chunk = heap->chunk_index[low - 1];
            usize block_index = (address - (uptr) chunk->base) / MAL_GC_BLOCK_SIZE;
            if (block_index >= chunk->next_block ||
                mal_gc_chunk_block_decommitted(chunk, block_index)) return nullptr;
            const MalGcBlock *block =
                (const MalGcBlock *) ((u8 *) chunk->base + block_index * MAL_GC_BLOCK_SIZE);
            if (block->kind != MAL_GC_BLOCK_CELL || block->recycled) return nullptr;
            usize offset = address - (uptr) block;
            if (offset < MAL_GC_CELL_DATA_OFFSET) return nullptr;
            usize cell = mal_heap_block_cell_index(block, offset);
            if (cell >= g_cell_classes[block->size_class].cell_count) return nullptr;
            if ((block->free_cells[cell / 64] >> (cell % 64)) & 1) return nullptr;
            // A dead owner awaiting its finalizer may reference reclaimed cells.
            if (block->deferred && ((block->young_cells[cell / 64] >> (cell % 64)) & 1)) return nullptr;
            return mal_heap_block_cell(block, cell);
        }
    }
    usize low = 0;
    usize high = index->large_count;
    while (low < high) {
        usize middle = low + (high - low) / 2;
        if (index->large[middle].start <= address) low = middle + 1;
        else high = middle;
    }
    if (low == 0 || address >= index->large[low - 1].end) return nullptr;
    return (MalHeapHeader *) index->large[low - 1].start;
}

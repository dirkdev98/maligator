#pragma once

#include <stddef.h>
#include <stdatomic.h>

#include <string.h>

#include "./defaults.h"
#include "operation_scope.h"
#if MAL_PROFILE
#include "profile.h"
#endif

#define MAL_DEFAULT_HEAP_SIZE 16 * 1024

#define MAL_HEAP_ALIGN_SIZE(size, type) \
    (((size) + alignof(type) - 1) & ~(alignof(type) - 1))

#define MAL_HEAP_ALIGN(type) \
    MAL_HEAP_ALIGN_SIZE(sizeof(type), type)

typedef struct MalHeap MalHeap;

/**
 * Number of segregated size classes for in-block (CELL/RAW) allocation. Must
 * match the `g_class_cell_size` table in heap.c (a static_assert enforces it).
 * Objects larger than the largest class go to the large-object space (LOS).
 */
#define MAL_GC_NUM_SIZE_CLASSES 32

typedef struct MalGcChunk MalGcChunk;
typedef struct MalGcBlock MalGcBlock;
typedef struct MalGcLarge MalGcLarge;

#define MAL_GC_BLOCK_SIZE (32u * 1024u)
/* Heap tags and MalBigInt's inline payload require 16-byte aligned cells. */
#define MAL_GC_CELL_ALIGN 16u
/* Cells of this size or smaller are size-classed in blocks; larger -> LOS. */
#define MAL_GC_LARGE_THRESHOLD (MAL_GC_BLOCK_SIZE / 4u)
#define MAL_GC_BLOCK_WORDS (MAL_GC_BLOCK_SIZE / MAL_GC_CELL_ALIGN / 64u)
/* What fills a reclaimed cell when verification is enabled. As a MalValue the bytes are a
 * double far from any pointer or int, so a read after the free fails loudly. */
#define MAL_GC_POISON_BYTE 0xDF
#define MAL_GC_POISON_VALUE (UINT64_C(0x0101010101010101) * MAL_GC_POISON_BYTE)
#define MAL_GC_RECYCLED_WARM 1u
#define MAL_GC_RECYCLED_RETURNED 2u
#define MAL_GC_RECYCLED_KEPT 3u

/*
 * Block header, stored at the BLOCK_SIZE-aligned block base so a cell's block is one
 * mask away. Managed (CELL) blocks index bitmaps by cell position within the size
 * class, so each word can serve 64 allocations before another refill:
 * `free_cells` holds every cell start not handed out, `young_cells` the cells handed
 * out since the last collection that the current minor has not marked, and
 * `finalizable` the cells whose death must run the finalizer. On a deferred block,
 * `young_cells` instead holds the dead owners a minor left for
 * mal_heap_sweep_deferred. RAW blocks keep a bump pointer, an intrusive free list and
 * a live count instead.
 */
struct MalGcBlock {
    u8 kind;
    u8 on_young;
    /* On the heap free-block list: MAL_GC_RECYCLED_WARM since the last major completed,
     * MAL_GC_RECYCLED_KEPT since before that and still with its pages, and
     * MAL_GC_RECYCLED_RETURNED once the OS has them. Sweeps skip it until
     * mal_gc_new_block reclaims it. */
    u8 recycled;
    /* RAW: on heap->raw_partial[size_class]. CELL: on heap->cell_avail[size_class]. */
    u8 on_partial;
    /* CELL: on heap->deferred_blocks. Allocation claims nothing from the block until
     * its dead owners are finalized, so their bits never mix with new young cells. */
    u8 deferred;
    u8 size_class;
    /* CELL: the next free-cell word allocation claims while this is the current block. */
    u8 scan_word;
    u8 word_count;
    u32 cell_size;
    u32 cell_reciprocal;
    /* RAW: outstanding cells. CELL: survivors counted by the last sweep. */
    u32 live;
    /* CELL: cells handed out since the last collection, survivors included. */
    u32 young_count;
    u8 *bump;
    u8 *limit;
    void *free_list;
    struct MalGcBlock *next_free;
    struct MalGcBlock *prev_free;
    struct MalGcBlock *next_young;
    struct MalGcBlock *next_deferred;
    struct MalGcBlock *prev_deferred;
    u64 sweep_epoch;
    u64 young_cells[MAL_GC_BLOCK_WORDS];
    u64 free_cells[MAL_GC_BLOCK_WORDS];
    u64 finalizable[MAL_GC_BLOCK_WORDS];
};

#define MAL_GC_CELL_DATA_OFFSET \
    ((sizeof(MalGcBlock) + MAL_GC_CELL_ALIGN - 1) & ~(usize) (MAL_GC_CELL_ALIGN - 1))

/* The VM can live on a conservatively scanned stack. Keep the cell address outside
 * both the raw pointer and boxed-reference ranges until the allocator has picked a cell. */
#define MAL_GC_CURSOR_ADDRESS_TAG (UINT64_C(1) << 63)

typedef struct MalHeapCellCursor {
    u64 bits;
    MalGcBlock *block;
    u64 tagged_word_address;
} MalHeapCellCursor;

typedef struct MalShape MalShape;
typedef struct MalString MalString;

typedef struct MalHeapCurrentUsage {
    usize managed_owned_bytes;
    usize raw_owned_bytes;
    usize managed_large_bytes;
    usize chunk_mapped_bytes;
    /** ArrayBuffer data that heap cells own. */
    usize array_buffer_bytes;
    /** The plans, cache entries and registrations of code compiled while the program
     * runs. Cells own them like ArrayBuffer data, but they are code, which V8 counts
     * as heap rather than as external or ArrayBuffer memory. */
    usize code_bytes;
} MalHeapCurrentUsage;

#if MAL_REALMS
/* Realm metadata is defined in vm.h; the heap caches only a back-pointer to the
 * current realm so function-object init can stamp the active realm without
 * threading the VM through every allocation choke point. */
typedef struct MalRealm MalRealm;
#endif

/**
 * Block-based, segregated-size-class, non-moving allocator.
 *
 * Chunk (~2 MB mmap, BLOCK_SIZE-aligned) -> Block (~32 KB, one size class + one
 * kind) -> Cell. Managed allocation claims one word of a block's free-cell bitmap
 * into a per-class cursor, charging and enrolling its cells at once, so the inline
 * fast path only pops the lowest bit, clears the cell and writes its header.
 * Cursors return their unclaimed cells before anything reads the bitmaps or changes
 * the allocation color. Large objects bypass blocks into the LOS list.
 * `mal_heap_free` releases everything.
 */

typedef struct MalHeap {
    /** All chunks, newest first (allocation source + shutdown release). */
    MalGcChunk *chunks;
    /** Last chunk that contained an explicitly-freed RAW buffer. GC finalizers
     * release related buffers in clusters, so this turns the common ownership
     * check into one range comparison instead of a full chunk-list scan. Chunks
     * live until mal_heap_free, so the cache cannot dangle during heap use. */
    MalGcChunk *raw_lookup_chunk;
    /** Chunks sorted by base address. Explicit RAW frees use this for an O(log n)
     * ownership fallback when the locality cache misses, instead of walking the
     * allocation-order list; the search reads the parallel dense base array. */
    MalGcChunk **chunk_index;
    uptr *chunk_bases;
    usize chunk_count;
    usize chunk_capacity;
    /** Managed large cells; RAW large buffers have separate owner lifetime. */
    MalGcLarge *large;
    MalGcLarge *raw_large;
    MalGcLarge *young_large;
    /** Claimed free cells per size class; see MalHeapCellCursor. */
    MalHeapCellCursor cell_cursors[MAL_GC_NUM_SIZE_CLASSES];
    /** Block whose free words each class claims next. */
    MalGcBlock *cell_blocks[MAL_GC_NUM_SIZE_CLASSES];
    // An empty current RAW block stays reusable until major completion or allocation pressure.
    MalGcBlock *raw_blocks[MAL_GC_NUM_SIZE_CLASSES];
    /** Fully-empty blocks reclaimed by the sweep,
     * recycled by mal_gc_new_block before carving a fresh block from a chunk.
     * A blank block can serve any size class / kind after re-init. */
    MalGcBlock *free_blocks;
    /** Managed blocks with free cells per size class, linked through next_free.
     * Majors rebuild these lists; minors add blocks that gained free cells. */
    MalGcBlock *cell_avail[MAL_GC_NUM_SIZE_CLASSES];
    /** Managed blocks allocated into since the last sweep, including cell reuse.
     * Minor collections sweep only this list; old-only blocks need no visit. */
    MalGcBlock *young_blocks;
    /** Blocks holding dead owners whose finalizers a minor deferred; see
     * mal_heap_sweep_deferred. */
    MalGcBlock *deferred_blocks;
    /** Dead owners on those blocks that still await their finalizer. */
    usize deferred_cells;
    // Per-block free chains permit O(1) recycling without scanning another block's cells.
    MalGcBlock *raw_partial[MAL_GC_NUM_SIZE_CLASSES];
    /** Monotonic allocation clock, including separately allocated backing stores. */
    usize bytes_allocated;
    /** Mutator-owned occupancy; valid until finalize-all begins teardown. */
    MalHeapCurrentUsage current_usage;
    /** Automatic collection is disabled while this is SIZE_MAX. */
    usize next_gc_at;
    /** Backing-store occupancy that requests collection ahead of the allocation clock. */
    usize next_backing_store_gc_at;
    /** Zero leaves the isolate uncapped. */
    usize max_heap_bytes;
    /** Layout brackets begun on any cell. A cell's version has four bits, so a helper
     * read that spans 16 brackets cannot trust it; see mal_heap_layout_begin. */
    u64 layout_epoch;
    /** Storage old objects and arrays released while helpers could read it, freed by
     * mal_heap_release_retired_raw. Their bytes still count as RAW owned until then. */
    void **retired_raw;
    usize retired_raw_count;
    usize retired_raw_capacity;
    usize retired_raw_bytes;
    /** Bytes of managed cells that survived the last sweep; sizes the next
     * auto-collection trigger. Zero until the first collection. */
    usize live_bytes;
    u64 minor_cells_inspected;
    u64 minor_blocks_inspected;
    u64 deferred_blocks_swept;
    bool heap_limit_exceeded;
    /** Poison reclaimed payloads when verification is enabled. */
    bool poison_on_free;
    /** Without the collector's finalizers, every dead cell reaches the sweep's finalizer. */
    bool finalize_every_dead_cell;
    /** GC helpers may trace objects and arrays while the mutator runs: new spare slots
     * must hold readable values. Off without helper threads or with
     * MAL_GC_CONCURRENT_OBJECTS=0. */
    bool concurrent_objects;
    /** A concurrent batch may be reading objects and arrays right now; structural
     * changes to old ones go through mal_heap_layout_begin, and the storage they
     * release through mal_heap_free_storage_raw. */
    bool layout_readers;
    bool gc_stats;
    /** Flipped at each major start; matching cells survived the current major. */
    u8 mark_color;
    /** Fresh cells remain live while an incremental sweep is in flight. Changed only
     * through mal_heap_set_black_alloc, which keeps `alloc_mark` in step. */
    bool black_alloc;
    /** The mark byte of a fresh block cell. */
    u8 alloc_mark;
    /** Something watches allocations, so compiled code may not take cells itself.
     * Changed only through mal_heap_set_cells_watched. */
    bool cells_watched;
    /** A free block may be MAL_GC_RECYCLED_KEPT; see mal_heap_return_kept_pages. */
    bool keeps_free_pages;
    /** `alloc_mark` where a cell's header word has it, for compiled code that takes a cell
     * from its class's cursor. Zero while it has to call the runtime for one; see
     * mal_heap_update_fresh_mark. */
    u32 fresh_mark;
    /** Bytes promoted immediately by allocation during this heap's major cycles. */
    usize black_alloc_bytes;
    /** Heap-lifetime root of this isolate's hidden-class transition tree. */
    MalShape *shape_root;
    /** Shapes that adding an object's names again may still create; the tree never frees one. */
    u32 shape_replay_budget;
    /** Public symbols that may still become shape keys, which the tree then retains. */
    u32 shape_symbol_budget;
    /** Canonical metadata keys reused by every native function allocation. */
    MalString *native_function_length_key;
    MalString *native_function_name_key;
    /**
     * The shape after adding `length` (and `name`) to a fresh function, per
     * script/native keys and naming. Every function repeats the same transitions,
     * whose lookup on the crowded root shape dominated closure creation.
     */
    struct {
        const MalShape *base;
        MalShape *shape;
    } function_metadata_shapes[4];
    /**
     * Prototype chains recently found to have no enumerable string key. A verdict holds
     * while the prototype-chain epoch (bumped by every structural prototype change)
     * and this heap's sweep epoch (an address is reused only across a sweep) match.
     */
    struct {
        const void *object;
        u64 chain_epoch;
        u32 heap_epoch;
    } for_in_silent_prototypes[4];
    /**
     * Where recent constructors keep `prototype` as an own data property: a function
     * shape with the property's slot, or the row handle of a dictionary function.
     * `instanceof` and `new` read the current value through them, so reassigning a
     * writable `prototype` needs no invalidation. Shapes are immutable and live as
     * long as the heap, and a row handle only answers while its row still holds the
     * `prototype` key, so no entry references a cell.
     */
    struct {
        const MalShape *shape;
        u32 slot;
    } constructor_prototype_shapes[4];
    const void *constructor_prototype_rows[2];
    u8 constructor_prototype_shape_next;
    u8 constructor_prototype_row_next;
    /**
     * Callable overflow tables found without an own @@hasInstance. Symbol keys only
     * live in overflow tables, and adding a row appends it, so the verdict holds while
     * the table's entry count and handle epoch match. A table is freed only by a sweep,
     * so the heap epoch keeps a reused address from matching.
     */
    struct {
        const struct MalTable *table;
        u64 handle_epoch;
        u32 entry_count;
        u32 heap_epoch;
    } has_instance_free_tables[4];
    u8 has_instance_free_next;
    /**
     * Overflow row handles of recent callables' own @@hasInstance. A read through a
     * handle only answers while the row at that index holds the @@hasInstance key in
     * the callable's own table, so deletion, compaction and a handle taken from
     * another table need no invalidation, and redefinition is read in place.
     */
    const void *has_instance_rows[2];
    u8 has_instance_row_next;
    /** Shapes with no accessor and no own `toJSON`; shapes are immortal and immutable. */
    const MalShape *json_plain_shapes[8];
    /** Prototypes whose chain has no `toJSON`, valid like for_in_silent_prototypes. */
    struct {
        const void *object;
        u64 chain_epoch;
        u32 heap_epoch;
    } json_plain_prototypes[4];
    u8 json_plain_prototype_next;
    /** Process-unique heap lifetime identity. Static native call caches use this
     * with epoch so exact object identities never cross VM lifetimes. */
    u64 identity;
    /** Bumped at the start of each sweep. Caches of raw cell addresses validate
     * the epoch before reuse because the sweep can free a cell and make its
     * address available for a different object. */
    u32 epoch;
    /** Test-only one-shot failure consumed by mal_heap_try_alloc. */
	bool fail_next_cell_allocation;
#if MAL_PERF_STATS
    // RAW injection rejects reuse too; chunk injection permits recovery from warm reserves.
    bool fail_next_raw_allocation;
    bool fail_next_chunk_allocation;
#endif
    /** Incremental-sweep cursor: the chunk + in-chunk block
     * index the lazy per-safepoint sweep has reached, and the survivor-byte total
     * accumulated so far this sweep. Set by mal_heap_sweep_begin; advanced by
     * mal_heap_sweep_step until the cursor is exhausted (the cycle is done). Only
     * the chunks that existed at begin are walked — chunks prepended during the
     * sweep hold only black-allocated (mid-cycle) cells, which are never garbage
     * this cycle, so skipping them is correct. */
    MalGcChunk *sweep_chunk;
    usize sweep_block;
    MalGcLarge *sweep_large;
    usize sweep_live_bytes;
    /** Separates cursor accounting from the independently wrapping identity epoch. */
    u64 sweep_epoch;
    bool sweeping;
#if MAL_REALMS
    /** Cached back-pointer to the VM's current realm, kept in lockstep with
     * vm->current_realm by mal_realm_switch. Objects with a realm slot can stamp
     * the allocating realm from MalHeap alone. Realms belong to the VM. */
    MalRealm *current_realm;
#endif
} MalHeap;

/** Native stores that cells own and their finalizers free, which pace collection
 * apart from the allocation clock. */
static inline usize mal_heap_backing_store_bytes(const MalHeap *heap) {
    return heap->current_usage.array_buffer_bytes + heap->current_usage.code_bytes;
}

static inline bool mal_heap_over_limit(const MalHeap *heap) {
    return heap->max_heap_bytes != 0 &&
        heap->current_usage.managed_owned_bytes + heap->current_usage.raw_owned_bytes +
            mal_heap_backing_store_bytes(heap) > heap->max_heap_bytes;
}

/** Mutator-only capacity sample: RAW includes class slack; block reserves include
 * headers, and chunk mappings exclude LOS allocations and resident memory. */
typedef struct MalHeapUsage {
    usize raw_owned_bytes;
    usize managed_owned_bytes;
    usize managed_large_bytes;
    usize managed_free_cell_bytes;
    usize raw_free_cell_bytes;
    // Unowned reserve includes headers and overlaps the free-cell and bump-capacity totals.
    usize raw_warm_block_bytes;
    usize bump_free_bytes;
    usize recycled_block_bytes;
    usize decommitted_block_bytes;
    usize unclaimed_chunk_bytes;
    usize chunk_mapped_bytes;
} MalHeapUsage;

/**
 * Runtime heap allocation kinds that may be boxed into a MalValue.
 */
typedef enum MalHeapType : u8 {
    /**
     * Primitive wrapper exotic objects (new String/Number/Boolean(...),
     * Object(primitive)) holding a [[PrimitiveData]] slot. See
     * primitive_wrapper_object.h.
     */
    MAL_HEAP_PRIMITIVE_WRAPPER_OBJECT,
    MAL_HEAP_STRING,
    MAL_HEAP_SYMBOL,
    /** Immutable BigInt limbs are leaf data, either inline or trailing their cell. */
    MAL_HEAP_BIGINT,
    MAL_HEAP_OBJECT,
    /** Arguments object with an optional formal-parameter map. */
    MAL_HEAP_ARGUMENTS_OBJECT,
#if MAL_REALMS
    /**
     * ShadowRealm instances (MalShadowRealmObject): an ordinary object holding a
     * raw pointer to its VM-owned shadow realm. See shadow_realm_object.h.
     */
    MAL_HEAP_SHADOW_REALM_OBJECT,
#endif
    MAL_HEAP_FUNCTION_OBJECT,
    MAL_HEAP_NATIVE_FUNCTION_OBJECT,
    MAL_HEAP_BOUND_FUNCTION_OBJECT,
    MAL_HEAP_ARRAY_OBJECT,
    MAL_HEAP_MAP_OBJECT,
    MAL_HEAP_SET_OBJECT,
    /**
     * Built-in iterator instances (MalIteratorObject) for the Map/Set/Array/
     * String iteration methods.
     */
    MAL_HEAP_ITERATOR_OBJECT,
    /**
     * Generator instances (MalGeneratorObject) holding a suspended frame.
     */
    MAL_HEAP_GENERATOR_OBJECT,
    /** Internal ordinary async activation; it has no JavaScript object state. */
    MAL_HEAP_ASYNC_FUNCTION_STATE,
    /**
     * ArrayBuffer / SharedArrayBuffer backing store (MalArrayBufferObject).
     */
    MAL_HEAP_ARRAY_BUFFER_OBJECT,
    /**
     * TypedArray views (MalTypedArrayObject; the kind field discriminates).
     */
    MAL_HEAP_TYPED_ARRAY_OBJECT,
    /**
     * DataView instances (MalDataViewObject).
     */
    MAL_HEAP_DATA_VIEW_OBJECT,
    /**
     * Promise instances (MalPromiseObject): state, settled result, and the
     * pending fulfill/reject reaction lists.
     */
    MAL_HEAP_PROMISE_OBJECT,
    /**
     * DisposableStack / AsyncDisposableStack instances and compiler-owned
     * lexical disposal capabilities. Their resource records live in one traced
     * LIFO vector. See builtin_disposable_stack.h.
     */
    MAL_HEAP_DISPOSABLE_STACK_OBJECT,
    /**
     * Iterator Helper instances (map/filter/take/drop/flatMap results +
     * Iterator.from wrappers): MalIteratorHelperObject, carrying the lazy
     * transform state so next/return live on %IteratorHelperPrototype%.
     */
    MAL_HEAP_ITERATOR_HELPER_OBJECT,
    /**
     * ES Module Namespace exotic objects (`import * as ns`): null prototype,
     * non-extensible, with live string-keyed exports (read from global slots)
     * plus a @@toStringTag of "Module". See module_namespace_object.h.
     */
    MAL_HEAP_MODULE_NAMESPACE_OBJECT,
    /**
     * Proxy exotic objects (MalProxyObject): a [[ProxyTarget]] + [[ProxyHandler]]
     * pair whose meta-object-protocol operations are routed through handler traps.
     * Revoking sets both to null. See proxy_object.h.
     */
    MAL_HEAP_PROXY_OBJECT,
    /**
     * Date instances (MalDateObject): an ordinary object plus the [[DateValue]]
     * internal slot (a time value in ms since the epoch, or NaN). See
     * date_object.h.
     */
    MAL_HEAP_DATE_OBJECT,
    /** Temporal instances: one ordinary-object shell around a temporal_rs handle. */
    MAL_HEAP_TEMPORAL_OBJECT,
    /**
     * Intl service instances (MalIntlObject): Intl.Locale and the formatter
     * objects, holding an (optional) Rust-owned ICU4X handle + per-kind data.
     * See intl_object.h.
     */
    MAL_HEAP_INTL_OBJECT,
    /**
     * RegExp instances (MalRegExpObject): an ordinary object plus the compiled
     * regress matcher handle + [[OriginalSource]]/[[OriginalFlags]]. See
     * regexp_object.h.
     */
    MAL_HEAP_REGEXP_OBJECT,
    /**
     * RegExp String Iterator instances (MalRegExpStringIteratorObject): the
     * iterator returned by RegExp.prototype[@@matchAll] / String.prototype.matchAll.
     */
    MAL_HEAP_REGEXP_STRING_ITERATOR_OBJECT,

    /*
     * GC reservations (Phase 0). No structs/handling yet; the discriminators
     * exist so the future per-type metadata table (trace/finalize dispatch) can
     * be keyed on a complete MalHeapType space.
     */

    /**
     * Closure environment (MalEnv). A first-class GC cell once the collector
     * exists; today MalEnv embeds no header (vm.h).
     */
    MAL_HEAP_ENV,
    /**
     * Hidden-class shape descriptor (MalShape): the interned key->slot layout
     * shared by objects with the same structure.
     */
    MAL_HEAP_SHAPE,
    /**
     * WeakRef instances (target held weakly, nulled when the target dies). Not
     * built yet.
     */
    MAL_HEAP_WEAK_REF_OBJECT,
    /**
     * FinalizationRegistry instances (weak targets, strong held values + cleanup
     * callback). Not built yet.
     */
    MAL_HEAP_FINALIZATION_REGISTRY_OBJECT,

    /**
     * WinterTC fetch Response (MalResponseObject): status + an owned UTF-8 body
     * byte buffer. Freed by the GC finalizer. See runtime/web_response_object.h.
     */
    MAL_HEAP_RESPONSE_OBJECT,
    /**
     * WinterTC fetch Request (MalRequestObject): method/url own-properties + an
     * (optional) owned body byte buffer. See runtime/web_request_object.h.
     */
    MAL_HEAP_REQUEST_OBJECT,
    /**
     * WinterTC fetch Headers (MalHeadersObject): an ordered, case-insensitive list
     * of (name, value) string pairs. Traced + finalized via registered hooks. See
     * runtime/web_headers_object.h.
     */
    MAL_HEAP_HEADERS_OBJECT,
    /** Iterator over a live Headers list. See runtime/web_headers_object.h. */
    MAL_HEAP_HEADERS_ITERATOR_OBJECT,
    /** WHATWG Blob: immutable owned bytes and a normalized MIME type. */
    MAL_HEAP_BLOB_OBJECT,
    /** WHATWG FormData: an ordered list of string/blob entries. */
    MAL_HEAP_FORM_DATA_OBJECT,
    /** Iterator over a live FormData entry list. */
    MAL_HEAP_FORM_DATA_ITERATOR_OBJECT,
    /**
     * WHATWG URL (MalUrlObject): wraps an opaque ada-url handle, freed by the GC
     * finalizer via mal_url_free. See runtime/web_url_object.h.
     */
    MAL_HEAP_URL_OBJECT,
    /**
     * WHATWG URLSearchParams (MalUrlSearchParamsObject): an ordered list of
     * (name, value) string pairs. Traced + finalized via registered hooks. See
     * runtime/web_url_object.h.
     */
    MAL_HEAP_URL_SEARCH_PARAMS_OBJECT,
    /**
     * Iterator over a live URLSearchParams list. The iterator strongly retains
     * its params object, which in turn retains an associated URL when present.
     */
    MAL_HEAP_URL_SEARCH_PARAMS_ITERATOR_OBJECT,
    /**
     * DOM EventTarget / AbortSignal instances (MalEventTargetObject): an ordinary
     * object plus a native (type, callback, once) listener list. Traced + finalized
     * via registered hooks. AbortSignal state (aborted/reason) rides as own
     * properties. See runtime/web_events_object.h.
     */
    MAL_HEAP_EVENT_TARGET_OBJECT,
    /**
     * WHATWG default readable-stream objects. A private kind tag distinguishes
     * ReadableStream, ReadableStreamDefaultController, and
     * ReadableStreamDefaultReader instances. See runtime/web_readable_stream_object.h.
     */
    MAL_HEAP_READABLE_STREAM_OBJECT,
    /**
     * node:zlib decompressor state: an ordinary object wrapping one opaque Rust
     * codec handle. See runtime/node_zlib_object.h.
     */
    MAL_HEAP_NODE_ZLIB_OBJECT,
    /**
     * node:stream ReadableState/WritableState: an ordinary object whose flags live in
     * native fields behind prototype accessors. See runtime/node_stream.c.
     */
    MAL_HEAP_NODE_STREAM_STATE_OBJECT,
    /** node:sqlite DatabaseSync instances. See runtime/node_sqlite_object.h. */
    MAL_HEAP_NODE_SQLITE_DATABASE_OBJECT,
    /** node:sqlite StatementSync instances. See runtime/node_sqlite_object.h. */
    MAL_HEAP_NODE_SQLITE_STATEMENT_OBJECT,
    /** node:sqlite StatementSync.iterate() iterators. See runtime/node_sqlite_object.h. */
    MAL_HEAP_NODE_SQLITE_ITERATOR_OBJECT,
    /** node:sqlite Session instances. See runtime/node_sqlite_object.h. */
    MAL_HEAP_NODE_SQLITE_SESSION_OBJECT,
    /** node:sqlite SQLTagStore instances. See runtime/node_sqlite_object.h. */
    MAL_HEAP_NODE_SQLITE_TAG_STORE_OBJECT,
    /** node:fs/promises FileHandle instances. See runtime/node_fs_object.h. */
    MAL_HEAP_NODE_FS_FILE_HANDLE_OBJECT,
    /** Handles to C library resources. See runtime/mal_ffi.c. */
    MAL_HEAP_FFI_HANDLE_OBJECT,
    /**
     * Internal immutable AsyncLocalStorage context frame. This is not exposed to
     * JavaScript; it is boxed only while carried by native closure slots.
     */
    MAL_HEAP_ASYNC_CONTEXT,
    /** Internal mutable state for one AsyncLocalStorage instance. */
    MAL_HEAP_ASYNC_LOCAL_STORAGE_STATE,
    /** Internal captured execution context for one AsyncResource instance. */
    MAL_HEAP_ASYNC_RESOURCE_STATE,
    /** Private mutable state for AsyncLocalStorage.withScope() results. */
    MAL_HEAP_ASYNC_RUN_SCOPE_STATE,
    /** Internal traced frontier for string traversal across JavaScript reentry. */
    MAL_HEAP_STRING_CURSOR,
    MAL_HEAP_WEAK_MAP_OBJECT,
    MAL_HEAP_WEAK_SET_OBJECT,
    /** Private aggregation state retained by typed Promise.all reactions. */
    MAL_HEAP_PROMISE_COMBINATOR_STATE,
    /** A node:fs Dir with a finalizable directory stream and its buffered entries. */
    MAL_HEAP_NODE_FS_DIR_OBJECT,
    MAL_HEAP_URL_PATTERN_OBJECT,
    /** A decoded node:crypto asymmetric key, held privately by its KeyObject or CryptoKey. */
    MAL_HEAP_NODE_CRYPTO_KEY_OBJECT,

    MAL_HEAP_DYNAMIC_CODE,
    MAL_HEAP_DYNAMIC_STACK,
    MAL_HEAP_PROPERTY_ACCESSORS,

    /**
     * Sentinel: number of distinct heap types. Must stay last. Sizes the baked
     * per-type GC metadata table. Not a usable type tag.
     */
    MAL_HEAP_TYPE_COUNT,
} MalHeapType;

/**
 * Storage class of a pointer-boxed value.
 *
 * DYNAMIC objects come from the heap allocator and will be owned by the GC once
 * it exists. IMMORTAL objects live in static storage (compile-time constants
 * baked into the program image): they are never freed, and a future GC neither
 * collects them nor traces through them as owned. The boundary is defined here
 * so the eventual GC is correct-by-construction for constants.
 */
typedef enum MalHeapStorage : u8 {
    MAL_HEAP_STORAGE_DYNAMIC,
    MAL_HEAP_STORAGE_IMMORTAL,
} MalHeapStorage;

/**
 * Generation, block residence, and alternating major color share one atomic byte.
 * Only the allocator sets BLOCK; every later mark write preserves it. A reclaimed
 * block cell keeps its stale mark, so only the block's free-cell bitmap tells it
 * apart from a live one.
 */
typedef enum MalHeapMark {
    MAL_MARK_OLD = 1,
    MAL_MARK_BLOCK = 2,
    MAL_MARK_COLOR = 4,
    /* A seqlock for helpers that read an object or array while the mutator runs: the
     * mutator holds BUSY across a structural change and leaves the version above it
     * incremented. Only mal_heap_layout_begin/end write these bits. */
    MAL_MARK_LAYOUT_BUSY = 8,
    MAL_MARK_LAYOUT_BITS = 0xf8,
} MalHeapMark;

static inline bool mal_heap_mark_is_old(u8 mark) {
    return (mark & MAL_MARK_OLD) != 0;
}

static inline bool mal_heap_mark_is_current(u8 mark, u8 color) {
    return (mark & MAL_MARK_COLOR) == color;
}

/**
 * Common header stored at the start of every pointer-boxed heap allocation.
 *
 * `type` and `storage` are u8-backed enums and `mark` a u8, so the header is
 * 3 bytes (align 1) and any embedder's first pointer follows in the same 8-byte
 * word rather than after a 4-byte-enum-padded 12-byte header.
 *
 * The `dirty` byte records full or dense-array-range remembered-set membership:
 * the generational write barrier sets it (and links the cell on the remembered
 * set) when an old cell is written with a
 * young pointer, so the minor collector traces that cell without re-marking the
 * whole old generation. The 4th byte it occupies falls in the padding every
 * embedder already carries after the header (MalObject packs its flags into one
 * byte, leaving the rest of the word slack), so `dirty` grows neither the header
 * nor the cell and never shifts the free-list link.
 */
typedef enum MalRememberedState : u8 {
    MAL_REMEMBERED_CLEAN,
    MAL_REMEMBERED_FULL,
    MAL_REMEMBERED_ARRAY_RANGE,
} MalRememberedState;

typedef struct MalHeapHeader {
    MalHeapType type;
    MalHeapStorage storage;
    _Atomic(u8) mark;
    MalRememberedState dirty;
} MalHeapHeader;

/**
 * Static initializer for the header of an immortal (statically allocated)
 * value. Used by the emitted program image for baked string/bigint constants.
 */
#define MAL_HEAP_HEADER_IMMORTAL(heap_type) \
    { .type = (heap_type), .storage = MAL_HEAP_STORAGE_IMMORTAL }

/**
 * Create a new heap runtime instance.
 *
 * If capacity is 0, a default capacity is used.
 */
void mal_heap_init(MalHeap *heap, usize capacity);
void mal_heap_begin_major(MalHeap *heap);

/**
 * Destroy a heap runtime instance.
 */
void mal_heap_free(MalHeap *heap);
MalHeapUsage mal_heap_usage(const MalHeap *heap);

/** Return the pages that free blocks kept since the last major, for when the mutator stops. */
void mal_heap_return_kept_pages(MalHeap *heap);

/**
 * Return every free block's pages to the OS, so they leave the resident set and not
 * only the physical footprint as a major's page return does. A block that is reused
 * later costs fresh page faults, so call this when the isolate's allocation rate is
 * about to drop, after a full collection. Does nothing while a sweep is in progress.
 * Returns the bytes released.
 */
usize mal_heap_release_free_blocks(MalHeap *heap);

/** Allocated cells by heap type and size class, for the MAL_HEAP_CENSUS diagnostic.
 * Slot MAL_GC_NUM_SIZE_CLASSES holds large-object-space allocations. RAW buffers
 * carry no header, so they are counted by size class only. */
typedef struct MalHeapCensus {
    u32 class_cell_size[MAL_GC_NUM_SIZE_CLASSES];
    /** Managed blocks bound to each class and their free cells: the class's
     * fragmentation, which no other class can reuse until a block empties. */
    u64 class_blocks[MAL_GC_NUM_SIZE_CLASSES];
    u64 class_free_cells[MAL_GC_NUM_SIZE_CLASSES];
    u64 cells[MAL_HEAP_TYPE_COUNT][MAL_GC_NUM_SIZE_CLASSES + 1];
    u64 large_bytes[MAL_HEAP_TYPE_COUNT];
    u64 raw_count[MAL_GC_NUM_SIZE_CLASSES + 1];
    u64 raw_bytes[MAL_GC_NUM_SIZE_CLASSES + 1];
} MalHeapCensus;

/** Count every allocated cell without disturbing allocation state. Cells that died
 * since the last sweep are still counted. */
void mal_heap_census(const MalHeap *heap, MalHeapCensus *census);
MalHeapCurrentUsage mal_heap_current_usage(const MalHeap *heap);
void mal_heap_array_buffer_acquire(MalHeap *heap, usize bytes);
void mal_heap_array_buffer_release(MalHeap *heap, usize bytes);
void mal_heap_code_acquire(MalHeap *heap, usize bytes);
void mal_heap_code_release(MalHeap *heap, usize bytes);

/* A helper can obtain a newborn cell through a plain slot store during a concurrent
 * batch. Its acquire of the birth mark orders the allocator's earlier clear. The
 * release fence orders the mark itself before publication of the pointer. */
static inline void mal_heap_header_init(
    MalHeapHeader *cell, MalHeapType type, MalHeapStorage storage, u8 mark, bool readers
) {
    cell->type = type;
    cell->storage = storage;
    cell->dirty = MAL_REMEMBERED_CLEAN;
    atomic_store_explicit(&cell->mark, mark, memory_order_release);
    if (__builtin_expect(readers, 0)) atomic_thread_fence(memory_order_release);
}

/** Return every cursor's unclaimed cells to their blocks. Anything that reads the
 * cell bitmaps or changes how fresh cells are marked runs this first. */
void mal_heap_retire_cursors(MalHeap *heap);

/** Leave one cell at the cursor of each class in use, for compiled code to take. The next
 * allocation of the class then calls the runtime again. */
void mal_heap_offer_cells(MalHeap *heap);

/** Settle whether compiled code may take cells itself, and how it marks them. Runs after
 * any change to what it reads: a cell that helpers may be reading needs the fence of
 * mal_heap_header_init, and an injected failure has to meet the allocation it is for. A
 * runtime that counts or samples allocations has to see them all. */
static inline void mal_heap_update_fresh_mark(MalHeap *heap) {
#if MAL_PROFILE || MAL_PERF_STATS || MAL_OPERATION_ASSERTIONS
    heap->fresh_mark = 0;
#else
    heap->fresh_mark =
        heap->cells_watched || heap->layout_readers || heap->fail_next_cell_allocation ? 0
        : (u32) (heap->alloc_mark | MAL_MARK_BLOCK) << (8 * offsetof(MalHeapHeader, mark));
#endif
}

static inline void mal_heap_set_layout_readers(MalHeap *heap, bool readers) {
    heap->layout_readers = readers;
    mal_heap_update_fresh_mark(heap);
}

static inline void mal_heap_set_fail_next_cell(MalHeap *heap, bool fail) {
    heap->fail_next_cell_allocation = fail;
    mal_heap_update_fresh_mark(heap);
}

/** Settle whether every allocation of compiled code calls the runtime. */
static inline void mal_heap_set_cells_watched(MalHeap *heap, bool watched) {
    heap->cells_watched = watched;
    mal_heap_update_fresh_mark(heap);
}

/** Change black allocation; fresh cells are marked old while it is set. */
void mal_heap_set_black_alloc(MalHeap *heap, bool black_alloc);

/**
 * Read the type tag from a heap allocation header.
 */
MalHeapType mal_heap_header_type(const MalHeapHeader *header);

/* Out-of-line managed allocation: cursor refills, large cells, profiling and
 * injected failures. Callers use mal_heap_alloc and mal_heap_try_alloc. */
void *mal_heap_alloc_slow(MalHeap *heap, usize alloc_size, MalHeapType type);
void *mal_heap_try_alloc_slow(MalHeap *heap, usize alloc_size, MalHeapType type);

/**
 * Allocate raw heap storage without initializing a heap header. Returns an
 * owner-held buffer (a RAW cell, or LOS for large buffers).
 */
void *mal_heap_alloc_raw(MalHeap *heap, usize alloc_size);

/** Raw allocation with a stable profiler family; equivalent when profiling is off. */
void *mal_heap_alloc_raw_profiled(MalHeap *heap, usize alloc_size, u8 profile_family);

/** Fallible raw-buffer allocation. Does not mutate the VM completion or abort. */
void *mal_heap_try_alloc_raw(MalHeap *heap, usize alloc_size);

/** Fallible raw allocation with a stable profiler family. */
void *mal_heap_try_alloc_raw_profiled(MalHeap *heap, usize alloc_size, u8 profile_family);

/** Cell payload capacity and allocation charge for a request of this size. */
usize mal_heap_allocation_charge(usize alloc_size);

/** Count separately owned backing bytes toward process pressure and the mutator allocation clock. */
void mal_heap_charge_external(MalHeap *heap, usize bytes);

/** Actual payload capacity of a live buffer returned by mal_heap_alloc_raw. */
usize mal_heap_raw_capacity(MalHeap *heap, const void *ptr);

// Empty noncurrent blocks recycle immediately; one current reserve per class survives until major trim.
// An object's or array's own storage goes through mal_heap_free_storage_raw instead.
void gc_free_raw(MalHeap *heap, void *ptr);

/**
 * Free the field buffer or element vector of a live object or array. GC helpers may be
 * reading an old owner's storage while a concurrent batch is outstanding, so such a
 * buffer is retired instead: it stays intact until mal_heap_release_retired_raw. Every
 * release of storage a helper can reach from an object or array comes through here or
 * mal_heap_grow_storage_raw; dead cells and other owners free theirs at once.
 */
void mal_heap_free_storage_raw(MalHeap *heap, const MalHeapHeader *owner, void *ptr);

/**
 * Grow the field buffer or element vector of a live object or array to `new_size`
 * bytes, keeping its first `keep` bytes. While GC helpers trace objects concurrently
 * (`concurrent_objects`), the bytes after `keep` read as zero, which is +0 and never a
 * heap value, and a large buffer's tail stays untouched until it is used. A buffer the
 * growth moves away from is released through mal_heap_free_storage_raw.
 */
void *mal_heap_grow_storage_raw(
    MalHeap *heap, const MalHeapHeader *owner, void *ptr, usize keep, usize new_size,
    u8 profile_family);

/** Free every retired buffer once no GC helper can read them; returns how many. */
usize mal_heap_release_retired_raw(MalHeap *heap);

/**
 * Grow (or shrink) a raw buffer previously returned by mal_heap_alloc_raw,
 * preserving its contents. A grow past an in-block cell's size class allocates,
 * copies, and frees; large buffers use realloc. A request that still fits the
 * current capacity returns it unchanged. `ptr == nullptr` allocates fresh.
 * Owner-held only (no header).
 */
void *gc_realloc_raw(MalHeap *heap, void *ptr, usize new_size);

/** Raw grow with a stable profiler family for any newly allocated replacement. */
void *gc_realloc_raw_profiled(MalHeap *heap, void *ptr, usize new_size, u8 profile_family);

/** Fallible raw growth; failure leaves the existing buffer and ownership intact. */
void *mal_heap_try_realloc_raw_profiled(
    MalHeap *heap, void *ptr, usize new_size, u8 profile_family);

/** Finalizer applied to a dead cell during the sweep (frees owned buffers). */
typedef void (*MalHeapFinalizeFn)(MalHeapHeader *cell);

/** Prefetches the storage a dead owner's finalizer releases first. It may read the
 * owner's own cell, never anything it points to, and writes nothing. */
typedef void (*MalHeapPrefetchFn)(const MalHeapHeader *cell);

/**
 * Reclaim managed cells whose major color does not match. Finalize dead cells,
 * return block cells to their bitmaps, and release managed large cells. Matching
 * survivors become old. The caller must complete marking and weak processing first.
 */
void mal_heap_sweep(MalHeap *heap, MalHeapFinalizeFn finalize);

/** Reclaim the young cells a minor mark left unmarked. Marking must have reported
 * every young survivor through mal_heap_note_minor_survivor. Dead cells that own
 * nothing return to their bitmaps at once; dead owners keep their cells, unclaimable,
 * until mal_heap_sweep_deferred finalizes them, unless every dead cell finalizes, which
 * keeps the whole sweep in this call. `live_bytes` is exact on return, and the sweep
 * reads no dead cell. An empty block outside the current allocation block can be
 * reused by any size class. Its pages stay warm until a major. Returns the managed
 * bytes reclaimed before deferred finalizers run. */
usize mal_heap_sweep_minor(MalHeap *heap, MalHeapFinalizeFn finalize);

/**
 * Finalize the dead owners minors deferred, a block at a time, until at least
 * `max_cells` were finalized; `(usize)-1` finishes them all. Returns true when none
 * remain. A deferred owner is unreachable, so it may wait across later minors; a major
 * sweep finalizes the deferred owners of every block it reaches. Finalizers run here
 * outside a collection, so they must not dereference other managed cells, which may
 * already have been reclaimed and reused. `prefetch` runs on each owner a few owners
 * before its finalizer.
 */
bool mal_heap_sweep_deferred(
    MalHeap *heap, MalHeapFinalizeFn finalize, MalHeapPrefetchFn prefetch, usize max_cells);

/**
 * Begin an incremental sweep: bump the epoch (before any
 * cell can be reused), clear the reclaimed-cell free lists (rebuilt as blocks are
 * swept), and point the cursor at the first block. Call once at the remark→sweep
 * transition, then drive mal_heap_sweep_step until it returns true.
 */
void mal_heap_sweep_begin(MalHeap *heap);

/**
 * Budget counts every visited block, including RAW and recycled blocks, plus
 * large records. Managed blocks and finalizers remain indivisible. Returns true
 * when both cursors finish; `(usize)-1` completes synchronously. New large cells
 * are charged at allocation and stay ahead of the cursor. Requires a prior
 * mal_heap_sweep_begin.
 */
bool mal_heap_sweep_step(MalHeap *heap, MalHeapFinalizeFn finalize, usize max_blocks);

/** Call `visit` on every allocated managed cell. Used by the heap verifier to
 * re-examine each cell's edges after marking. */
void mal_heap_walk_cells(MalHeap *heap, MalHeapFinalizeFn visit);

/** Finalize every allocated managed cell regardless of reachability and reclaim it,
 * so a second call is a no-op. Teardown only. */
void mal_heap_finalize_all(MalHeap *heap, MalHeapFinalizeFn finalize);

typedef struct MalHeapLargeRange MalHeapLargeRange;

/**
 * Address-to-cell lookup for conservative native stack roots. It is built per
 * root scan: large cells are indexed then, and the heap must not allocate or
 * sweep while it is in use.
 */
typedef struct MalHeapCellIndex {
    const MalHeap *heap;
    uptr chunk_low;
    uptr chunk_high;
    MalHeapLargeRange *large;
    usize large_count;
} MalHeapCellIndex;

void mal_heap_cell_index_init(MalHeap *heap, MalHeapCellIndex *index);
void mal_heap_cell_index_free(MalHeapCellIndex *index);

/** The allocated, unreclaimed managed cell containing `address`, or nullptr. */
MalHeapHeader *mal_heap_cell_index_find(const MalHeapCellIndex *index, uptr address);

/* Size classes are 16-byte steps up to 128 bytes, then four per power-of-two band. */
static inline __attribute__((always_inline)) u32 mal_heap_size_class(usize size) {
    if (size <= 128) return size == 0 ? 0 : (u32) ((size + 15) >> 4) - 1;
    u32 band = 63u - (u32) __builtin_clzll((unsigned long long) (size - 1));
    return 8u + (band - 7u) * 4u + (u32) ((size - 1 - ((usize) 1 << band)) >> (band - 2u));
}

static inline MalGcBlock *mal_heap_cell_block(const void *cell) {
    return (MalGcBlock *) ((uptr) cell & ~(uptr) (MAL_GC_BLOCK_SIZE - 1));
}

static_assert((u64) MAL_GC_BLOCK_SIZE * MAL_GC_LARGE_THRESHOLD < (UINT64_C(1) << 32),
    "reciprocal rounding must stay below a fraction of one cell");

/* For an offset within the block, rounding the reciprocal up contributes less
 * than 1 / cell_size to the product. This yields the floor for interior roots too. */
static inline usize mal_heap_block_cell_index(const MalGcBlock *block, usize offset) {
    return ((offset - MAL_GC_CELL_DATA_OFFSET) * (u64) block->cell_reciprocal) >> 32;
}

static inline usize mal_heap_cell_index(const MalGcBlock *block, const void *cell) {
    return mal_heap_block_cell_index(block, (uptr) cell & (MAL_GC_BLOCK_SIZE - 1));
}

/* The cell `offset` bytes into `block`, formed from the header address and an opaque
 * offset so the compiler never materializes a pointer into the middle of another
 * cell, which a spill could leave behind as a conservative root. */
static inline __attribute__((always_inline)) MalHeapHeader *mal_heap_block_cell_at(
    const MalGcBlock *block, usize offset
) {
    __asm__("" : "+r"(offset));
    return (MalHeapHeader *) ((uptr) block + offset);
}

static inline __attribute__((always_inline)) MalHeapHeader *mal_heap_block_cell(
    const MalGcBlock *block, usize index
) {
    return mal_heap_block_cell_at(block, MAL_GC_CELL_DATA_OFFSET + index * block->cell_size);
}

/* The offset is folded into the tagged address before decoding so no intermediate
 * pointer to another cell can spill onto the conservative stack. */
static inline __attribute__((always_inline)) MalHeapHeader *mal_heap_cursor_cell(
    const MalHeapCellCursor *cursor, usize offset
) {
    u64 address = cursor->tagged_word_address + offset;
    __asm__("" : "+r"(address));
    return (MalHeapHeader *) (uptr) (address & ~MAL_GC_CURSOR_ADDRESS_TAG);
}

#if MAL_OPERATION_ASSERTIONS
u64 mal_heap_allocation_epoch(void);
void mal_heap_cell_stamp_allocation(const MalHeapHeader *cell);
u64 mal_heap_cell_allocation_epoch(const MalHeapHeader *cell);
#endif

static inline u8 mal_heap_mark_load(const MalHeapHeader *header) {
    return atomic_load_explicit(&header->mark, memory_order_relaxed);
}

/* Set once any isolate traces objects concurrently, so mutator paths skip the per-heap
 * checks below with a single load in processes without GC helpers. */
extern _Atomic bool mal_heap_concurrent_objects_enabled;
static inline bool mal_heap_concurrent_objects_possible(void) {
    return atomic_load_explicit(&mal_heap_concurrent_objects_enabled, memory_order_relaxed);
}

/**
 * Bracket a change that moves, retypes or frees the traced slots of an object or array
 * (its storage kind, sidecar, field buffer, element vector, or an in-place permutation)
 * while GC helpers may be reading it. Pass the token to mal_heap_layout_end, even when a
 * safepoint ran in between. Helpers read young cells only while the mutator is parked,
 * and a cell already inside a bracket stays in the outer one.
 */
static inline bool mal_heap_layout_begin(MalHeap *heap, MalHeapHeader *cell) {
    if (!heap->layout_readers) return false;
    u8 mark = mal_heap_mark_load(cell);
    if (!mal_heap_mark_is_old(mark) || (mark & MAL_MARK_LAYOUT_BUSY) != 0) return false;
    __atomic_store_n(&heap->layout_epoch, heap->layout_epoch + 1, __ATOMIC_RELAXED);
    atomic_fetch_add_explicit(&cell->mark, (u8) MAL_MARK_LAYOUT_BUSY, memory_order_relaxed);
    // A helper that reads any store after this one also sees BUSY when it validates.
    atomic_thread_fence(memory_order_release);
    return true;
}

static inline void mal_heap_layout_end(MalHeapHeader *cell, bool begun) {
    // Adding BUSY again clears it and carries into the version bits.
    if (begun) {
        atomic_fetch_add_explicit(&cell->mark, (u8) MAL_MARK_LAYOUT_BUSY, memory_order_release);
    }
}

/**
 * Whether a dead cell of this type may own storage outside its cell. Types whose cells
 * start owning nothing report storage they gain through mal_heap_cell_needs_finalizer;
 * the other non-owning types never own any. Mirrors the
 * collector's finalizer, so a type that gains owned state there must either return
 * true here or report it.
 */
static inline bool mal_heap_type_finalizes_at_birth(MalHeapType type) {
    switch (type) {
        case MAL_HEAP_STRING:
        case MAL_HEAP_ITERATOR_OBJECT:
        case MAL_HEAP_SYMBOL:
        case MAL_HEAP_PROPERTY_ACCESSORS:
        case MAL_HEAP_BIGINT:
        case MAL_HEAP_ENV:
        case MAL_HEAP_PROMISE_COMBINATOR_STATE:
        case MAL_HEAP_ASYNC_CONTEXT:
        case MAL_HEAP_ASYNC_LOCAL_STORAGE_STATE:
        case MAL_HEAP_ASYNC_RESOURCE_STATE:
        case MAL_HEAP_ASYNC_RUN_SCOPE_STATE:
        case MAL_HEAP_OBJECT:
        case MAL_HEAP_ARGUMENTS_OBJECT:
        case MAL_HEAP_FUNCTION_OBJECT:
        case MAL_HEAP_NATIVE_FUNCTION_OBJECT:
        case MAL_HEAP_BOUND_FUNCTION_OBJECT:
        case MAL_HEAP_PRIMITIVE_WRAPPER_OBJECT:
        case MAL_HEAP_TYPED_ARRAY_OBJECT:
        case MAL_HEAP_DATA_VIEW_OBJECT:
        case MAL_HEAP_PROXY_OBJECT:
        case MAL_HEAP_DATE_OBJECT:
        case MAL_HEAP_ARRAY_BUFFER_OBJECT:
        case MAL_HEAP_PROMISE_OBJECT:
        case MAL_HEAP_GENERATOR_OBJECT:
        case MAL_HEAP_ASYNC_FUNCTION_STATE:
#if !MAL_PERF_STATS
        // Stats builds count every Array, Map and Set finalization.
        case MAL_HEAP_ARRAY_OBJECT:
        case MAL_HEAP_MAP_OBJECT:
        case MAL_HEAP_SET_OBJECT:
#endif
            return false;
        default:
            return true;
    }
}

/** Set once a finalizer is registered for a type that does not finalize from birth,
 * such as a test observing ordinary object deaths. Every dead cell then reaches the
 * sweep's finalizer. */
extern _Atomic bool mal_heap_every_dead_cell_finalizes;

/** Record that a managed cell now owns storage its finalizer must release. Large
 * cells are settled by type at their sweep, and unmanaged headers are never swept. */
static inline void mal_heap_cell_needs_finalizer(MalHeapHeader *cell) {
    if ((mal_heap_mark_load(cell) & MAL_MARK_BLOCK) == 0) return;
    MalGcBlock *block = mal_heap_cell_block(cell);
    usize index = mal_heap_cell_index(block, cell);
    block->finalizable[index / 64] |= UINT64_C(1) << (index % 64);
}

/** Withdraw a mal_heap_cell_needs_finalizer report once the cell owns nothing again,
 * so its death skips the finalizer. */
static inline void mal_heap_cell_owns_nothing(MalHeapHeader *cell) {
    if ((mal_heap_mark_load(cell) & MAL_MARK_BLOCK) == 0) return;
    MalGcBlock *block = mal_heap_cell_block(cell);
    usize index = mal_heap_cell_index(block, cell);
    block->finalizable[index / 64] &= ~(UINT64_C(1) << (index % 64));
}

/** Report a young cell the minor mark reached. */
static inline void mal_heap_note_minor_survivor(MalHeapHeader *cell, u8 mark) {
    if ((mark & MAL_MARK_BLOCK) == 0) return;
    MalGcBlock *block = mal_heap_cell_block(cell);
    usize index = mal_heap_cell_index(block, cell);
    block->young_cells[index / 64] &= ~(UINT64_C(1) << (index % 64));
}

/** As mal_heap_note_minor_survivor, while helper threads also report survivors. Of the
 * threads that report one cell, only the one that clears its bit gets true. */
static inline bool mal_heap_claim_shared_minor_survivor(MalHeapHeader *cell) {
    MalGcBlock *block = mal_heap_cell_block(cell);
    usize index = mal_heap_cell_index(block, cell);
    u64 bit = UINT64_C(1) << (index % 64);
    return (__atomic_fetch_and(&block->young_cells[index / 64], ~bit, __ATOMIC_RELAXED) & bit) != 0;
}

/** Whether a managed cell has been reclaimed, including a dead owner awaiting its
 * deferred finalizer. Unmanaged and large headers never are while reachable. */
static inline bool mal_heap_cell_reclaimed(const MalHeapHeader *cell) {
    if ((mal_heap_mark_load(cell) & MAL_MARK_BLOCK) == 0) return false;
    const MalGcBlock *block = mal_heap_cell_block(cell);
    usize index = mal_heap_cell_index(block, cell);
    u64 bit = UINT64_C(1) << (index % 64);
    return (block->free_cells[index / 64] & bit) != 0 ||
        (block->deferred && (block->young_cells[index / 64] & bit) != 0);
}

static inline u32 mal_heap_class_cell_size(u32 size_class) {
    if (size_class < 8) return (size_class + 1) * 16;
    u32 band = 7 + (size_class - 8) / 4;
    return (1u << band) + ((size_class - 8) % 4 + 1) * (1u << (band - 2));
}

/* Small classes clear with constant 16-byte stores: a table-sized memset is a libc call
 * per cell, and a plain loop is turned back into one by loop idiom recognition. */
#if defined(__has_builtin) && __has_builtin(__builtin_memset_inline)
#define mal_heap_clear_16(pointer) __builtin_memset_inline((pointer), 0, 16)
#else
#define mal_heap_clear_16(pointer) memset((pointer), 0, 16)
#endif

static inline __attribute__((always_inline)) void mal_heap_clear_cell(u8 *cell, u32 size) {
    switch (size) {
        case 256: mal_heap_clear_16(cell + 240); [[fallthrough]];
        case 240: mal_heap_clear_16(cell + 224); [[fallthrough]];
        case 224: mal_heap_clear_16(cell + 208); [[fallthrough]];
        case 208: mal_heap_clear_16(cell + 192); [[fallthrough]];
        case 192: mal_heap_clear_16(cell + 176); [[fallthrough]];
        case 176: mal_heap_clear_16(cell + 160); [[fallthrough]];
        case 160: mal_heap_clear_16(cell + 144); [[fallthrough]];
        case 144: mal_heap_clear_16(cell + 128); [[fallthrough]];
        case 128: mal_heap_clear_16(cell + 112); [[fallthrough]];
        case 112: mal_heap_clear_16(cell + 96); [[fallthrough]];
        case 96: mal_heap_clear_16(cell + 80); [[fallthrough]];
        case 80: mal_heap_clear_16(cell + 64); [[fallthrough]];
        case 64: mal_heap_clear_16(cell + 48); [[fallthrough]];
        case 48: mal_heap_clear_16(cell + 32); [[fallthrough]];
        case 32: mal_heap_clear_16(cell + 16); [[fallthrough]];
        case 16: mal_heap_clear_16(cell); return;
        default: memset(cell, 0, size); return;
    }
}

/* The birth mark belongs to the allocator. An aggregate assignment that copies a
 * saved header back would write the atomic byte again after its release store. */
static inline void mal_heap_copy_payload(void *cell, const void *value, usize cell_size) {
    memcpy((u8 *) cell + sizeof(MalHeapHeader), (const u8 *) value + sizeof(MalHeapHeader),
        cell_size - sizeof(MalHeapHeader));
}

/* Constructors that can collect before finishing need a cleared payload: a
 * conservative root can otherwise expose the previous occupant's dead edges. */
static inline __attribute__((always_inline)) void mal_heap_cell_init(
    const MalHeap *heap, MalHeapHeader *cell, MalHeapType type, u32 cell_size, bool clear_payload
) {
    if (clear_payload) mal_heap_clear_cell((u8 *) cell, cell_size);
    mal_heap_header_init(cell, type, MAL_HEAP_STORAGE_DYNAMIC,
        heap->alloc_mark | MAL_MARK_BLOCK, heap->layout_readers);
#if MAL_OPERATION_ASSERTIONS
    mal_heap_cell_stamp_allocation(cell);
#endif
    if (mal_heap_type_finalizes_at_birth(type)) {
        MalGcBlock *block = mal_heap_cell_block(cell);
        usize index = mal_heap_cell_index(block, cell);
        block->finalizable[index / 64] |= UINT64_C(1) << (index % 64);
    }
}

/* The inline fast path hands out the lowest claimed cell of a small size class, or
 * returns null; claims, profiling and injected failures go out of line. Callers that
 * allocate one size repeatedly can compute its class, and the size of its cells, once. */
static inline __attribute__((always_inline)) MalHeapHeader *mal_heap_cell_take_sized(
    MalHeap *heap, u32 size_class, u32 cell_size, MalHeapType type, bool clear_payload
) {
#if MAL_PROFILE
    if (mal_profile_owns_heap(heap)) return nullptr;
#endif
    MalHeapCellCursor *cursor = &heap->cell_cursors[size_class];
    u64 bits = cursor->bits;
    if (__builtin_expect(bits == 0, 0)) return nullptr;
    cursor->bits = bits & (bits - 1);
    MalHeapHeader *cell = mal_heap_cursor_cell(cursor, (usize) __builtin_ctzll(bits) * cell_size);
    mal_heap_cell_init(heap, cell, type, cell_size, clear_payload);
    return cell;
}

static inline __attribute__((always_inline)) MalHeapHeader *mal_heap_cell_take_class(
    MalHeap *heap, u32 size_class, MalHeapType type, bool clear_payload
) {
    return mal_heap_cell_take_sized(
        heap, size_class, mal_heap_class_cell_size(size_class), type, clear_payload);
}

static inline __attribute__((always_inline)) MalHeapHeader *mal_heap_cell_take_storage(
    MalHeap *heap, usize alloc_size, MalHeapType type, bool clear_payload
) {
    if (alloc_size - 1 >= MAL_GC_LARGE_THRESHOLD) return nullptr;
    return mal_heap_cell_take_class(heap, mal_heap_size_class(alloc_size), type, clear_payload);
}

static inline __attribute__((always_inline)) MalHeapHeader *mal_heap_cell_take(
    MalHeap *heap, usize alloc_size, MalHeapType type
) {
    return mal_heap_cell_take_storage(heap, alloc_size, type, true);
}

/** The caller must initialize every traced field before publishing the cell or
 * reaching any allocation or safepoint. Reused payload bytes can contain dead
 * pointers; the header, including its remembered-set state, is always fresh. */
static inline __attribute__((always_inline)) void *mal_heap_alloc_uninitialized(
    MalHeap *heap, usize alloc_size, MalHeapType type
) {
    MalHeapHeader *cell = mal_heap_cell_take_storage(heap, alloc_size, type, false);
    if (__builtin_expect(cell == nullptr, 0)) return mal_heap_alloc_slow(heap, alloc_size, type);
    return cell;
}

/** Allocate a managed cell with a zeroed payload; aborts when memory is exhausted. */
static inline __attribute__((always_inline)) void *mal_heap_alloc(
    MalHeap *heap, usize alloc_size, MalHeapType type
) {
    MalHeapHeader *cell = mal_heap_cell_take(heap, alloc_size, type);
    if (__builtin_expect(cell == nullptr, 0)) return mal_heap_alloc_slow(heap, alloc_size, type);
    return cell;
}

/** Fallible managed-cell allocation. Existing infallible callers retain abort-on-OOM. */
static inline __attribute__((always_inline)) void *mal_heap_try_alloc(
    MalHeap *heap, usize alloc_size, MalHeapType type
) {
    MalHeapHeader *cell =
        heap->fail_next_cell_allocation ? nullptr : mal_heap_cell_take(heap, alloc_size, type);
    if (__builtin_expect(cell == nullptr, 0)) return mal_heap_try_alloc_slow(heap, alloc_size, type);
    return cell;
}

/** mal_heap_try_alloc under mal_heap_alloc_uninitialized's contract: the caller writes
 * every payload field before the cell is published or anything allocates. */
static inline __attribute__((always_inline)) void *mal_heap_try_alloc_uninitialized(
    MalHeap *heap, usize alloc_size, MalHeapType type
) {
    MalHeapHeader *cell = heap->fail_next_cell_allocation
        ? nullptr : mal_heap_cell_take_storage(heap, alloc_size, type, false);
    if (__builtin_expect(cell == nullptr, 0)) return mal_heap_try_alloc_slow(heap, alloc_size, type);
    return cell;
}

/** Give a freshly allocated cell its final type before anything else can observe it. */
static inline void mal_heap_header_retype(MalHeapHeader *header, MalHeapType type) {
    if (header->type == type) return;
    header->type = type;
    if (mal_heap_type_finalizes_at_birth(type)) mal_heap_cell_needs_finalizer(header);
}

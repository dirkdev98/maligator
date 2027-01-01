#include "gc.h"
#include "heap.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

typedef struct TestCell {
    MalHeapHeader header;
    u32 id;
    u64 signature;
    void *owned;
} TestCell;

static MalHeap *g_heap;
static u32 g_next_id;
static u32 g_finalized[1024];
static bool g_invalid_finalizer;

#define CHECK(condition) \
    do { \
        if (!(condition)) { \
            printf("%s:%d CHECK FAIL: %s\n", __func__, __LINE__, #condition); \
            return false; \
        } \
    } while (0)

static u64 signature(u32 id) {
    return UINT64_C(0x1020304050607080) ^ id;
}

static TestCell *new_cell(MalHeap *heap, usize size) {
    TestCell *cell = mal_heap_alloc(heap, size, MAL_HEAP_BIGINT);
    cell->id = ++g_next_id;
    cell->signature = signature(cell->id);
    cell->owned = nullptr;
    return cell;
}

static void mark_live(TestCell *cell) {
    u8 mark = cell->header.mark;
    cell->header.mark = (mark & MAL_MARK_BLOCK) | MAL_MARK_OLD | g_heap->mark_color;
    mal_heap_note_minor_survivor(&cell->header, mark);
}

static void finalize_cell(MalHeap *heap, MalHeapHeader *header) {
    (void) heap;
    TestCell *cell = (TestCell *) header;
    if (cell->id >= countof(g_finalized) || cell->signature != signature(cell->id)) {
        g_invalid_finalizer = true;
        return;
    }
    g_finalized[cell->id]++;
    if (cell->owned != nullptr) {
        gc_free_raw(g_heap, cell->owned);
        cell->owned = nullptr;
    }
}

/* Cells of one size that fill a block, measured on a scratch heap. */
static usize cells_per_block(usize size) {
    MalHeap scratch;
    mal_heap_init(&scratch, 0);
    MalGcBlock *first = mal_heap_cell_block(mal_heap_alloc(&scratch, size, MAL_HEAP_BIGINT));
    usize count = 1;
    while (mal_heap_cell_block(mal_heap_alloc(&scratch, size, MAL_HEAP_BIGINT)) == first) count++;
    mal_heap_free(&scratch);
    return count;
}

static bool live_cell(const TestCell *cell, u32 id) {
    return mal_heap_mark_is_old(cell->header.mark) && cell->id == id
        && cell->signature == signature(id) && g_finalized[id] == 0;
}

static bool contains(TestCell *const *cells, usize count, const TestCell *target) {
    for (usize i = 0; i < count; i++) {
        if (cells[i] == target) return true;
    }
    return false;
}

static bool major_reclaims_once_and_recycles_blocks(MalHeap *heap) {
    TestCell *live = new_cell(heap, 512);
    TestCell *dead = new_cell(heap, 512);
    u32 live_id = live->id;
    u32 dead_id = dead->id;
    mal_heap_begin_major(heap);
    mark_live(live);
    mal_heap_sweep(heap, finalize_cell);
    CHECK(heap->live_bytes == mal_heap_allocation_charge(512));
    CHECK(g_finalized[dead_id] == 1);

    mal_heap_begin_major(heap);
    mal_heap_sweep(heap, finalize_cell);
    CHECK(heap->live_bytes == 0);
    CHECK(g_finalized[live_id] == 1 && g_finalized[dead_id] == 1);
    CHECK(heap->free_blocks != nullptr);

    void *raw = mal_heap_alloc_raw(heap, 2048);
    memset(raw, 0x71, 2048);
    TestCell *reused = new_cell(heap, 4096);
    u32 reused_id = reused->id;
    mal_heap_begin_major(heap);
    mark_live(reused);
    mal_heap_sweep(heap, finalize_cell);
    CHECK(heap->live_bytes == mal_heap_allocation_charge(4096));
    for (usize i = 0; i < 2048; i++) CHECK(((u8 *) raw)[i] == 0x71);
    gc_free_raw(heap, raw);

    mal_heap_begin_major(heap);
    mal_heap_sweep(heap, finalize_cell);
    CHECK(heap->live_bytes == 0);
    CHECK(g_finalized[reused_id] == 1);
    CHECK(g_finalized[live_id] == 1 && g_finalized[dead_id] == 1);
    return true;
}

static bool minor_preserves_old_cells_and_free_list_members(MalHeap *heap) {
    TestCell *cells[8];
    for (usize i = 0; i < countof(cells); i++) cells[i] = new_cell(heap, 512);
    mal_heap_begin_major(heap);
    mark_live(cells[0]);
    mark_live(cells[1]);
    mal_heap_sweep(heap, finalize_cell);
    CHECK(heap->live_bytes == 2 * mal_heap_allocation_charge(512));
    for (u32 id = 3; id <= 8; id++) CHECK(g_finalized[id] == 1);

    TestCell *young_live = new_cell(heap, 512);
    CHECK(contains(cells + 2, 6, young_live));
    mark_live(young_live);
    TestCell *young_dead = new_cell(heap, 512);
    CHECK(contains(cells + 2, 6, young_dead) && young_dead != young_live);
    young_dead->owned = mal_heap_alloc_raw(heap, 64);
    mal_heap_sweep_minor(heap, finalize_cell);
    CHECK(live_cell(cells[0], 1) && live_cell(cells[1], 2));
    CHECK(live_cell(young_live, 9));
    CHECK(g_finalized[10] == 1);
    CHECK(heap->live_bytes == 3 * mal_heap_allocation_charge(512));

    u32 epoch = heap->epoch;
    mal_heap_sweep_minor(heap, finalize_cell);
    CHECK(heap->epoch == epoch + 1);
    CHECK(heap->live_bytes == 3 * mal_heap_allocation_charge(512));
    for (u32 id = 3; id <= 8; id++) CHECK(g_finalized[id] == 1);
    CHECK(g_finalized[10] == 1);

    // Drain both the pre-existing free entries and the newly finalized entry.
    TestCell *reused[6];
    usize reclaimed = 0;
    for (usize i = 0; i < countof(reused); i++) {
        reused[i] = new_cell(heap, 512);
        CHECK(reused[i] != cells[0] && reused[i] != cells[1] && reused[i] != young_live);
        CHECK(!contains(reused, i, reused[i]));
        reclaimed += contains(cells + 2, 6, reused[i]);
        mark_live(reused[i]);
    }
    CHECK(reclaimed == 5);
    mal_heap_sweep_minor(heap, finalize_cell);
    CHECK(heap->live_bytes == 9 * mal_heap_allocation_charge(512));
    for (usize i = 0; i < countof(reused); i++) CHECK(live_cell(reused[i], 11 + (u32) i));
    CHECK(live_cell(cells[0], 1) && live_cell(cells[1], 2) && live_cell(young_live, 9));
    return true;
}

static bool minor_reenrolls_reused_cells_in_untouched_blocks(MalHeap *heap) {
    TestCell *small_live = new_cell(heap, 512);
    TestCell *small_dead = new_cell(heap, 512);
    TestCell *large_live = new_cell(heap, 1024);
    TestCell *large_dead = new_cell(heap, 1024);
    mal_heap_begin_major(heap);
    mark_live(small_live);
    mark_live(large_live);
    mal_heap_sweep(heap, finalize_cell);
    usize old_bytes = mal_heap_allocation_charge(512) + mal_heap_allocation_charge(1024);
    CHECK(heap->live_bytes == old_bytes);

    TestCell *small_reused = new_cell(heap, 512);
    CHECK(small_reused == small_dead);
    mal_heap_sweep_minor(heap, finalize_cell);
    CHECK(g_finalized[5] == 1 && heap->live_bytes == old_bytes);

    TestCell *large_reused = new_cell(heap, 1024);
    CHECK(large_reused == large_dead);
    mal_heap_sweep_minor(heap, finalize_cell);
    CHECK(g_finalized[6] == 1 && heap->live_bytes == old_bytes);
    TestCell *large_promoted = new_cell(heap, 1024);
    CHECK(large_promoted == large_reused);
    mark_live(large_promoted);
    mal_heap_sweep_minor(heap, finalize_cell);
    usize promoted_bytes = old_bytes + mal_heap_allocation_charge(1024);
    CHECK(heap->live_bytes == promoted_bytes && live_cell(large_promoted, 7));

    CHECK(new_cell(heap, 512) == small_reused);
    mal_heap_sweep_minor(heap, finalize_cell);
    CHECK(g_finalized[8] == 1 && heap->live_bytes == promoted_bytes);
    CHECK(live_cell(small_live, 1) && live_cell(large_live, 3));
    CHECK(g_finalized[2] == 1 && g_finalized[4] == 1);
    return true;
}

static bool minor_reenrolls_a_reclaimed_cell_away_from_the_current_block(MalHeap *heap) {
    // Full blocks leave the reclaimed cell as the only one to reuse.
    TestCell *cells[3 * 8];
    usize count = 3 * cells_per_block(8192);
    CHECK(count <= countof(cells));
    for (usize i = 0; i < count; i++) {
        cells[i] = new_cell(heap, 8192);
    }
    CHECK(mal_heap_cell_block(cells[1]) != mal_heap_cell_block(cells[count - 1]));
    mal_heap_begin_major(heap);
    for (usize i = 0; i < count; i++) {
        if (i != 1) mark_live(cells[i]);
    }
    mal_heap_sweep(heap, finalize_cell);
    usize old_bytes = (count - 1) * mal_heap_allocation_charge(8192);
    CHECK(heap->live_bytes == old_bytes && g_finalized[2] == 1);

    CHECK(new_cell(heap, 8192) == cells[1]);
    mal_heap_sweep_minor(heap, finalize_cell);
    CHECK(heap->live_bytes == old_bytes && g_finalized[count + 1] == 1);
    TestCell *promoted = new_cell(heap, 8192);
    CHECK(promoted == cells[1]);
    mark_live(promoted);
    mal_heap_sweep_minor(heap, finalize_cell);
    CHECK(heap->live_bytes == old_bytes + mal_heap_allocation_charge(8192));
    CHECK(live_cell(promoted, (u32) count + 2));
    for (usize i = 0; i < count; i++) {
        if (i != 1) CHECK(live_cell(cells[i], (u32) i + 1));
    }
    return true;
}

static bool minor_reuses_an_empty_block_for_another_size_class(MalHeap *heap) {
    const usize size = 512;
    usize capacity = cells_per_block(size);
    MalGcBlock *empty = mal_heap_cell_block(new_cell(heap, size));
    for (usize i = 1; i < capacity; i++) new_cell(heap, size);
    MalGcBlock *current = mal_heap_cell_block(new_cell(heap, size));
    CHECK(current != empty);

    mal_heap_sweep_minor(heap, finalize_cell);
    CHECK(mal_heap_cell_block(new_cell(heap, 1024)) == empty);
    CHECK(mal_heap_cell_block(new_cell(heap, size)) == current);
    return true;
}

static bool major_resets_minor_tracking_before_block_reassignment(MalHeap *heap) {
    TestCell *old = new_cell(heap, 512);
    mal_heap_begin_major(heap);
    mark_live(old);
    mal_heap_sweep(heap, finalize_cell);
    CHECK(heap->live_bytes == mal_heap_allocation_charge(512));

    new_cell(heap, 2048);
    mal_heap_sweep_minor(heap, finalize_cell);
    CHECK(g_finalized[2] == 1 && heap->live_bytes == mal_heap_allocation_charge(512));
    new_cell(heap, 4096);
    mal_heap_begin_major(heap);
    mal_heap_sweep(heap, finalize_cell);
    CHECK(heap->live_bytes == 0 && g_finalized[1] == 1 && g_finalized[3] == 1);
    CHECK(heap->free_blocks != nullptr);
    mal_heap_sweep_minor(heap, finalize_cell);
    CHECK(heap->live_bytes == 0);

    void *raw = mal_heap_alloc_raw(heap, 2048);
    memset(raw, 0x71, 2048);
    new_cell(heap, 512);
    mal_heap_sweep_minor(heap, finalize_cell);
    CHECK(g_finalized[4] == 1 && heap->live_bytes == 0);
    for (usize i = 0; i < 2048; i++) CHECK(((u8 *) raw)[i] == 0x71);
    mal_heap_begin_major(heap);
    mal_heap_sweep(heap, finalize_cell);
    gc_free_raw(heap, raw);

    TestCell *survivor = new_cell(heap, 4096);
    mark_live(survivor);
    mal_heap_sweep_minor(heap, finalize_cell);
    CHECK(live_cell(survivor, 5) && heap->live_bytes == mal_heap_allocation_charge(4096));
    mal_heap_begin_major(heap);
    mal_heap_sweep(heap, finalize_cell);
    CHECK(heap->live_bytes == 0);
    for (u32 id = 1; id <= 5; id++) CHECK(g_finalized[id] == 1);
    return true;
}

static bool incremental_major_keeps_allocations_after_a_block_was_swept(MalHeap *heap) {
    TestCell *first = new_cell(heap, 512);
    new_cell(heap, 512);
    TestCell *second = new_cell(heap, 1024);
    new_cell(heap, 1024);
    mal_heap_begin_major(heap);
    mark_live(first);
    mark_live(second);
    mal_heap_sweep(heap, finalize_cell);

    mal_heap_begin_major(heap);
    mark_live(first);
    mark_live(second);
    mal_heap_sweep_begin(heap);
    mal_heap_set_black_alloc(heap, true);
    CHECK(!mal_heap_sweep_step(heap, finalize_cell, 1));
    TestCell *after_visit = new_cell(heap, 512);
    TestCell *after_visit_bump = new_cell(heap, 512);
    TestCell *before_visit = new_cell(heap, 1024);
    CHECK(mal_heap_mark_is_current(after_visit->header.mark, heap->mark_color));
    CHECK(mal_heap_mark_is_current(after_visit_bump->header.mark, heap->mark_color));
    CHECK(mal_heap_mark_is_current(before_visit->header.mark, heap->mark_color));

    // Exceed the current chunk so some BLACK allocations sit ahead of its cursor.
    TestCell *new_chunk_cells[200];
    for (usize i = 0; i < countof(new_chunk_cells); i++) {
        new_chunk_cells[i] = new_cell(heap, 8192);
    }
    CHECK(heap->chunk_count >= 2);
    CHECK(mal_heap_sweep_step(heap, finalize_cell, (usize) -1));
    mal_heap_set_black_alloc(heap, false);

    usize live_bytes = 3 * mal_heap_allocation_charge(512) + 2 * mal_heap_allocation_charge(1024)
        + countof(new_chunk_cells) * mal_heap_allocation_charge(8192);
    CHECK(heap->live_bytes == live_bytes);
    mal_heap_sweep_minor(heap, finalize_cell);
    CHECK(heap->live_bytes == live_bytes);
    CHECK(live_cell(first, 1) && live_cell(second, 3));
    CHECK(live_cell(after_visit, 5) && live_cell(after_visit_bump, 6) && live_cell(before_visit, 7));
    for (usize i = 0; i < countof(new_chunk_cells); i++) {
        CHECK(live_cell(new_chunk_cells[i], 8 + (u32) i));
    }
    mal_heap_sweep_minor(heap, finalize_cell);
    CHECK(heap->live_bytes == live_bytes && g_finalized[2] == 1 && g_finalized[4] == 1);
    return true;
}

static bool incremental_major_accounts_a_new_block_in_a_completed_chunk(MalHeap *heap) {
    TestCell *old = new_cell(heap, 512);
    TestCell *large = new_cell(heap, 10000);
    mal_heap_begin_major(heap);
    mark_live(old);
    mark_live(large);
    mal_heap_sweep_begin(heap);
    mal_heap_set_black_alloc(heap, true);
    CHECK(!mal_heap_sweep_step(heap, finalize_cell, 1));
    TestCell *newborn = new_cell(heap, 1024);
    CHECK(heap->chunk_count == 1);
    CHECK(mal_heap_sweep_step(heap, finalize_cell, (usize) -1));
    mal_heap_set_black_alloc(heap, false);
    usize live_bytes = mal_heap_allocation_charge(512) + mal_heap_allocation_charge(1024) + 10000;
    CHECK(heap->live_bytes == live_bytes);
    mal_heap_sweep_minor(heap, finalize_cell);
    mal_heap_sweep_minor(heap, finalize_cell);
    CHECK(heap->live_bytes == live_bytes);
    CHECK(live_cell(old, 1) && live_cell(large, 2) && live_cell(newborn, 3));
    return true;
}

static bool incremental_major_accounts_recycled_raw_blocks(MalHeap *heap) {
    void *raw_behind[16];
    for (usize i = 0; i < countof(raw_behind); i++) raw_behind[i] = mal_heap_alloc_raw(heap, 2048);
    TestCell *old_behind = new_cell(heap, 512);
    void *raw_ahead[8];
    for (usize i = 0; i < countof(raw_ahead); i++) raw_ahead[i] = mal_heap_alloc_raw(heap, 4096);
    memset(raw_behind[15], 0x51, 2048);
    memset(raw_ahead[7], 0x62, 4096);
    TestCell *old_ahead = new_cell(heap, 1024);
    mal_heap_begin_major(heap);
    mark_live(old_behind);
    mark_live(old_ahead);
    mal_heap_sweep_begin(heap);
    mal_heap_set_black_alloc(heap, true);
    CHECK(!mal_heap_sweep_step(heap, finalize_cell, 1));
    for (usize i = 0; i < 15; i++) gc_free_raw(heap, raw_behind[i]);
    CHECK(mal_heap_usage(heap).recycled_block_bytes == 32768);
    TestCell *reused_behind = new_cell(heap, 3072);
    CHECK((void *) reused_behind == raw_behind[0]);
    for (usize i = 0; i < 7; i++) gc_free_raw(heap, raw_ahead[i]);
    CHECK(mal_heap_usage(heap).recycled_block_bytes == 32768);
    TestCell *reused_ahead = new_cell(heap, 7168);
    CHECK((void *) reused_ahead == raw_ahead[0]);
    CHECK(mal_heap_sweep_step(heap, finalize_cell, (usize) -1));
    mal_heap_set_black_alloc(heap, false);
    usize live_bytes = mal_heap_allocation_charge(512) + mal_heap_allocation_charge(1024)
        + mal_heap_allocation_charge(3072) + mal_heap_allocation_charge(7168);
    CHECK(heap->live_bytes == live_bytes);
    mal_heap_sweep_minor(heap, finalize_cell);
    mal_heap_sweep_minor(heap, finalize_cell);
    CHECK(heap->live_bytes == live_bytes);
    CHECK(live_cell(old_behind, 1) && live_cell(old_ahead, 2));
    CHECK(live_cell(reused_behind, 3) && live_cell(reused_ahead, 4));
    for (usize i = 0; i < 2048; i++) CHECK(((u8 *) raw_behind[15])[i] == 0x51);
    for (usize i = 0; i < 4096; i++) CHECK(((u8 *) raw_ahead[7])[i] == 0x62);
    gc_free_raw(heap, raw_behind[15]);
    gc_free_raw(heap, raw_ahead[7]);
    return true;
}

static bool minor_keeps_warm_storage_until_major_completion(MalHeap *heap) {
    TestCell *young = new_cell(heap, 512);
    young->owned = mal_heap_alloc_raw(heap, 4096);
    void *owned = young->owned;
    u32 id = young->id;
    mal_heap_sweep_minor(heap, finalize_cell);
    CHECK(g_finalized[id] == 1 && mal_heap_usage(heap).raw_owned_bytes == 0);
    CHECK(mal_heap_usage(heap).raw_warm_block_bytes == 32768);
    void *reused = mal_heap_alloc_raw(heap, 4096);
    CHECK(reused == owned);
    memset(reused, 0x74, 4096);
    mal_heap_begin_major(heap);
    mal_heap_sweep(heap, finalize_cell);
    for (usize i = 0; i < 4096; i++) CHECK(((u8 *) reused)[i] == 0x74);
    CHECK(mal_heap_usage(heap).raw_owned_bytes == 4096);
    gc_free_raw(heap, reused);

    TestCell *large = new_cell(heap, 10000);
    large->owned = mal_heap_alloc_raw(heap, 2048);
    u32 large_id = large->id;
    mal_heap_begin_major(heap);
    mal_heap_sweep_begin(heap);
    CHECK(!mal_heap_sweep_step(heap, finalize_cell, 1));
    CHECK(mal_heap_sweep_step(heap, finalize_cell, (usize) -1));
    CHECK(g_finalized[large_id] == 1 && g_finalized[id] == 1);
    CHECK(mal_heap_usage(heap).raw_owned_bytes == 0);
    CHECK(mal_heap_usage(heap).raw_warm_block_bytes == 0);
    CHECK(mal_heap_sweep_step(heap, finalize_cell, 1));
    CHECK(g_finalized[large_id] == 1);
    large = new_cell(heap, 10000);
    large->owned = mal_heap_alloc_raw(heap, 2048);
    large_id = large->id;
    mal_heap_begin_major(heap);
    mal_heap_sweep(heap, finalize_cell);
    CHECK(g_finalized[large_id] == 1);
    CHECK(mal_heap_usage(heap).raw_owned_bytes == 0);
    CHECK(mal_heap_usage(heap).raw_warm_block_bytes == 0);
    return true;
}

static bool incremental_major_charges_raw_block_traversal(MalHeap *heap) {
    void *raw[128];
    for (usize i = 0; i < countof(raw); i++) {
        raw[i] = mal_heap_alloc_raw(heap, 8192);
    }
    mal_heap_begin_major(heap);
    mal_heap_sweep_begin(heap);
    MalGcChunk *first_chunk = heap->sweep_chunk;
    for (usize i = 0; i < 16; i++) {
        CHECK(!mal_heap_sweep_step(heap, finalize_cell, 1));
        CHECK(heap->sweep_chunk == first_chunk && heap->sweep_block == i + 1);
    }
    CHECK(mal_heap_sweep_step(heap, finalize_cell, (usize) -1));
    for (usize i = 0; i < countof(raw); i++) gc_free_raw(heap, raw[i]);
    CHECK(heap->free_blocks != nullptr);
    mal_heap_begin_major(heap);
    mal_heap_sweep_begin(heap);
    first_chunk = heap->sweep_chunk;
    for (usize i = 0; i < 16; i++) {
        CHECK(!mal_heap_sweep_step(heap, finalize_cell, 1));
        CHECK(heap->sweep_chunk == first_chunk && heap->sweep_block == i + 1);
    }
    CHECK(mal_heap_sweep_step(heap, finalize_cell, (usize) -1));
    return true;
}

static usize g_narrow_minor_cells;
static usize g_wide_minor_cells;

static bool measure_fragmented_minor(MalHeap *heap, bool wide) {
    // Full blocks leave the holes as the only cells to reuse.
    const usize per_block = cells_per_block(512);
    const usize old_count = wide ? 3 * per_block : per_block;
    TestCell *old[3 * 64];
    CHECK(old_count <= countof(old));
    heap->gc_stats = true;
    for (usize i = 0; i < old_count; i++) old[i] = new_cell(heap, 512);
    mal_heap_begin_major(heap);
    for (usize i = 0; i < old_count; i++) {
        bool hole = wide ? i % per_block == 0 : i < 3;
        if (!hole) mark_live(old[i]);
    }
    mal_heap_sweep(heap, finalize_cell);
    TestCell *young[3];
    for (usize i = 0; i < countof(young); i++) young[i] = new_cell(heap, 512);
    mark_live(young[0]);
    mark_live(young[1]);
    mal_heap_sweep_minor(heap, finalize_cell);
    CHECK(live_cell(young[0], (u32) old_count + 1));
    CHECK(live_cell(young[1], (u32) old_count + 2));
    CHECK(g_finalized[old_count + 3] == 1);
    if (wide) {
        g_wide_minor_cells = heap->minor_cells_inspected;
        CHECK(heap->minor_cells_inspected == countof(young));
        CHECK(heap->minor_blocks_inspected > 1);
    } else {
        g_narrow_minor_cells = heap->minor_cells_inspected;
        CHECK(g_narrow_minor_cells == countof(young));
        CHECK(heap->minor_blocks_inspected == 1);
    }
    return true;
}

static bool minor_sweep_scans_one_old_block_for_three_new_cells(MalHeap *heap) {
    return measure_fragmented_minor(heap, false);
}

static bool minor_sweep_scans_three_old_blocks_for_three_new_cells(MalHeap *heap) {
    return measure_fragmented_minor(heap, true);
}

static bool reused_young_cells_preserve_survivors_across_minors(MalHeap *heap) {
    // One full block leaves the two holes as the only cells to reuse.
    TestCell *old[1024];
    const usize count = cells_per_block(48);
    const usize last = count - 1;
    CHECK(count <= countof(old));
    for (usize i = 0; i < count; i++) old[i] = new_cell(heap, 48);
    mal_heap_begin_major(heap);
    for (usize i = 0; i < count; i++) {
        if (i != 22 && i != last) mark_live(old[i]);
    }
    mal_heap_sweep(heap, finalize_cell);
    CHECK(heap->live_bytes == (count - 2) * mal_heap_allocation_charge(48));

    TestCell *survivor = new_cell(heap, 48);
    TestCell *dead = new_cell(heap, 48);
    CHECK((survivor == old[last] && dead == old[22]) ||
        (survivor == old[22] && dead == old[last]));
    u32 survivor_id = survivor->id;
    u32 dead_id = dead->id;
    mark_live(survivor);
    mal_heap_sweep_minor(heap, finalize_cell);
    CHECK(heap->live_bytes == (count - 1) * mal_heap_allocation_charge(48));
    CHECK(g_finalized[survivor_id] == 0 && g_finalized[dead_id] == 1);

    mal_heap_sweep_minor(heap, finalize_cell);
    CHECK(heap->live_bytes == (count - 1) * mal_heap_allocation_charge(48));
    TestCell *again = new_cell(heap, 48);
    CHECK(again == dead);
    u32 again_id = again->id;
    mark_live(again);
    mal_heap_sweep_minor(heap, finalize_cell);
    CHECK(heap->live_bytes == count * mal_heap_allocation_charge(48));
    CHECK(live_cell(survivor, survivor_id) && live_cell(again, again_id));
    return true;
}

static bool incremental_major_resets_sweep_epochs_on_wrap(MalHeap *heap) {
    TestCell *first = new_cell(heap, 512);
    TestCell *second = new_cell(heap, 1024);
    mal_heap_begin_major(heap);
    mark_live(first);
    mark_live(second);
    mal_heap_sweep_begin(heap);
    CHECK(mal_heap_sweep_step(heap, finalize_cell, (usize) -1));

    heap->sweep_epoch = UINT64_MAX;
    mal_heap_begin_major(heap);
    mark_live(first);
    mark_live(second);
    mal_heap_sweep_begin(heap);
    CHECK(heap->sweep_epoch == 1);
    mal_heap_set_black_alloc(heap, true);
    CHECK(!mal_heap_sweep_step(heap, finalize_cell, 1));
    TestCell *newborn = new_cell(heap, 512);
    TestCell *before_cursor = new_cell(heap, 1024);
    TestCell *fresh_block = new_cell(heap, 2048);
    CHECK(mal_heap_sweep_step(heap, finalize_cell, (usize) -1));
    mal_heap_set_black_alloc(heap, false);
    usize live_bytes = 2 * mal_heap_allocation_charge(512) + 2 * mal_heap_allocation_charge(1024)
        + mal_heap_allocation_charge(2048);
    CHECK(heap->live_bytes == live_bytes);
    mal_heap_sweep_minor(heap, finalize_cell);
    mal_heap_sweep_minor(heap, finalize_cell);
    CHECK(heap->live_bytes == live_bytes);
    CHECK(live_cell(first, 1) && live_cell(second, 2));
    CHECK(live_cell(newborn, 3) && live_cell(before_cursor, 4) && live_cell(fresh_block, 5));
    return true;
}

static bool large_cells_follow_major_and_minor_lifetime(MalHeap *heap) {
    const usize cell_size = 10000;
    TestCell *old = new_cell(heap, cell_size);
    TestCell *dead = new_cell(heap, cell_size);
    dead->owned = mal_heap_alloc_raw(heap, 12000);
    mal_heap_begin_major(heap);
    mark_live(old);
    mal_heap_sweep(heap, finalize_cell);
    CHECK(heap->live_bytes == cell_size && g_finalized[2] == 1);

    TestCell *young = new_cell(heap, cell_size);
    TestCell *young_dead = new_cell(heap, cell_size);
    young_dead->owned = mal_heap_alloc_raw(heap, 13000);
    mark_live(young);
    mal_heap_sweep_minor(heap, finalize_cell);
    CHECK(heap->live_bytes == 2 * cell_size && g_finalized[4] == 1);
    mal_heap_sweep_minor(heap, finalize_cell);
    CHECK(heap->live_bytes == 2 * cell_size && live_cell(old, 1) && live_cell(young, 3));

    mal_heap_begin_major(heap);
    mal_heap_sweep(heap, finalize_cell);
    CHECK(heap->live_bytes == 0 && g_finalized[1] == 1 && g_finalized[3] == 1);
    return true;
}

static bool finalizer_raw_storage_reuses_partial_slots_and_blocks(MalHeap *heap) {
    TestCell *discard = new_cell(heap, 512);
    TestCell *survivor = new_cell(heap, 512);
    u32 discard_id = discard->id;
    u32 survivor_id = survivor->id;
    discard->owned = mal_heap_alloc_raw(heap, 128);
    survivor->owned = mal_heap_alloc_raw(heap, 128);
    void *discard_raw = discard->owned;
    void *survivor_raw = survivor->owned;
    memset(survivor_raw, 0x5a, 128);
    usize chunks = heap->chunk_count;

    mal_heap_begin_major(heap);
    mark_live(survivor);
    mal_heap_sweep(heap, finalize_cell);
    CHECK(g_finalized[discard_id] == 1 && g_finalized[survivor_id] == 0);

    void *reused = mal_heap_alloc_raw(heap, 128);
    CHECK(reused == discard_raw && heap->chunk_count == chunks);
    for (usize i = 0; i < 128; i++) CHECK(((u8 *) survivor_raw)[i] == 0x5a);
    gc_free_raw(heap, reused);

    mal_heap_begin_major(heap);
    mal_heap_sweep(heap, finalize_cell);
    CHECK(g_finalized[discard_id] == 1 && g_finalized[survivor_id] == 1);
    CHECK(heap->free_blocks != nullptr);
    MalGcBlock *recycled = heap->free_blocks;
    void *new_class = mal_heap_alloc_raw(heap, 256);
    CHECK(new_class != nullptr && heap->chunk_count == chunks);
    CHECK(heap->free_blocks != recycled);
    gc_free_raw(heap, new_class);
    return true;
}

static bool incremental_major_accounts_new_large_cells(MalHeap *heap) {
    const usize cell_size = 10000;
    TestCell *old = new_cell(heap, cell_size);
    new_cell(heap, cell_size);
    mal_heap_begin_major(heap);
    mark_live(old);
    mal_heap_sweep_begin(heap);
    mal_heap_set_black_alloc(heap, true);
    CHECK(!mal_heap_sweep_step(heap, finalize_cell, 1));
    TestCell *newborn = new_cell(heap, cell_size);
    CHECK(mal_heap_mark_is_current(newborn->header.mark, heap->mark_color));
    CHECK(mal_heap_sweep_step(heap, finalize_cell, (usize) -1));
    mal_heap_set_black_alloc(heap, false);
    CHECK(heap->live_bytes == 2 * cell_size && g_finalized[2] == 1);
    mal_heap_sweep_minor(heap, finalize_cell);
    CHECK(heap->live_bytes == 2 * cell_size && live_cell(old, 1) && live_cell(newborn, 3));
    mal_heap_begin_major(heap);
    mal_heap_sweep(heap, finalize_cell);
    CHECK(heap->live_bytes == 0 && g_finalized[1] == 1 && g_finalized[3] == 1);
    return true;
}

static bool oversized_large_allocations_leave_heap_usable(MalHeap *heap) {
    TestCell *first = new_cell(heap, 10000);
    void *raw = mal_heap_alloc_raw(heap, 12000);
    usize allocated = heap->bytes_allocated;
    MalGcLarge *cells = heap->large;
    MalGcLarge *raw_cells = heap->raw_large;
    MalGcLarge *young = heap->young_large;
    CHECK(mal_heap_try_alloc(heap, SIZE_MAX, MAL_HEAP_BIGINT) == nullptr);
    CHECK(mal_heap_try_alloc_raw(heap, SIZE_MAX) == nullptr);
    CHECK(heap->bytes_allocated == allocated && heap->large == cells &&
        heap->raw_large == raw_cells && heap->young_large == young);

    TestCell *second = new_cell(heap, 10000);
    void *second_raw = mal_heap_alloc_raw(heap, 12000);
    memset(second_raw, 0x6b, 12000);
    gc_free_raw(heap, second_raw);
    gc_free_raw(heap, raw);
    mal_heap_begin_major(heap);
    mark_live(first);
    mal_heap_sweep(heap, finalize_cell);
    CHECK(live_cell(first, 1) && g_finalized[2] == 1);
    mal_heap_begin_major(heap);
    mal_heap_sweep(heap, finalize_cell);
    CHECK(heap->live_bytes == 0 && g_finalized[1] == 1 && g_finalized[2] == 1);
    return true;
}

static bool cell_index_rejects_unallocated_storage(MalHeap *heap) {
    TestCell *live = new_cell(heap, 96);
    usize size = mal_heap_allocation_charge(96);
    uptr live_address = (uptr) live;
    uptr virgin_address = live_address + size;
    MalHeapCellIndex index;
    mal_heap_cell_index_init(heap, &index);
    CHECK(mal_heap_cell_index_find(&index, live_address) == &live->header);
    CHECK(mal_heap_cell_index_find(&index, live_address + size - 1) == &live->header);
    CHECK(mal_heap_cell_index_find(&index, virgin_address) == nullptr);
    CHECK(mal_heap_cell_index_find(&index, virgin_address + size - 1) == nullptr);
    CHECK(mal_heap_cell_index_find(&index, (uptr) mal_heap_cell_block(live)) == nullptr);
    mal_heap_cell_index_free(&index);

    TestCell *dead = new_cell(heap, 96);
    uptr dead_address = (uptr) dead;
    CHECK(dead_address == virgin_address);
    void *raw = mal_heap_alloc_raw(heap, 64);
    TestCell *large = new_cell(heap, 10000);
    mal_heap_cell_index_init(heap, &index);
    CHECK(mal_heap_cell_index_find(&index, (uptr) raw) == nullptr);
    CHECK(mal_heap_cell_index_find(&index, (uptr) large) == &large->header);
    CHECK(mal_heap_cell_index_find(&index, (uptr) large + 9999) == &large->header);
    mal_heap_cell_index_free(&index);

    mal_heap_begin_major(heap);
    mark_live(live);
    mark_live(large);
    mal_heap_sweep(heap, finalize_cell);
    mal_heap_cell_index_init(heap, &index);
    CHECK(mal_heap_cell_index_find(&index, live_address) == &live->header);
    CHECK(mal_heap_cell_index_find(&index, dead_address) == nullptr);
    CHECK(mal_heap_cell_index_find(&index, dead_address + size - 1) == nullptr);
    CHECK(mal_heap_cell_index_find(&index, dead_address + size) == nullptr);
    mal_heap_cell_index_free(&index);

    mal_heap_begin_major(heap);
    mal_heap_sweep(heap, finalize_cell);
    mal_heap_cell_index_init(heap, &index);
    CHECK(mal_heap_cell_index_find(&index, live_address) == nullptr);
    mal_heap_cell_index_free(&index);
    gc_free_raw(heap, raw);
    return true;
}

static bool recycled_payloads_preserve_survivors_across_storage_kinds(MalHeap *heap) {
    for (u32 round = 0; round < 4; round++) {
        TestCell *cells[32];
        u32 ids[countof(cells)];
        for (usize i = 0; i < countof(cells); i++) {
            cells[i] = new_cell(heap, 8192);
            ids[i] = cells[i]->id;
            memset((u8 *) cells[i] + sizeof(TestCell), (int) round + 1, 8192 - sizeof(TestCell));
        }
        mal_heap_begin_major(heap);
        mark_live(cells[0]);
        mal_heap_sweep(heap, finalize_cell);
        CHECK(live_cell(cells[0], ids[0]));
        for (usize i = 1; i < countof(cells); i++) CHECK(g_finalized[ids[i]] == 1);
        for (usize i = sizeof(TestCell); i < 8192; i++)
            CHECK(((u8 *) cells[0])[i] == round + 1);

        void *raw[8];
        for (usize i = 0; i < countof(raw); i++) {
            raw[i] = mal_heap_alloc_raw(heap, 8192);
            memset(raw[i], (int) i + 0x60, 8192);
        }
        for (usize i = 0; i < countof(raw); i++) {
            for (usize j = 0; j < 8192; j++) CHECK(((u8 *) raw[i])[j] == i + 0x60);
            gc_free_raw(heap, raw[i]);
        }
        mal_heap_begin_major(heap);
        mark_live(cells[0]);
        mal_heap_sweep(heap, finalize_cell);
        CHECK(live_cell(cells[0], ids[0]));
        for (usize i = sizeof(TestCell); i < 8192; i++)
            CHECK(((u8 *) cells[0])[i] == round + 1);
    }
    mal_heap_begin_major(heap);
    mal_heap_sweep(heap, finalize_cell);
    for (u32 id = 1; id <= g_next_id; id++) CHECK(g_finalized[id] == 1);
    return true;
}

static bool initialized_payloads_get_fresh_headers_after_reuse(MalHeap *heap) {
    for (usize i = 0; i < 4; i++) {
        TestCell *cell = new_cell(heap, 512);
        cell->header.dirty = MAL_REMEMBERED_FULL;
    }
    mal_heap_sweep_minor(heap, finalize_cell);
    for (usize i = 0; i < 4; i++) {
        TestCell *cell = mal_heap_alloc_uninitialized(heap, 512, MAL_HEAP_BIGINT);
        cell->id = ++g_next_id;
        cell->signature = signature(cell->id);
        cell->owned = nullptr;
        CHECK(cell->header.type == MAL_HEAP_BIGINT);
        CHECK(cell->header.storage == MAL_HEAP_STORAGE_DYNAMIC);
        CHECK(cell->header.dirty == MAL_REMEMBERED_CLEAN);
        CHECK(!mal_heap_mark_is_old(cell->header.mark));
        CHECK(!mal_heap_cell_reclaimed(&cell->header));
    }
    mal_heap_sweep_minor(heap, finalize_cell);
    for (u32 id = 1; id <= g_next_id; id++) CHECK(g_finalized[id] == 1);
    return true;
}

/* An owner of RAW storage. A minor that finds it dead defers its finalizer once the
 * heap, like the collector's, finalizes only owners. */
static TestCell *new_owner(MalHeap *heap, usize size) {
    TestCell *cell = new_cell(heap, size);
    cell->owned = mal_heap_alloc_raw(heap, 64);
    mal_heap_cell_needs_finalizer(&cell->header);
    return cell;
}

static bool occupancy_matches_cells(MalHeap *heap) {
    return mal_heap_usage(heap).managed_owned_bytes ==
        mal_heap_current_usage(heap).managed_owned_bytes;
}

static usize g_walked;

static void count_walked(MalHeapHeader *cell) {
    (void) cell;
    g_walked++;
}

static bool minor_defers_dead_owners_until_their_finalizers_run(MalHeap *heap) {
    heap->finalize_every_dead_cell = false;
    TestCell *survivor = new_owner(heap, 512);
    TestCell *owner = new_owner(heap, 512);
    TestCell *plain = new_cell(heap, 512);
    u32 survivor_id = survivor->id;
    u32 owner_id = owner->id;
    usize raw_before = mal_heap_current_usage(heap).raw_owned_bytes;
    mark_live(survivor);
    mal_heap_sweep_minor(heap, finalize_cell);
    CHECK(heap->live_bytes == mal_heap_allocation_charge(512));
    CHECK(g_finalized[owner_id] == 0 && heap->deferred_cells == 1);
    CHECK(mal_heap_cell_reclaimed(&owner->header) && mal_heap_cell_reclaimed(&plain->header));
    CHECK(!mal_heap_cell_reclaimed(&survivor->header));
    CHECK(mal_heap_current_usage(heap).raw_owned_bytes == raw_before);
    CHECK(occupancy_matches_cells(heap));

    MalHeapCellIndex index;
    mal_heap_cell_index_init(heap, &index);
    CHECK(mal_heap_cell_index_find(&index, (uptr) owner) == nullptr);
    CHECK(mal_heap_cell_index_find(&index, (uptr) survivor) == &survivor->header);
    mal_heap_cell_index_free(&index);
    g_walked = 0;
    mal_heap_walk_cells(heap, count_walked);
    CHECK(g_walked == 1);

    // Allocation claims nothing from the block, so the owner stays intact for its finalizer.
    TestCell *fresh = new_cell(heap, 512);
    CHECK(mal_heap_cell_block(fresh) != mal_heap_cell_block(owner));
    CHECK(owner->signature == signature(owner_id));

    CHECK(mal_heap_sweep_deferred(heap, finalize_cell, nullptr, 1));
    CHECK(g_finalized[owner_id] == 1 && heap->deferred_cells == 0);
    CHECK(mal_heap_current_usage(heap).raw_owned_bytes < raw_before);
    CHECK(occupancy_matches_cells(heap));
    CHECK(mal_heap_sweep_deferred(heap, finalize_cell, nullptr, (usize) -1));
    CHECK(g_finalized[owner_id] == 1 && live_cell(survivor, survivor_id));
    return true;
}

static bool deferred_owners_wait_across_minors_until_a_major_sweep(MalHeap *heap) {
    heap->finalize_every_dead_cell = false;
    TestCell *survivor = new_owner(heap, 512);
    TestCell *first = new_owner(heap, 512);
    u32 survivor_id = survivor->id;
    u32 first_id = first->id;
    mark_live(survivor);
    mal_heap_sweep_minor(heap, finalize_cell);
    TestCell *second = new_owner(heap, 1024);
    u32 second_id = second->id;
    mal_heap_sweep_minor(heap, finalize_cell);
    CHECK(heap->deferred_cells == 2);
    CHECK(g_finalized[first_id] == 0 && g_finalized[second_id] == 0);

    mal_heap_begin_major(heap);
    mark_live(survivor);
    mal_heap_sweep(heap, finalize_cell);
    CHECK(g_finalized[first_id] == 1 && g_finalized[second_id] == 1);
    CHECK(heap->deferred_cells == 0 && heap->deferred_blocks == nullptr);
    CHECK(heap->live_bytes == mal_heap_allocation_charge(512) && live_cell(survivor, survivor_id));
    CHECK(occupancy_matches_cells(heap));
    return true;
}

static bool incremental_major_finalizes_the_deferred_owners_it_reaches(MalHeap *heap) {
    heap->finalize_every_dead_cell = false;
    TestCell *survivor = new_owner(heap, 512);
    TestCell *owner = new_owner(heap, 512);
    u32 survivor_id = survivor->id;
    u32 owner_id = owner->id;
    mark_live(survivor);
    mal_heap_sweep_minor(heap, finalize_cell);
    mal_heap_begin_major(heap);
    mark_live(survivor);
    mal_heap_sweep_begin(heap);
    CHECK(mal_heap_sweep_step(heap, finalize_cell, (usize) -1));
    CHECK(g_finalized[owner_id] == 1 && heap->deferred_cells == 0);
    CHECK(heap->live_bytes == mal_heap_allocation_charge(512) && live_cell(survivor, survivor_id));
    CHECK(occupancy_matches_cells(heap));
    return true;
}

static bool deferred_sweep_recycles_a_block_left_empty(MalHeap *heap) {
    heap->finalize_every_dead_cell = false;
    TestCell *owner = new_owner(heap, 2048);
    u32 owner_id = owner->id;
    mal_heap_sweep_minor(heap, finalize_cell);
    CHECK(heap->deferred_cells == 1 && heap->free_blocks == nullptr);
    CHECK(mal_heap_sweep_deferred(heap, finalize_cell, nullptr, (usize) -1));
    CHECK(g_finalized[owner_id] == 1);
    CHECK(heap->free_blocks == mal_heap_cell_block(owner));
    return true;
}

static bool teardown_finalizes_deferred_owners_once(MalHeap *heap) {
    heap->finalize_every_dead_cell = false;
    TestCell *owner = new_owner(heap, 512);
    u32 owner_id = owner->id;
    mal_heap_sweep_minor(heap, finalize_cell);
    CHECK(g_finalized[owner_id] == 0);
    mal_heap_finalize_all(heap, finalize_cell);
    CHECK(g_finalized[owner_id] == 1 && heap->deferred_blocks == nullptr);
    CHECK(mal_heap_sweep_deferred(heap, finalize_cell, nullptr, (usize) -1));
    CHECK(g_finalized[owner_id] == 1);
    return true;
}

static bool run_check(bool (*check)(MalHeap *)) {
    MalHeap heap;
    mal_heap_init(&heap, 0);
    heap.poison_on_free = getenv("MAL_GC_VERIFY") != nullptr;
    g_heap = &heap;
    g_next_id = 0;
    memset(g_finalized, 0, sizeof(g_finalized));
    g_invalid_finalizer = false;
    bool ok = check(&heap);
    mal_heap_free(&heap);
    return ok && !g_invalid_finalizer;
}

int main(void) {
    // Every value here is rooted explicitly; stale C locals must not retain cells.
    mal_gc_test_precise_stack_roots = true;
    bool (*checks[])(MalHeap *) = {
        cell_index_rejects_unallocated_storage,
        major_reclaims_once_and_recycles_blocks,
        recycled_payloads_preserve_survivors_across_storage_kinds,
        initialized_payloads_get_fresh_headers_after_reuse,
        minor_preserves_old_cells_and_free_list_members,
        minor_reenrolls_reused_cells_in_untouched_blocks,
        minor_reenrolls_a_reclaimed_cell_away_from_the_current_block,
        minor_reuses_an_empty_block_for_another_size_class,
        major_resets_minor_tracking_before_block_reassignment,
        incremental_major_keeps_allocations_after_a_block_was_swept,
        incremental_major_accounts_a_new_block_in_a_completed_chunk,
        incremental_major_accounts_recycled_raw_blocks,
        minor_keeps_warm_storage_until_major_completion,
        incremental_major_charges_raw_block_traversal,
        minor_sweep_scans_one_old_block_for_three_new_cells,
        minor_sweep_scans_three_old_blocks_for_three_new_cells,
        reused_young_cells_preserve_survivors_across_minors,
        incremental_major_resets_sweep_epochs_on_wrap,
        large_cells_follow_major_and_minor_lifetime,
        finalizer_raw_storage_reuses_partial_slots_and_blocks,
        incremental_major_accounts_new_large_cells,
        oversized_large_allocations_leave_heap_usable,
        minor_defers_dead_owners_until_their_finalizers_run,
        deferred_owners_wait_across_minors_until_a_major_sweep,
        incremental_major_finalizes_the_deferred_owners_it_reaches,
        deferred_sweep_recycles_a_block_left_empty,
        teardown_finalizes_deferred_owners_once,
    };
    usize passed = 0;
    for (usize i = 0; i < countof(checks); i++) {
        if (run_check(checks[i])) passed++;
    }
    printf("gc-minor-sweep PASS %zu/%zu\n", passed, (usize) countof(checks));
    printf("gc-minor-sweep inspected cells: narrow=%zu wide=%zu for three young allocations\n",
        g_narrow_minor_cells, g_wide_minor_cells);
    return passed == countof(checks) ? 0 : 1;
}

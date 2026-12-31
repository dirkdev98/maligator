#include <stdio.h>

#include "gc.h"
#include "weak_collection.h"
#include "hash_index.h"
#include "intrinsics.h"
#include "map_object.h"
#include "set_object.h"
#include "vm.h"

extern const MalRuntimeImage mal_runtime_image;
#define CHECK(test) do { if (!(test)) { fprintf(stderr, "map-storage:%d\n", __LINE__); return 1; } } while (0)

static int check_clear_during_mark(MalVm *vm) {
    MalMapObject *maps[4];
    MalMapIter cursors[4];
    MalWeakSetObject *observed = mal_weak_set_object_new(&vm->heap, nullptr, false);
    MalValue roots[5] = {mal_value_from_weak_set_object(observed)};
    MalRootSpan span;
    mal_gc_root(&span, roots, countof(roots));
    for (usize mode = 0; mode < countof(maps); mode++) {
        maps[mode] = mal_map_object_new(&vm->heap, nullptr);
        roots[mode + 1] = mal_value_from_map_object(maps[mode]);
        for (i32 index = 0; index < 32; index++) {
            MalValue key = mode < 2 ? mal_value_from_i32(index)
                : mal_value_from_object(mal_object_new(&vm->heap, nullptr));
            MalValue value = mal_value_from_object(mal_object_new(&vm->heap, nullptr));
            mal_map_object_set(maps[mode], key, value);
            mal_weak_set_object_add(observed, value);
            if (mode >= 2) mal_weak_set_object_add(observed, key);
        }
        mal_map_object_remember_entry(maps[mode], 1);
        mal_map_iter_init(&cursors[mode], maps[mode]->entries);
        if ((mode & 1) != 0) mal_map_storage_pin(maps[mode]->entries);
    }
    // The cycle's last minor reclaims young snapshot cells nothing reaches any more, so
    // promote the entries to observe what the snapshot alone retains. The next major
    // under the fixed cadence snapshots roots without tracing their Map entries yet.
    mal_gc_collect(vm);
    for (i32 attempt = 0; attempt < 16 && !mal_gc_marking_active; attempt++) {
        vm->heap.next_gc_at = 1;
        mal_gc_poll = true;
        mal_gc_safepoint(vm);
    }
    CHECK(mal_gc_marking_active);
    for (usize mode = 0; mode < countof(maps); mode++) {
        mal_map_object_clear(maps[mode]);
        CHECK(mal_map_object_size(maps[mode]) == 0);
        CHECK(mal_map_object_entry_hint(maps[mode], mal_value_from_f64(0.0)) == 0);
        CHECK(mal_map_storage_order_length(maps[mode]->entries) == ((mode & 1) != 0 ? 32 : 0));
        if ((mode & 1) == 0) {
            CHECK(mal_map_storage_key_domain(maps[mode]->entries) == MAL_MAP_KEYS_EMPTY);
            CHECK(mal_map_storage_allocation_bytes(maps[mode]->entries) <= 128);
        }
        mal_map_object_set(maps[mode], mal_value_from_i32(7), MAL_VALUE_UNDEFINED);
        MalValue key, value;
        CHECK(mal_map_iter_next(&cursors[mode], &key, &value));
        CHECK(key == mal_value_from_f64(7.0) && value == MAL_VALUE_UNDEFINED);
        CHECK(!mal_map_iter_next(&cursors[mode], &key, &value));
        if ((mode & 1) != 0) mal_map_storage_unpin(maps[mode]->entries);
    }
    CHECK(mal_gc_finish_pending_cycle(vm));
    CHECK(mal_weak_set_object_size(observed) == 192);
    mal_gc_collect(vm);
    CHECK(mal_weak_set_object_size(observed) == 0);
    for (usize mode = 0; mode < countof(maps); mode++) {
        CHECK(mal_map_object_size(maps[mode]) == 1);
        CHECK(mal_map_object_has(maps[mode], mal_value_from_i32(7)));
    }
    mal_gc_unroot(&span);
    return 0;
}

static int check_storage(MalVm *vm) {
    MalMapObject *map = mal_map_object_new(&vm->heap, nullptr);
    CHECK(map->entries == nullptr);
    CHECK(!mal_map_object_has(map, MAL_VALUE_UNDEFINED));
    CHECK(!mal_map_object_delete(map, MAL_VALUE_TRUE));
    CHECK(mal_map_object_get(map, MAL_VALUE_NULL) == MAL_VALUE_UNDEFINED);
    CHECK(map->entries == nullptr);
    CHECK(mal_map_object_reserve(map, 64));
    usize small_bytes = mal_map_storage_allocation_bytes(map->entries);
    CHECK(small_bytes <= 128);
    for (i32 i = 0; i < 2; i++) mal_map_object_set(map, mal_value_from_i32(i), mal_value_from_i32(i + 10));
    CHECK(mal_map_storage_allocation_bytes(map->entries) == small_bytes);
    for (i32 i = 2; i < 64; i++) mal_map_object_set(map, mal_value_from_i32(i), mal_value_from_i32(i + 10));
    CHECK(mal_map_storage_key_domain(map->entries) == MAL_MAP_KEYS_INT32);
    CHECK(mal_map_storage_traced_slots(map->entries) == 64);
    usize int_bytes = mal_map_storage_allocation_bytes(map->entries);
    CHECK(!mal_map_object_has(map, MAL_VALUE_TRUE));
    const MalValue missing_numbers[] = {
        mal_value_from_f64(0.5), mal_value_from_f64(2147483648.0),
        MAL_VALUE_NAN, MAL_VALUE_POSITIVE_INFINITY, MAL_VALUE_NEGATIVE_INFINITY
    };
    for (usize i = 0; i < countof(missing_numbers); i++) {
        CHECK(!mal_map_object_has(map, missing_numbers[i]));
        CHECK(!mal_map_object_delete(map, missing_numbers[i]));
        CHECK(mal_map_object_get(map, missing_numbers[i]) == MAL_VALUE_UNDEFINED);
    }
    CHECK(mal_map_object_get(map, mal_value_from_f64(17.0)) == mal_value_from_i32(27));
    mal_map_object_set(map, mal_value_from_f64(17.0), MAL_VALUE_TRUE);
    CHECK(mal_map_storage_key_domain(map->entries) == MAL_MAP_KEYS_INT32);
    CHECK(mal_map_object_size(map) == 64 && mal_map_storage_allocation_bytes(map->entries) == int_bytes);

    MalMapIter cursor;
    mal_map_iter_init(&cursor, map->entries);
    mal_map_storage_pin(map->entries);
    MalValue key, value;
    CHECK(mal_map_iter_next(&cursor, &key, &value) && mal_value_to_f64(key) == 0.0);
    CHECK(mal_map_object_delete(map, mal_value_from_i32(1)));
    mal_map_object_set(map, mal_value_from_f64(0.5), MAL_VALUE_FALSE);
    CHECK(mal_map_storage_key_domain(map->entries) == MAL_MAP_KEYS_NUMBER);
    CHECK(mal_map_storage_traced_slots(map->entries) == 64);
    MalValue object = mal_value_from_object(mal_object_new(&vm->heap, nullptr));
    mal_map_object_set(map, object, MAL_VALUE_NULL);
    CHECK(mal_map_storage_key_domain(map->entries) == MAL_MAP_KEYS_GENERIC);
    CHECK(mal_map_object_get(map, mal_value_from_i32(17)) == MAL_VALUE_TRUE);
    CHECK(mal_map_object_get(map, object) == MAL_VALUE_NULL);
    for (i32 i = 2; i < 64; i++) {
        CHECK(mal_map_iter_next(&cursor, &key, &value) && mal_value_to_f64(key) == i);
        CHECK(value == (i == 17 ? MAL_VALUE_TRUE : mal_value_from_i32(i + 10)));
    }
    CHECK(mal_map_iter_next(&cursor, &key, &value) && mal_value_to_f64(key) == 0.5 && value == MAL_VALUE_FALSE);
    CHECK(mal_map_iter_next(&cursor, &key, &value) && key == object && value == MAL_VALUE_NULL);
    mal_map_object_clear(map);
    CHECK(mal_map_storage_order_length(map->entries) == 66);
    mal_map_object_set(map, MAL_VALUE_TRUE, MAL_VALUE_FALSE);
    CHECK(mal_map_iter_next(&cursor, &key, &value) && key == MAL_VALUE_TRUE && value == MAL_VALUE_FALSE);
    CHECK(!mal_map_iter_next(&cursor, &key, &value));
    mal_map_storage_unpin(map->entries);
    mal_map_object_compact(map);
    CHECK(mal_map_storage_order_length(map->entries) == 1);
    CHECK(mal_map_storage_allocation_bytes(map->entries) == small_bytes);
    mal_map_object_clear(map);
    CHECK(mal_map_storage_key_domain(map->entries) == MAL_MAP_KEYS_EMPTY);
    CHECK(!mal_map_object_reserve(map, SIZE_MAX));

    MalMapObject *generic = mal_map_object_new(&vm->heap, nullptr);
    for (i32 i = 0; i < 63; i++) mal_map_object_set(generic, mal_value_from_i32(i), MAL_VALUE_UNDEFINED);
    mal_map_object_set(generic, MAL_VALUE_TRUE, MAL_VALUE_UNDEFINED);
    CHECK(int_bytes < mal_map_storage_allocation_bytes(generic->entries));
    return 0;
}

static int check_transitions(MalVm *vm) {
    for (i32 generic = 0; generic < 2; generic++) {
        MalMapObject *map = mal_map_object_new(&vm->heap, nullptr);
        for (i32 i = 0; i < 64; i++) {
            MalValue key = generic && i == 63 ? MAL_VALUE_TRUE : mal_value_from_i32(i);
            mal_map_object_set(map, key, mal_value_from_i32(i + 100));
        }
        mal_map_storage_pin(map->entries);
        for (i32 i = 0; i < 60; i++) CHECK(mal_map_object_delete(map, mal_value_from_i32(i)));
        mal_map_storage_unpin(map->entries);
        mal_map_object_compact(map);
        CHECK(mal_map_storage_order_length(map->entries) == 4);
        CHECK(mal_map_storage_allocation_bytes(map->entries) <= 128);
        for (i32 i = 100; i < 116; i++) mal_map_object_set(map, mal_value_from_i32(i), mal_value_from_i32(i + 100));
        for (i32 i = 60; i < 64; i++) {
            MalValue key = generic && i == 63 ? MAL_VALUE_TRUE : mal_value_from_i32(i);
            CHECK(mal_map_object_get(map, key) == mal_value_from_i32(i + 100));
        }
        for (i32 i = 100; i < 116; i++) CHECK(mal_map_object_get(map, mal_value_from_i32(i)) == mal_value_from_i32(i + 100));
    }
    MalMapObject *strings = mal_map_object_new(&vm->heap, nullptr);
    MalValue first = MAL_VALUE_UNDEFINED;
    for (i32 i = 0; i < 5; i++) {
        char text[32];
        int length = snprintf(text, sizeof(text), "collision-member-%d", i);
        MalValue key = mal_value_from_string(mal_string_new_latin1_copy(&vm->heap, (const u8 *) text, (usize) length));
        if (i == 0) first = key;
        mal_map_object_set(strings, key, mal_value_from_i32(i + 1));
    }
    CHECK(mal_map_storage_key_domain(strings->entries) == MAL_MAP_KEYS_STRING);
    for (i32 i = 0;; i++) {
        MalValue query = mal_collection_canonical_value(mal_value_from_i32(i));
        if (mal_hash_tag(mal_key_hash_value(query)) != mal_hash_tag(mal_key_hash_value(first))) continue;
        CHECK(!mal_map_object_has(strings, query));
        CHECK(mal_map_object_get(strings, query) == MAL_VALUE_UNDEFINED);
        CHECK(!mal_map_object_delete(strings, query));
        break;
    }
    CHECK(mal_map_object_get(strings, first) == mal_value_from_i32(1));
    CHECK(mal_map_object_size(strings) == 5);
    return 0;
}

static int check_value_tombstones(MalVm *vm) {
    MalMapObject *map = mal_map_object_new(&vm->heap, nullptr);
    bool inserted = false;
    u32 entry = mal_map_object_upsert_canonical(map, mal_value_from_f64(0.0), &inserted);
    CHECK(inserted && mal_map_object_size(map) == 1);
    CHECK(mal_map_object_has(map, mal_value_from_i32(0)));
    CHECK(mal_map_storage_value(map->entries, entry) == MAL_VALUE_UNDEFINED);
    mal_map_object_set(map, mal_value_from_i32(1), MAL_VALUE_NULL);
    mal_map_object_set(map, mal_value_from_i32(2), MAL_VALUE_UNDEFINED);
    mal_map_object_set(map, mal_value_from_i32(3), MAL_VALUE_TRUE);
    usize inline_bytes = mal_map_storage_allocation_bytes(map->entries);
    CHECK(inline_bytes <= 128);
    entry = mal_map_object_find_canonical(map, mal_value_from_f64(1.0));
    mal_map_object_remember_entry(map, entry);
    CHECK(mal_map_object_entry_hint(map, mal_value_from_f64(1.0)) == entry);

    MalMapIter cursor;
    MalValue key, value;
    mal_map_iter_init(&cursor, map->entries);
    mal_map_storage_pin(map->entries);
    CHECK(mal_map_iter_next(&cursor, &key, &value));
    CHECK(key == mal_value_from_f64(0.0) && value == MAL_VALUE_UNDEFINED);
    CHECK(mal_map_object_delete(map, mal_value_from_i32(1)));
    CHECK(mal_map_object_entry_hint(map, mal_value_from_f64(1.0)) == 0);
    CHECK(!mal_map_object_has(map, mal_value_from_i32(1)));
    CHECK(mal_map_object_has(map, mal_value_from_i32(2)));
    mal_map_object_set(map, mal_value_from_i32(4), MAL_VALUE_UNDEFINED);
    CHECK(mal_map_storage_order_length(map->entries) == 5);
    CHECK(mal_map_storage_allocation_bytes(map->entries) > inline_bytes);
    CHECK(mal_map_storage_key_domain(map->entries) == MAL_MAP_KEYS_INT32);
    CHECK(mal_map_object_reserve(map, 32));
    for (i32 i = 5; i < 16; i++) mal_map_object_set(map, mal_value_from_i32(i), MAL_VALUE_UNDEFINED);
    CHECK(mal_map_iter_next(&cursor, &key, &value));
    CHECK(key == mal_value_from_f64(2.0) && value == MAL_VALUE_UNDEFINED);

    mal_map_object_set(map, mal_value_from_f64(0.5), MAL_VALUE_UNDEFINED);
    CHECK(mal_map_storage_key_domain(map->entries) == MAL_MAP_KEYS_NUMBER);
    CHECK(!mal_map_object_has(map, mal_value_from_i32(1)));
    mal_map_object_set(map, MAL_VALUE_TRUE, MAL_VALUE_UNDEFINED);
    CHECK(mal_map_storage_key_domain(map->entries) == MAL_MAP_KEYS_GENERIC);
    CHECK(mal_map_object_reserve(map, 64));
    CHECK(mal_map_object_size(map) == 17);
    CHECK(mal_map_storage_order_length(map->entries) == 18);
    MalMapIter from_start;
    mal_map_iter_init(&from_start, map->entries);
    for (i32 i = 0; i < 16; i++) {
        if (i == 1) continue;
        CHECK(mal_map_iter_next(&from_start, &key, &value));
        CHECK(key == mal_value_from_f64((f64) i));
        CHECK(value == (i == 3 ? MAL_VALUE_TRUE : MAL_VALUE_UNDEFINED));
    }
    CHECK(mal_map_iter_next(&from_start, &key, &value));
    CHECK(key == mal_value_from_f64(0.5) && value == MAL_VALUE_UNDEFINED);
    CHECK(mal_map_iter_next(&from_start, &key, &value));
    CHECK(key == MAL_VALUE_TRUE && value == MAL_VALUE_UNDEFINED);
    CHECK(!mal_map_iter_next(&from_start, &key, &value));
    for (i32 i = 3; i < 16; i++) {
        CHECK(mal_map_iter_next(&cursor, &key, &value));
        CHECK(key == mal_value_from_f64((f64) i));
        CHECK(value == (i == 3 ? MAL_VALUE_TRUE : MAL_VALUE_UNDEFINED));
    }
    CHECK(mal_map_iter_next(&cursor, &key, &value));
    CHECK(key == mal_value_from_f64(0.5) && value == MAL_VALUE_UNDEFINED);
    CHECK(mal_map_iter_next(&cursor, &key, &value));
    CHECK(key == MAL_VALUE_TRUE && value == MAL_VALUE_UNDEFINED);

    mal_map_object_clear(map);
    CHECK(mal_map_object_size(map) == 0 && mal_map_storage_order_length(map->entries) == 18);
    CHECK(!mal_map_object_has(map, mal_value_from_i32(2)));
    mal_map_object_set(map, mal_value_from_i32(2), MAL_VALUE_UNDEFINED);
    mal_map_object_set(map, mal_value_from_f64(0.5), MAL_VALUE_UNDEFINED);
    mal_map_object_set(map, MAL_VALUE_NULL, MAL_VALUE_FALSE);
    mal_map_object_set(map, MAL_VALUE_TRUE, MAL_VALUE_UNDEFINED);
    const MalValue survivors[] = {
        mal_value_from_f64(2.0), mal_value_from_f64(0.5), MAL_VALUE_NULL, MAL_VALUE_TRUE
    };
    for (usize i = 0; i < countof(survivors); i++) {
        CHECK(mal_map_iter_next(&cursor, &key, &value));
        CHECK(key == survivors[i] && value == (i == 2 ? MAL_VALUE_FALSE : MAL_VALUE_UNDEFINED));
    }
    CHECK(!mal_map_iter_next(&cursor, &key, &value));
    mal_map_iter_init(&from_start, map->entries);
    for (usize i = 0; i < countof(survivors); i++) {
        CHECK(mal_map_iter_next(&from_start, &key, &value));
        CHECK(key == survivors[i] && value == (i == 2 ? MAL_VALUE_FALSE : MAL_VALUE_UNDEFINED));
    }
    CHECK(!mal_map_iter_next(&from_start, &key, &value));
    entry = mal_map_object_find_canonical(map, survivors[0]);
    mal_map_object_remember_entry(map, entry);
    CHECK(mal_map_object_entry_hint(map, survivors[0]) == entry);
    mal_map_storage_unpin(map->entries);
    mal_map_object_compact(map);
    CHECK(mal_map_storage_order_length(map->entries) == 4);
    CHECK(mal_map_storage_allocation_bytes(map->entries) == inline_bytes);
    CHECK(mal_map_object_entry_hint(map, survivors[0]) == 0);
    for (usize i = 0; i < countof(survivors); i++) {
        CHECK(mal_map_object_has(map, survivors[i]));
        CHECK(mal_map_object_get(map, survivors[i]) == (i == 2 ? MAL_VALUE_FALSE : MAL_VALUE_UNDEFINED));
    }

    for (i32 i = 100; i < 113; i++) mal_map_object_set(map, mal_value_from_i32(i), MAL_VALUE_UNDEFINED);
    CHECK(mal_map_storage_allocation_bytes(map->entries) > inline_bytes);
    CHECK(mal_map_object_size(map) == 17 && mal_map_storage_order_length(map->entries) == 17);
    mal_map_iter_init(&cursor, map->entries);
    for (usize i = 0; i < countof(survivors); i++) {
        CHECK(mal_map_iter_next(&cursor, &key, &value));
        CHECK(key == survivors[i] && value == (i == 2 ? MAL_VALUE_FALSE : MAL_VALUE_UNDEFINED));
    }
    for (i32 i = 100; i < 113; i++) {
        CHECK(mal_map_iter_next(&cursor, &key, &value));
        CHECK(key == mal_value_from_f64((f64) i) && value == MAL_VALUE_UNDEFINED);
    }
    CHECK(!mal_map_iter_next(&cursor, &key, &value));
    CHECK(!mal_map_object_has(map, mal_value_from_i32(1)));
    CHECK(!mal_map_object_has(map, mal_value_from_i32(3)));
    inserted = true;
    entry = mal_map_object_upsert_canonical(map, MAL_VALUE_TRUE, &inserted);
    CHECK(!inserted && mal_map_storage_value(map->entries, entry) == MAL_VALUE_UNDEFINED);
    return 0;
}

static int check_gc(MalVm *vm) {
    MalValue roots[3] = {MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED};
    MalRootSpan span;
    mal_gc_root(&span, roots, countof(roots));
    roots[0] = mal_value_from_array_object(mal_intrinsic_new_dense_pair(vm, mal_value_from_i32(0), MAL_VALUE_NULL));
    roots[1] = mal_value_from_array_object(mal_intrinsic_new_dense_pair(vm, mal_value_from_i32(1), MAL_VALUE_NULL));
    roots[2] = mal_value_from_array_object(mal_intrinsic_new_dense_pair(vm, roots[0], roots[1]));
    MalCompletion constructed = mal_vm_construct_value(vm, vm->intrinsics[MAL_INTRINSIC_MAP_CONSTRUCTOR], &roots[2], 1);
    CHECK(constructed.kind == MAL_COMPLETION_NORMAL && mal_value_is_map_object(constructed.value));
    roots[0] = constructed.value;
    MalMapObject *numeric = mal_value_to_map_object(roots[0]);
    CHECK(mal_map_object_size(numeric) == 2 && mal_map_storage_allocation_bytes(numeric->entries) == 0);
    MalWeakMapObject *weak = mal_weak_map_object_new(&vm->heap, nullptr);
    roots[1] = mal_value_from_weak_map_object(weak);
    roots[2] = mal_value_from_object(mal_object_new(&vm->heap, nullptr));
    for (i32 i = 0; i < 64; i++) {
        MalObject *object = mal_object_new(&vm->heap, nullptr);
        mal_map_object_set(numeric, mal_value_from_i32(i), mal_value_from_object(object));
        if (i == 1) {
            mal_gc_collect(vm);
            CHECK(mal_value_is_object(mal_map_object_get(numeric, mal_value_from_i32(i))));
        }
    }
    mal_weak_map_object_set(weak, roots[2], roots[0]);
    mal_gc_collect(vm);
    CHECK(mal_map_storage_key_domain(numeric->entries) == MAL_MAP_KEYS_INT32);
    for (i32 i = 0; i < 64; i++) {
        CHECK(mal_value_is_object(mal_map_object_get(numeric, mal_value_from_i32(i))));
    }
    u32 entry;
    CHECK(mal_value_is_object(mal_map_object_get_borrowed(numeric, mal_value_from_f64(17.0), &entry)));
    CHECK(entry != 0);
    MalValue young = mal_value_from_object(mal_object_new(&vm->heap, nullptr));
    mal_map_object_set_borrowed(numeric, mal_value_from_f64(17.0), young, entry);
    MalValue young_weak = mal_value_from_object(mal_object_new(&vm->heap, nullptr));
    mal_weak_map_object_set(weak, roots[2], young_weak);
    vm->heap.next_gc_at = 1;
    mal_gc_poll = true;
    mal_gc_safepoint(vm);
    mal_gc_finish_pending_cycle(vm);
    CHECK(mal_map_object_get(numeric, mal_value_from_i32(17)) == young);
    CHECK(mal_weak_map_object_get(weak, roots[2]) == young_weak);
    roots[2] = MAL_VALUE_UNDEFINED;
    mal_gc_collect(vm);
    CHECK(mal_weak_map_object_size(weak) == 0);
    mal_gc_unroot(&span);
    return 0;
}

static int check_borrowed_keys(MalVm *vm) {
    MalValue roots[5] = {MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED,
        MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED};
    MalRootSpan span;
    mal_gc_root(&span, roots, countof(roots));
    MalMapObject *map = mal_map_object_new(&vm->heap, nullptr);
    roots[0] = mal_value_from_map_object(map);
    roots[1] = mal_value_from_string(mal_string_new_ascii(&vm->heap, "first entry", 11));
    roots[2] = mal_value_from_string(mal_string_new_ascii(&vm->heap, "second entry", 12));
    roots[3] = mal_value_from_string(mal_string_new_ascii(&vm->heap, "first entry", 11));
    CHECK(roots[1] != roots[3]);
    mal_map_object_set(map, roots[1], MAL_VALUE_UNDEFINED);
    mal_map_object_set(map, roots[2], MAL_VALUE_NULL);
    u32 first, second;
    CHECK(mal_map_object_get_borrowed(map, roots[1], &first) == MAL_VALUE_UNDEFINED);
    CHECK(mal_map_object_get_borrowed(map, roots[2], &second) == MAL_VALUE_NULL);
    CHECK(first != 0 && second != 0 && first != second);
    mal_gc_collect(vm);
    roots[4] = mal_value_from_object(mal_object_new(&vm->heap, nullptr));
    mal_map_object_set_borrowed(map, roots[3], roots[4], first);
    CHECK(mal_map_object_size(map) == 2 && mal_map_object_get(map, roots[1]) == roots[4]);
    mal_map_object_clear(map);
    mal_map_object_set(map, roots[2], MAL_VALUE_FALSE);
    mal_map_object_set_borrowed(map, roots[3], roots[4], first);
    CHECK(mal_map_object_size(map) == 2);
    CHECK(mal_map_object_get(map, roots[2]) == MAL_VALUE_FALSE);
    CHECK(mal_map_object_get(map, roots[1]) == roots[4]);
    mal_map_object_set_borrowed(map, roots[2], MAL_VALUE_TRUE, UINT32_MAX);
    CHECK(mal_map_object_get(map, roots[2]) == MAL_VALUE_TRUE);
    mal_gc_collect(vm);
    CHECK(mal_map_object_get(map, roots[3]) == roots[4]);
    mal_gc_unroot(&span);
    return 0;
}

static int check_iterator_pin_lifetime(MalVm *vm) {
    for (u32 initial_size = 0; initial_size <= 1; initial_size++) {
        MalMapObject *map = mal_map_object_new_with_hint(&vm->heap, nullptr, initial_size);
        mal_map_object_set(map, MAL_VALUE_TRUE, MAL_VALUE_NULL);
        mal_map_storage_pin(map->entries);
        MalMapPins *first = mal_map_object_pin_iterator(map);
        MalMapPins *second = mal_map_object_pin_iterator(map);
        mal_map_storage_unpin(map->entries);
        mal_map_iterator_unpin(first);
        mal_gc_collect(vm);
        usize retained = vm->heap.current_usage.raw_owned_bytes;
        mal_map_iterator_unpin(second);
        CHECK(vm->heap.current_usage.raw_owned_bytes < retained);
    }
    return 0;
}

static int check_empty_release(MalVm *vm) {
    MalMapObject *map = mal_map_object_new(&vm->heap, nullptr);
    mal_map_object_set(map, MAL_VALUE_TRUE, MAL_VALUE_NULL);
    CHECK(map->entries != nullptr);
    CHECK(mal_map_object_delete(map, MAL_VALUE_TRUE));
    CHECK(map->entries == nullptr);
    mal_map_object_set(map, MAL_VALUE_TRUE, MAL_VALUE_NULL);
    MalMapStorage *pinned = map->entries;
    mal_map_storage_pin(pinned);
    CHECK(mal_map_object_delete(map, MAL_VALUE_TRUE));
    mal_map_object_clear(map);
    CHECK(map->entries == pinned && mal_map_object_size(map) == 0);
    mal_map_storage_unpin(pinned);
    mal_map_object_compact(map);
    CHECK(map->entries == nullptr);
    mal_map_object_set(map, MAL_VALUE_FALSE, MAL_VALUE_NULL);
    mal_map_object_clear(map);
    CHECK(map->entries == nullptr);

    MalValue root = mal_value_from_map_object(map);
    MalRootSpan span;
    mal_gc_root(&span, &root, 1);
    mal_gc_collect(vm);
    mal_map_object_set(map, MAL_VALUE_TRUE, MAL_VALUE_NULL);
    CHECK(mal_map_object_delete(map, MAL_VALUE_TRUE));
    CHECK(map->entries != nullptr && mal_map_object_size(map) == 0);
    mal_gc_unroot(&span);
    return 0;
}

static int check_copy_young_value(MalVm *vm) {
    MalValue roots[2] = {MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED};
    MalRootSpan span;
    mal_gc_root(&span, roots, countof(roots));
    MalMapObject *source = mal_map_object_new(&vm->heap, nullptr);
    roots[0] = mal_value_from_map_object(source);
    MalMapObject *copy = mal_map_object_new(&vm->heap, nullptr);
    roots[1] = mal_value_from_map_object(copy);
    for (i32 key = 0; key < 8; key++) {
        mal_map_object_set(source, mal_value_from_i32(key), mal_value_from_i32(key));
    }
    mal_gc_collect(vm);
    CHECK(mal_heap_mark_is_old(mal_heap_mark_load(&copy->object.header)));
    MalValue key = mal_value_from_i32(7);
    mal_map_object_set(source, key, mal_value_from_array_object(
        mal_intrinsic_new_dense_pair(vm, MAL_VALUE_TRUE, MAL_VALUE_NULL)));
    mal_map_object_copy_entries(copy, source);
    // Only the promoted copy now owns the young pair.
    mal_map_object_clear(source);
    vm->heap.next_gc_at = 1;
    mal_gc_poll = true;
    mal_gc_safepoint(vm);
    MalValue pair = mal_map_object_get(copy, key);
    CHECK(mal_value_is_array_object(pair));
    MalValue first;
    MalValue second;
    CHECK(mal_array_object_dense_pair(mal_value_to_array_object(pair), &first, &second));
    CHECK(first == MAL_VALUE_TRUE && second == MAL_VALUE_NULL);
    mal_gc_unroot(&span);
    return 0;
}

int main(void) {
    // Every value here is rooted explicitly; stale C locals must not retain cells.
    mal_gc_test_precise_stack_roots = true;
    MalVm *vm = mal_vm_allocate(&mal_runtime_image, sizeof *vm);
    mal_vm_init(vm, &mal_runtime_image);
    vm->heap.next_gc_at = SIZE_MAX;
    if (check_clear_during_mark(vm) || check_storage(vm) || check_transitions(vm) || check_value_tombstones(vm) || check_gc(vm) || check_borrowed_keys(vm) || check_empty_release(vm) || check_iterator_pin_lifetime(vm)) return 1;
    if (check_copy_young_value(vm)) return 1;
    mal_vm_free(vm);
    mal_vm_release(vm, &mal_runtime_image);
    puts("map-storage ABI PASS");
    return 0;
}

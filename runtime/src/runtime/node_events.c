#include "node_events.h"
#include "node_module.h"
#include "node_inspect.h"
#include "node_warning.h"
#include "node_async_hooks.h"

#include <math.h>
#include <string.h>
#include <stdlib.h>

#include "ascii.h"
#include "array_object.h"
#include "builtin_promise.h"
#include "builtin_symbol.h"
#include "function_object.h"
#include "gc.h"
#include "heap_string.h"
#include "heap_symbol.h"
#include "intern_store.h"
#include "intrinsics.h"
#include "microtask.h"
#include "object.h"
#include "object_ops.h"
#include "perf_stats.h"
#include "property_iter.h"
#include "property_store.h"
#include "value.h"
#include "value_ops.h"
#include "vm_ops.h"
#include "web_events_object.h"

#define EE_WEC (MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE)

static MAL_ISOLATE_LOCAL struct {
    MalNodeEventsChangeHook *intrinsics;
    MalNodeEventsChangeHook *receivers[128];
    usize receiver_count;
} ee_hooks;
static MAL_ISOLATE_LOCAL f64 ee_default_max_listeners = 10;

static MalNodeEventsChangeHook **ee_receiver_bucket(MalValue receiver) {
    uptr address = (uptr) mal_value_to_object(receiver) >> 4;
    return &ee_hooks.receivers[(address ^ (address >> 9)) % countof(ee_hooks.receivers)];
}

void mal_node_events_watch_changes(MalNodeEventsChangeHook *hook) {
    MalNodeEventsChangeHook **head = &ee_hooks.intrinsics;
    if (mal_value_is_object(hook->receiver)) {
        head = ee_receiver_bucket(hook->receiver);
        ee_hooks.receiver_count++;
    }
    hook->next = *head;
    *head = hook;
}

void mal_node_events_unwatch_changes(MalNodeEventsChangeHook *hook) {
    MalNodeEventsChangeHook **link = &ee_hooks.intrinsics;
    if (mal_value_is_object(hook->receiver)) {
        link = ee_receiver_bucket(hook->receiver);
        ee_hooks.receiver_count--;
    }
    while (*link != hook) link = &(*link)->next;
    *link = hook->next;
    hook->next = nullptr;
}

static MalKey ee_name_key(MalVm *vm, const char *name) {
    return mal_intrinsic_string_key(vm, (const byte *) name);
}

static void ee_notify_changed(MalVm *vm, MalValue receiver) {
    for (MalNodeEventsChangeHook *hook = ee_hooks.intrinsics; hook != nullptr; hook = hook->next) {
        if (vm->intrinsics[hook->intrinsic] == receiver) hook->changed(vm, receiver, hook->owner);
    }
    if (ee_hooks.receiver_count == 0) return;
    for (MalNodeEventsChangeHook *hook = *ee_receiver_bucket(receiver); hook != nullptr; hook = hook->next) {
        if (hook->receiver == receiver) hook->changed(vm, receiver, hook->owner);
    }
}

static MalKey ee_hot_key(MalVm *vm, MalHotIntrinsicKey key) {
    return mal_intrinsic_hot_string_key(vm, key);
}

static bool ee_string_is(MalValue value, const char *ascii) {
    if (!mal_value_is_string(value)) {
        return false;
    }
    return mal_string_equals_ascii(mal_value_to_string(value), ascii);
}

static bool ee_require_receiver(MalVm *vm, MalValue receiver, MalObject **out) {
    if (!mal_value_is_object(receiver)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                           "EventEmitter method called on incompatible receiver");
        return false;
    }
    *out = mal_value_to_object(receiver);
    return true;
}

/*
 * A constructed emitter's own fields, with room for the few a subclass constructor
 * adds, and the event table's first event names, so neither grows malloc'd slot
 * storage for the common case.
 */
#define EE_RECEIVER_SLOTS 8
#define EE_EVENT_TABLE_SLOTS 4

static MalObject *ee_new_event_table(MalVm *vm) {
    return mal_object_new_reserved(&vm->heap, nullptr, EE_EVENT_TABLE_SLOTS);
}

/* The named events, plus room for the few more a stream's users usually add. */
#define EE_SHAPED_TABLE_SLOTS 12

static MalValue ee_new_shaped_table(MalVm *vm, MalNodeEventsTable kind, MalValue prefinish) {
    static const char *const readable[] = {"close", "error", "data", "end", "readable"};
    static const char *const writable[] = {"close", "error", "prefinish", "finish", "drain"};
    enum { DUPLEX_PREFINISH_SLOT = 2 };
    static const char *const duplex[] = {
        "close", "error", "prefinish", "finish", "drain", "data", "end", "readable",
    };
    static const char *const outgoing[] = {"close", "error", "finish", "prefinish", "drain"};
    static const struct {
        const char *const *names;
        u32 count;
    } tables[MAL_NODE_EVENTS_TABLE_COUNT] = {
        [MAL_NODE_EVENTS_TABLE_READABLE] = {readable, countof(readable)},
        [MAL_NODE_EVENTS_TABLE_WRITABLE] = {writable, countof(writable)},
        [MAL_NODE_EVENTS_TABLE_DUPLEX] = {duplex, countof(duplex)},
        [MAL_NODE_EVENTS_TABLE_OUTGOING] = {outgoing, countof(outgoing)},
    };
    /*
     * Node builds the table with an object literal, which defines its keys whatever
     * Object.prototype holds, so the literal's final shape stands for every table of a
     * kind. Shapes live as long as their heap, which the identity check pins.
     */
    static MAL_ISOLATE_LOCAL struct {
        u64 heap_identity;
        MalShape *shape;
    } shapes[MAL_NODE_EVENTS_TABLE_COUNT];
    u32 count = tables[kind].count;
    if (shapes[kind].shape == nullptr || shapes[kind].heap_identity != vm->heap.identity) {
        MalString *keys[EE_SHAPED_TABLE_SLOTS];
        for (u32 i = 0; i < count; i++) {
            keys[i] = mal_value_to_string(
                mal_intrinsic_static_string_key(vm, (const byte *) tables[kind].names[i]).value);
        }
        shapes[kind].shape = mal_shape_from_string_keys(&vm->heap, keys, count);
        shapes[kind].heap_identity = vm->heap.identity;
    }
    static const MalValue empty_listeners[] = {
        MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED,
        MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED,
    };
    static_assert(countof(empty_listeners) >= countof(duplex));
    MalObject *table = mal_object_try_new_shaped_reserved(
        &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]),
        shapes[kind].shape, empty_listeners, count, EE_SHAPED_TABLE_SLOTS);
    if (table == nullptr) abort();
    if (!mal_value_is_undefined(prefinish)) {
        assert(kind == MAL_NODE_EVENTS_TABLE_DUPLEX);
        mal_object_field_initialize(table, mal_object_shape(table), DUPLEX_PREFINISH_SLOT, prefinish);
    }
    return mal_value_from_object(table);
}

MalValue mal_node_events_new_table(MalVm *vm, MalNodeEventsTable kind) {
    return ee_new_shaped_table(vm, kind, MAL_VALUE_UNDEFINED);
}

MalValue mal_node_events_new_transform_table(MalVm *vm, MalValue prefinish) {
    return ee_new_shaped_table(vm, MAL_NODE_EVENTS_TABLE_DUPLEX, prefinish);
}

#define EE_DEFERRED_TABLE_BASE (MAL_VALUE_STATIC | 0x20)

MalValue mal_node_events_deferred_table(MalNodeEventsTable kind) {
    return EE_DEFERRED_TABLE_BASE + kind;
}

static bool ee_is_deferred_table(MalValue value) {
    return value - EE_DEFERRED_TABLE_BASE < MAL_NODE_EVENTS_TABLE_COUNT;
}

static MalValue ee_materialize_table(MalVm *vm, MalObject *object, MalValue placeholder, bool *replace) {
    (void) object;
    assert(ee_is_deferred_table(placeholder));
    *replace = true;
    return mal_node_events_new_table(vm, (MalNodeEventsTable) (placeholder - EE_DEFERRED_TABLE_BASE));
}

// Node gives an emitter that loses its last listener a fresh table rather than delete.
static void ee_reset_events(MalVm *vm, MalValue receiver) {
    MalValue fresh = mal_value_from_object(ee_new_event_table(vm));
    MalObject *object = mal_value_to_object(receiver);
    if (object->header.type == MAL_HEAP_OBJECT && mal_shape_slot_holds_data_key(mal_object_shape(object), 0,
            mal_value_from_string(vm->hot_intrinsic_keys[MAL_HOT_KEY_EVENTS]))
        && (mal_object_shape(object)->props[0].attrs & MAL_PROPERTY_WRITABLE) && !object->is_prototype
        && !object->watched_method_proto && !object->primordial_locked) {
        mal_object_field_store_shaped(object, 0, fresh);
        return;
    }
    MalRootSpan root;
    mal_gc_root(&root, &fresh, 1);
    mal_object_set(mal_value_to_object(receiver), ee_hot_key(vm, MAL_HOT_KEY_EVENTS), fresh);
    mal_gc_unroot(&root);
}

/* EventEmitter intentionally uses Node's ordinary, visible state properties. This
 * makes EventEmitter.call(obj) and prototype mixins work without a new heap type;
 * the null-prototype event table and its listener arrays are traced normally. */
// The table of a constructed emitter or stream, which installs `_events` first, or null.
static inline __attribute__((always_inline)) MalObject *ee_constructed_events(MalVm *vm, const MalObject *object) {
    MalValue key = mal_value_from_string(vm->hot_intrinsic_keys[MAL_HOT_KEY_EVENTS]);
    if (!mal_shape_slot_holds_data_key(mal_object_shape(object), 0, key)) return nullptr;
    MalValue table = mal_object_field_load_shaped(object, 0);
    return mal_value_is_object(table) ? mal_value_to_object(table) : nullptr;
}

static MalObject *ee_read_events(MalVm *vm, const MalObject *object) {
    MalPropertyLookup lookup = mal_object_get_own_static(vm, object, (const byte *) "_events");
    return lookup.present && mal_value_is_object(lookup.desc.value)
        ? mal_value_to_object(lookup.desc.value) : nullptr;
}

static MalObject *ee_events(MalVm *vm, MalValue receiver, bool create) {
    MalObject *object;
    if (!ee_require_receiver(vm, receiver, &object)) {
        return nullptr;
    }
    MalObject *events = ee_constructed_events(vm, object);
    if (events != nullptr) return events;
    const MalShape *shape = mal_object_shape(object);
    if (shape->inline_count != 0 && (shape->props[0].attrs & MAL_SHAPE_DEFERRED_DATA)
        && shape->props[0].key == mal_value_from_string(vm->hot_intrinsic_keys[MAL_HOT_KEY_EVENTS])) {
        return create ? mal_value_to_object(mal_object_materialize_deferred_data(object, 0)) : nullptr;
    }
    // Mixins can put `_events` anywhere.
    events = ee_read_events(vm, object);
    if (events != nullptr || !create) return events;

    MalValue events_value = mal_value_from_object(ee_new_event_table(vm));
    MalRootSpan root;
    mal_gc_root(&root, &events_value, 1);
    mal_object_set(object, ee_hot_key(vm, MAL_HOT_KEY_EVENTS), events_value);
    mal_object_set(object, ee_hot_key(vm, MAL_HOT_KEY_EVENTS_COUNT), mal_value_from_i32(0));
    if (!mal_object_get_own_static(vm, object, (const byte *) "_maxListeners").present) {
        mal_object_set(object, ee_name_key(vm, "_maxListeners"), mal_value_new_undefined());
    }
    mal_gc_unroot(&root);
    return mal_value_to_object(events_value);
}

// A plain emitter installs its count after the table. Streams inherit zero until
// their first listener appends the own count after the subclass's fields.
static inline i32 ee_constructed_count_field(MalVm *vm, const MalObject *object) {
    const MalShape *shape = mal_object_shape(object);
    MalValue key = mal_value_from_string(vm->hot_intrinsic_keys[MAL_HOT_KEY_EVENTS_COUNT]);
    u32 index = 1;
    if (!mal_shape_slot_holds_data_key(shape, index, key)) {
        index = (u32) shape->inline_count - 1;
        if (!mal_shape_slot_holds_data_key(shape, index, key)) {
            i32 found = mal_shape_find(shape, (MalKey) {.kind = MAL_KEY_STRING, .value = key}, MAL_SHAPE_FIND_GET_OWN);
            if (found < 0 || (shape->props[found].attrs & MAL_PROPERTY_ACCESSOR)) return -1;
            index = (u32) found;
        }
    }
    if (!(shape->props[index].attrs & MAL_PROPERTY_WRITABLE) || object->is_prototype
        || object->watched_method_proto || object->primordial_locked) return -1;
    return (i32) shape->props[index].slot;
}

static void ee_set_event_count(MalVm *vm, MalValue receiver, i32 count) {
    MalObject *object = mal_value_to_object(receiver);
    i32 field = ee_constructed_count_field(vm, object);
    if (field >= 0) {
        mal_object_field_store_shaped(object, (u32) field, mal_value_from_i32(count));
        return;
    }
    mal_object_set(object, ee_hot_key(vm, MAL_HOT_KEY_EVENTS_COUNT), mal_value_from_i32(count));
}

static i32 ee_event_count(MalVm *vm, MalValue receiver) {
    MalObject *object = mal_value_to_object(receiver);
    i32 field = ee_constructed_count_field(vm, object);
    MalValue value;
    if (field >= 0) {
        value = mal_object_field_load_shaped(object, (u32) field);
    } else {
        MalPropertyLookup lookup = mal_object_get_own_static(vm, object, (const byte *) "_eventsCount");
        value = lookup.present ? lookup.desc.value : MAL_VALUE_UNDEFINED;
    }
    return mal_value_is_int32(value) ? mal_value_to_i32(value) : 0;
}

static i32 ee_adjust_event_count(MalVm *vm, MalValue receiver, i32 adjustment) {
    MalObject *object = mal_value_to_object(receiver);
    i32 field = ee_constructed_count_field(vm, object);
    if (field >= 0) {
        MalValue value = mal_object_field_load_shaped(object, (u32) field);
        i32 count = (mal_value_is_int32(value) ? mal_value_to_i32(value) : 0) + adjustment;
        mal_object_field_store_shaped(object, (u32) field, mal_value_from_i32(count));
        return count;
    }
    MalKey key = ee_hot_key(vm, MAL_HOT_KEY_EVENTS_COUNT);
    MalPropertyLookup lookup = mal_object_get_own(object, key);
    i32 count = (lookup.present && mal_value_is_int32(lookup.desc.value) ? mal_value_to_i32(lookup.desc.value) : 0)
        + adjustment;
    mal_object_set(object, key, mal_value_from_i32(count));
    return count;
}

/*
 * Tables up to this width are scanned by identity. Streams register several
 * lifecycle events, and an emit for an event nobody listens to, such as 'data'
 * on a piped stream, must then still miss without hashing its name.
 */
#define EE_EVENT_SCAN_SLOTS 16

static MalValue ee_listener_value(MalObject *events, MalKey event) {
    const MalShape *shape = mal_object_shape(events);
    if (mal_shape_slot_holds_data_key(shape, 0, event.value)) return mal_object_field_read(events, 0);
    // Registration and emit usually share interned names. Small event tables can
    // find those names by identity, including symbols, before a content lookup.
    if (shape->inline_count <= EE_EVENT_SCAN_SLOTS) {
        // A symbol or atom that no key matches by identity is absent, unless a
        // non-atom string key could hold the same name.
        bool exact = event.kind == MAL_KEY_SYMBOL
            || (event.kind == MAL_KEY_STRING && mal_value_to_string(event.value)->property_atom);
        for (u32 i = 0; i < shape->inline_count; i++) {
            MalValue key = shape->props[i].key;
            if (mal_shape_slot_holds_data_key(shape, i, event.value)) {
                return mal_object_field_read(events, shape->props[i].slot);
            }
            if (key == event.value || (mal_value_is_string(key) && !mal_value_to_string(key)->property_atom)) {
                exact = false;
            }
        }
        if (exact && mal_object_overflow(events) == nullptr) return mal_value_new_undefined();
    }
    if (event.kind == MAL_KEY_STRING) {
        i32 index = mal_shape_find(shape, event, MAL_SHAPE_FIND_GET_OWN);
        if (index >= 0) return mal_object_shaped_descriptor(events, &shape->props[index]).value;
        MalTable *overflow = mal_object_overflow(events);
        if (overflow == nullptr || events->overflow_private_only) return mal_value_new_undefined();
        MalPropertyLookup lookup = mal_property_lookup(overflow, event);
        return lookup.present ? lookup.desc.value : mal_value_new_undefined();
    }
    MalPropertyLookup lookup = mal_object_get_own(events, event);
    return lookup.present ? lookup.desc.value : mal_value_new_undefined();
}

static MalValue ee_array_value(MalArrayObject *array, u32 index) {
    MalValue value = mal_value_new_undefined();
    mal_array_object_dense_get(array, index, &value);
    return value;
}

static u32 ee_listener_length(MalValue listeners) {
    if (mal_value_is_callable(listeners)) {
        return 1;
    }
    return mal_value_is_array_object(listeners)
        ? mal_array_object_length(mal_value_to_array_object(listeners))
        : 0;
}

static MalValue ee_listener_at(MalValue listeners, u32 index) {
    return mal_value_is_callable(listeners)
        ? listeners
        : ee_array_value(mal_value_to_array_object(listeners), index);
}

static MalValue ee_key_value(MalVm *vm, MalKey key) {
    if (key.kind == MAL_KEY_INDEX) {
        return mal_value_from_string(mal_ops_to_string(&vm->heap, key.value));
    }
    return key.value;
}

static bool ee_event_key(MalVm *vm, MalValue value, MalKey *out) {
    if (mal_value_is_symbol(value)) {
        *out = (MalKey) {.kind = MAL_KEY_SYMBOL, .value = value};
        return true;
    }
    if (mal_value_is_string(value)) {
        const MalString *name = mal_value_to_string(value);
        if (name->property_atom && name->array_index_impossible) {
            *out = (MalKey) {.kind = MAL_KEY_STRING, .value = value};
            return true;
        }
    }
    return mal_vm_to_property_key(vm, value, out);
}

static MalValue ee_once_wrapper(
    MalVm *vm, MalValue this_value, const MalValue *args, i32 argc, MalValue new_target,
    MalValue callee);

enum { EE_ONCE_TARGET, EE_ONCE_EVENT, EE_ONCE_LISTENER, EE_ONCE_SLOTS };

static bool ee_is_once_wrapper(MalValue value) {
    if (!mal_value_is_native_function_object(value)) {
        return false;
    }
    MalNativeFunctionObject *function = mal_value_to_native_function_object(value);
    return mal_native_function_object_callback(function) == ee_once_wrapper;
}

static MalValue ee_original_listener(MalValue raw) {
    return ee_is_once_wrapper(raw)
        ? mal_native_function_object_get_slot(mal_value_to_native_function_object(raw), EE_ONCE_LISTENER)
        : raw;
}

static MalValue ee_copy_listener_array(
    MalVm *vm, MalValue old, i32 remove_index, MalValue inserted, bool prepend) {
    u32 old_length = ee_listener_length(old);
    u32 new_length = old_length + (mal_value_is_empty(inserted) ? 0u : 1u)
        - (remove_index >= 0 ? 1u : 0u);
    MalValue result =
        mal_value_from_array_object(mal_intrinsic_new_dense_array(vm, new_length));
    MAL_PERF_COUNT(node_event_listener_array_allocations);
    MAL_PERF_ADD(node_event_listener_array_copied_entries,
                 old_length - (remove_index >= 0 ? 1u : 0u));
    MalRootSpan root;
    mal_gc_root(&root, &result, 1);
    MalArrayObject *array = mal_value_to_array_object(result);
    u32 destination = 0;
    if (!mal_value_is_empty(inserted) && prepend) {
        mal_array_object_store(array, mal_key_index(destination++), inserted);
    }
    for (u32 i = 0; i < old_length; i++) {
        if ((i32) i != remove_index) {
            mal_array_object_store(array, mal_key_index(destination++),
                                   ee_listener_at(old, i));
        }
    }
    if (!mal_value_is_empty(inserted) && !prepend) {
        mal_array_object_store(array, mal_key_index(destination), inserted);
    }
    if (mal_value_is_array_object(old)) {
        MalKey key = mal_intrinsic_static_string_key(vm, "warned");
        MalPropertyLookup warned = mal_object_get_own(mal_value_to_object(old), key);
        if (warned.present) mal_object_define_own(mal_value_to_object(result), key, &warned.desc);
    }
    mal_gc_unroot(&root);
    return result;
}

/* name is static storage; the atom cache trusts its address. */
static bool ee_event_is(MalVm *vm, MalKey key, const char *name) {
    return key.kind == MAL_KEY_STRING
        && mal_string_equals(mal_value_to_string(key.value),
                             mal_intrinsic_static_ascii(vm, (const byte *) name));
}

/*
 * The EventEmitter constructor's slots keep the kCapture symbol and the strings every
 * once() needs, so registering one interns nothing.
 */
enum { EE_CTOR_CAPTURE, EE_CTOR_ONCE_NAME, EE_CTOR_LISTENER_KEY, EE_CTOR_SHAPE_MODE, EE_CTOR_SLOTS };

static MalValue ee_constructor_slot(MalVm *vm, i32 slot) {
    MalNativeFunctionObject *ctor = mal_value_to_native_function_object(
        vm->intrinsics[MAL_INTRINSIC_NODE_EVENT_EMITTER_CONSTRUCTOR]);
    return mal_native_function_object_get_slot(ctor, slot);
}

static MalKey ee_capture_key(MalVm *vm) {
    return mal_key_from_value(ee_constructor_slot(vm, EE_CTOR_CAPTURE));
}

static MalKey ee_shape_mode_key(MalVm *vm) {
    return mal_key_from_value(ee_constructor_slot(vm, EE_CTOR_SHAPE_MODE));
}

void mal_node_events_symbol_fields(MalVm *vm, MalKey keys[2]) {
    keys[0] = ee_shape_mode_key(vm);
    keys[1] = ee_capture_key(vm);
}

bool mal_node_events_capture_data(MalVm *vm, MalValue *out) {
    MalObject *prototype = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_NODE_EVENT_EMITTER_PROTOTYPE]);
    MalPropertyLookup capture = mal_object_get_own(prototype, ee_capture_key(vm));
    if (!capture.present || (capture.desc.flags & MAL_PROPERTY_ACCESSOR)) return false;
    *out = capture.desc.value;
    return true;
}

static bool ee_table_keeps_keys_resolved(MalVm *vm, const MalObject *object, const MalObject *events);

static inline bool ee_table_keeps_keys(MalVm *vm, MalValue receiver, const MalObject *events) {
    const MalObject *object = mal_value_to_object(receiver);
    if (!object->node_event_fields) return mal_object_prototype(events) != nullptr;
    const MalNativeFunctionObject *constructor = mal_value_to_native_function_object(
        vm->intrinsics[MAL_INTRINSIC_NODE_EVENT_EMITTER_CONSTRUCTOR]);
    if (mal_shape_slot_holds_data_key(mal_object_shape(object), 2, constructor->slots[EE_CTOR_SHAPE_MODE])) {
        return mal_value_is_truthy(mal_object_field_load_shaped(object, 2));
    }
    return ee_table_keeps_keys_resolved(vm, object, events);
}

static MalValue ee_get_capture_default(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    MalValue value;
    mal_vm_get_property(vm, vm->intrinsics[MAL_INTRINSIC_NODE_EVENT_EMITTER_PROTOTYPE],
        ee_capture_key(vm), &value);
    return value;
}

static MalValue ee_set_capture_default(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    MalValue value = argc > 0 ? args[0] : mal_value_new_undefined();
    if (!mal_value_is_boolean(value)) {
        mal_node_throw_invalid_arg_type(vm, "EventEmitter.captureRejections", "of type boolean", value);
    } else {
        mal_object_set(mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_NODE_EVENT_EMITTER_PROTOTYPE]),
            ee_capture_key(vm), value);
    }
    return mal_value_new_undefined();
}

// Slots retain the receiver followed by the rejection hook's arguments: reason, type, ...args.
static MalValue ee_deliver_rejection(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    MalNativeFunctionObject *task = mal_value_to_native_function_object(callee);
    MalValue emitter = task->slots[0];
    MalKey hook = mal_key_from_value(mal_node_registered_symbol(vm, "nodejs.rejection"));
    MalValue method;
    if (!mal_vm_get_property(vm, emitter, hook, &method)) return mal_value_new_undefined();
    if (mal_value_is_callable(method)) {
        if (mal_vm_get_property(vm, emitter, hook, &method))
            mal_vm_call_value(vm, method, emitter, task->slots + 1, task->slot_count - 1);
    } else {
        MalKey capture = ee_capture_key(vm);
        MalValue saved;
        if (!mal_vm_get_property(vm, emitter, capture, &saved)) return mal_value_new_undefined();
        MalRootSpan root;
        mal_gc_root(&root, &saved, 1);
        // Fallback error handlers may themselves return a rejected promise.
        mal_object_set(mal_value_to_object(emitter), capture, mal_value_new_boolean(false));
        mal_node_events_emit_named(vm, emitter, "error", task->slots + 1);
        mal_object_set(mal_value_to_object(emitter), capture, saved);
        mal_gc_unroot(&root);
    }
    return mal_value_new_undefined();
}

static MalValue ee_schedule_rejection(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    MalNativeFunctionObject *handler = mal_value_to_native_function_object(callee);
    // Each call by a thenable gets its own reason, even before the first tick runs.
    MalNativeFunctionObject *task = mal_native_function_object_new_with_slots_arity(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]), nullptr, 0,
        ee_deliver_rejection, handler->slots, handler->slot_count);
    mal_native_function_object_set_slot(task, 1, argc > 0 ? args[0] : mal_value_new_undefined());
    mal_vm_enqueue_next_tick(vm, mal_value_from_native_function_object(task));
    return mal_value_new_undefined();
}

// captureRejections for a listener that returned a value: a thenable's rejection becomes 'error'.
static __attribute__((noinline)) void ee_listener_returned(
    MalVm *vm, MalValue result, MalValue receiver, MalValue type, const MalValue *args, i32 argc) {
    MalValue roots[] = {result, mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue capture;
    if (!mal_vm_get_property(vm, receiver, ee_capture_key(vm), &capture) || !mal_value_is_truthy(capture))
        goto done;
    if (mal_vm_get_static(vm, roots[0], (const byte *) "then", &roots[1]) && mal_value_is_callable(roots[1])
        && mal_vm_get_static(vm, roots[1], (const byte *) "call", &roots[2])) {
        MalValue *slots = malloc(((usize) argc + 3) * sizeof(MalValue));
        if (slots == nullptr) {
            mal_vm_throw_allocation_error(vm);
            goto done;
        }
        slots[0] = receiver;
        slots[1] = mal_value_new_undefined();
        slots[2] = type;
        if (argc > 0) memcpy(slots + 3, args, (usize) argc * sizeof(MalValue));
        roots[3] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots_arity(
            &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]), nullptr, 1,
            ee_schedule_rejection, slots, argc + 3));
        free(slots);
        MalValue then_args[] = {roots[0], mal_value_new_undefined(), roots[3]};
        mal_vm_call_value(vm, roots[2], roots[1], then_args, countof(then_args));
    }
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        roots[0] = vm->completion.value;
        vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
        mal_node_events_emit_named(vm, receiver, "error", roots);
    }
done:
    mal_gc_unroot(&root);
}

/*
 * Every emit calls listeners through here, and nearly all of them return undefined,
 * so that answer returns before ee_listener_returned's roots and property loads.
 * Listeners are usually compiled closures, which the cached dispatch enters through
 * their compiled entry without mal_vm_call_value's out-of-line front.
 */
static inline __attribute__((always_inline)) void ee_call_listener(
    MalVm *vm, MalValue listener, MalValue receiver, MalValue type, const MalValue *args, i32 argc) {
    MalCompletion result = mal_vm_call_cached_checked(vm, listener, receiver, args, argc);
    if (result.kind == MAL_COMPLETION_THROW || mal_value_is_nil(result.value)) return;
    ee_listener_returned(vm, result.value, receiver, type, args, argc);
}

static void ee_throw_unhandled_error(MalVm *vm, MalValue reason) {
    if (mal_vm_instanceof(vm, reason, vm->intrinsics[MAL_INTRINSIC_ERROR_CONSTRUCTOR])) {
        vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_THROW, .value = reason};
        return;
    }
    if (vm->completion.kind == MAL_COMPLETION_THROW) return;

    MalValue inspected = mal_node_util_inspect(vm, MAL_VALUE_UNDEFINED, &reason, 1,
        MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED);
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        // Node falls back to string coercion when custom inspection throws.
        vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = MAL_VALUE_UNDEFINED};
        MalString *fallback;
        if (!mal_vm_to_string(vm, reason, &fallback)) return;
        inspected = mal_value_from_string(fallback);
    }
    MalRootSpan root;
    mal_gc_root(&root, &inspected, 1);
    MalTextBuffer message = {.heap = &vm->heap};
    mal_text_buffer_append_ascii(&message, (const byte *) "Unhandled error. (");
    mal_text_buffer_append_string(&message, mal_value_to_string(inspected));
    mal_text_buffer_push(&message, ')');
    mal_gc_unroot(&root);
    mal_node_throw_code_string(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
        mal_text_buffer_finish(&vm->heap, &message), "ERR_UNHANDLED_ERROR");
    if (mal_value_is_object(vm->completion.value)) {
        mal_intrinsic_define_data(vm, mal_value_to_object(vm->completion.value),
            (const byte *) "context", reason, EE_WEC);
    }
}

static bool ee_emit_listener_array(
    MalVm *vm, MalValue receiver, MalKey event, MalValue type, MalValue listeners, const MalValue *args,
    i32 argc);

// Calls `listeners`, the receiver's table entry for the event, which the caller looked up.
static bool ee_emit_listeners(
    MalVm *vm, MalValue receiver, MalKey event, MalValue type, MalValue listeners, const MalValue *args,
    i32 argc) {
    if (!mal_value_is_callable(listeners)) {
        return ee_emit_listener_array(vm, receiver, event, type, listeners, args, argc);
    }
    MalRootSpan root;
    mal_gc_root(&root, &listeners, 1);
    ee_call_listener(vm, listeners, receiver, type, args, argc);
    mal_gc_unroot(&root);
    return true;
}

// The snapshot of several listeners, or none, where an unheard 'error' throws.
static __attribute__((noinline)) bool ee_emit_listener_array(
    MalVm *vm, MalValue receiver, MalKey event, MalValue type, MalValue listeners, const MalValue *args,
    i32 argc) {
    MalRootSpan root;
    u32 length = mal_value_is_array_object(listeners)
        ? mal_array_object_length(mal_value_to_array_object(listeners)) : 0;
    if (length == 0) {
        MalValue key = event.value;
        mal_gc_root(&root, &key, 1);
        if (ee_event_is(vm, event, "error")) {
            ee_throw_unhandled_error(vm, argc > 0 ? args[0] : MAL_VALUE_UNDEFINED);
        }
        mal_gc_unroot(&root);
        return false;
    }
    // The snapshot keeps calling the listeners registered when the emit began.
    mal_gc_root(&root, &listeners, 1);
    for (u32 i = 0; i < length; i++) {
        MalValue listener = ee_array_value(mal_value_to_array_object(listeners), i);
        ee_call_listener(vm, listener, receiver, type, args, argc);
        if (vm->completion.kind == MAL_COMPLETION_THROW) break;
    }
    mal_gc_unroot(&root);
    return true;
}

static bool ee_emit_key(
    MalVm *vm, MalValue receiver, MalKey event, MalValue type, const MalValue *args, i32 argc) {
    MalObject *events = ee_events(vm, receiver, false);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return false;
    MalValue listeners = events == nullptr ? MAL_VALUE_UNDEFINED : ee_listener_value(events, event);
    return ee_emit_listeners(vm, receiver, event, type, listeners, args, argc);
}

// Whether the table holds listeners for 'newListener' or 'removeListener'.
static bool ee_has_listeners(MalVm *vm, MalObject *events, MalHotIntrinsicKey name) {
    return events != nullptr && ee_listener_length(ee_listener_value(events, ee_hot_key(vm, name))) > 0;
}

/* An event's listeners in a table, the inline field an ordinary [[Set]] of the event
 * would store to (-1 for the named path), and whether the table's newListener or
 * removeListener entry holds a listener. */
typedef struct EeLookup {
    MalValue listeners;
    i32 field;
    bool meta;
} EeLookup;

/*
 * Every add and remove reads the event and a meta event, then stores the event. A
 * small table whose keys are symbols and atoms answers all three in one pass by
 * identity; anything else takes the named lookups.
 */
static EeLookup ee_lookup(MalVm *vm, MalObject *events, MalKey event, MalHotIntrinsicKey meta_name) {
    MalValue meta_key = mal_value_from_string(mal_intrinsic_hot_ascii(vm, meta_name));
    const MalShape *shape = mal_object_shape(events);
    bool identity = event.kind == MAL_KEY_SYMBOL
        || (event.kind == MAL_KEY_STRING && mal_value_to_string(event.value)->property_atom);
    if (identity && shape->inline_count <= EE_EVENT_SCAN_SLOTS && mal_object_overflow(events) == nullptr) {
        bool plain = !events->is_prototype && !events->watched_method_proto && !events->primordial_locked;
        EeLookup found = {.listeners = mal_value_new_undefined(), .field = -1, .meta = false};
        u32 i = 0;
        for (; i < shape->inline_count; i++) {
            const MalShapeProp *prop = &shape->props[i];
            bool is_event = prop->key == event.value;
            if (is_event || prop->key == meta_key) {
                if (prop->attrs & MAL_PROPERTY_ACCESSOR) break;
                MalValue value = mal_object_field_read(events, prop->slot);
                if (prop->key == meta_key) found.meta = ee_listener_length(value) > 0;
                if (is_event) {
                    found.listeners = value;
                    if (plain && (prop->attrs & MAL_PROPERTY_WRITABLE)) found.field = (i32) prop->slot;
                }
            } else if (mal_value_is_string(prop->key) && !mal_value_to_string(prop->key)->property_atom) {
                break;
            }
        }
        if (i == shape->inline_count) return found;
    }
    return (EeLookup) {
        .listeners = ee_listener_value(events, event),
        .field = -1,
        .meta = ee_has_listeners(vm, events, meta_name),
    };
}

static void ee_store_event(MalObject *events, MalKey event, i32 field, MalValue listeners) {
    if (field >= 0) {
        mal_object_field_store_shaped(events, (u32) field, listeners);
    } else {
        mal_object_set(events, event, listeners);
    }
}

static inline __attribute__((always_inline)) void ee_clear_last_listener(
    MalVm *vm, MalValue receiver, MalObject *table, MalKey event, i32 slot, i32 count, bool keep) {
    if (keep) {
        if (slot >= 0) mal_vm_object_store_hit_primitive(vm, table, (u32) slot, MAL_VALUE_UNDEFINED);
        else mal_object_set(table, event, MAL_VALUE_UNDEFINED);
    } else if (count == 0) {
        ee_reset_events(vm, receiver);
    } else if (slot < 0 || !mal_object_try_delete_shaped_field(table, event, (u32) slot)) {
        mal_object_delete_own(table, event);
    }
}

static void ee_store_listener(MalVm *vm, MalValue receiver, MalObject *events,
                              MalKey event, i32 field, MalValue listeners, bool was_absent) {
    MalRootSpan root;
    mal_gc_root(&root, &listeners, 1);
    ee_store_event(events, event, field, listeners);
    if (was_absent) {
        ee_adjust_event_count(vm, receiver, 1);
    }
    mal_gc_unroot(&root);
}

static MalValue ee_new_once_wrapper(MalVm *vm, MalValue receiver, MalKey event, MalValue listener) {
    static MAL_ISOLATE_LOCAL struct {
        u64 heap_identity;
        MalShape *wrapper;
    } shapes;
    if (shapes.heap_identity != vm->heap.identity) {
        MalKey length = ee_hot_key(vm, MAL_HOT_KEY_LENGTH);
        MalKey name = mal_intrinsic_static_string_key(vm, (const byte *) "name");
        MalShape *metadata = mal_function_object_metadata_shape(&vm->heap, length, name, true);
        MalShape *constructor = mal_shape_add_property(metadata, ee_hot_key(vm, MAL_HOT_KEY_PROTOTYPE),
                                                      MAL_PROPERTY_ACCESSOR);
        shapes.wrapper = mal_shape_add_property(constructor,
            mal_key_from_value(ee_constructor_slot(vm, EE_CTOR_LISTENER_KEY)), EE_WEC);
        shapes.heap_identity = vm->heap.identity;
    }
    MalValue slots[EE_ONCE_SLOTS] = {receiver, event.value, listener};
    MalValue fields[] = {MAL_VALUE_EMPTY, listener};
    MalNativeFunctionObject *wrapper = mal_native_function_object_new_shaped(
        &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_value_to_string(ee_constructor_slot(vm, EE_CTOR_ONCE_NAME)), 0, ee_once_wrapper,
        slots, countof(slots), shapes.wrapper, fields);
    mal_native_function_object_set_constructor(wrapper);
    mal_native_function_object_set_handles_new_target_prototype(wrapper);
    return mal_value_from_native_function_object(wrapper);
}

static inline __attribute__((always_inline)) bool ee_change_singleton(
    MalVm *vm, MalValue receiver, MalValue type, MalValue listener, bool add, bool once);

static void ee_check_listener_limit(MalVm *vm, MalValue receiver, MalValue type, MalValue listeners) {
    MalValue roots[] = {MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalTextBuffer message = {.heap = &vm->heap};
    if (!mal_vm_get_static(vm, receiver, (const byte *) "_maxListeners", &roots[0])) goto done;
    if (mal_value_is_undefined(roots[0])) roots[0] = mal_ops_number_value(ee_default_max_listeners);
    else if (!mal_vm_get_static(vm, receiver, (const byte *) "_maxListeners", &roots[0])) goto done;
    if (mal_vm_binary_op(vm, MAL_BIN_GT, roots[0], mal_value_from_i32(0)) != MAL_VALUE_TRUE) goto done;
    u32 count = mal_array_object_length(mal_value_to_array_object(listeners));
    if (mal_vm_binary_op(vm, MAL_BIN_GT, mal_ops_number_value(count), roots[0]) != MAL_VALUE_TRUE) goto done;
    MalKey warned = mal_intrinsic_static_string_key(vm, "warned");
    if (!mal_vm_get_property(vm, listeners, warned, &roots[1]) || mal_value_is_truthy(roots[1])
        || !mal_vm_set_property(vm, listeners, warned, MAL_VALUE_TRUE, listeners)) goto done;

    mal_text_buffer_append_ascii(&message, "Possible EventEmitter memory leak detected. ");
    mal_text_buffer_append_string(&message, mal_ops_to_string(&vm->heap, mal_ops_number_value(count)));
    mal_text_buffer_push(&message, ' ');
    MalString *name;
    if (mal_value_is_symbol(type)) {
        roots[1] = mal_builtin_symbol_descriptive_string(vm, type);
        if (!mal_value_is_string(roots[1])) goto done;
        name = mal_value_to_string(roots[1]);
    } else if (!mal_vm_to_string(vm, type, &name)) goto done;
    mal_text_buffer_append_string(&message, name);
    mal_text_buffer_append_ascii(&message, " listeners added to ");
    MalValue inspect_args[] = {receiver, MAL_VALUE_UNDEFINED, mal_value_from_i32(-1)};
    roots[1] = mal_node_util_inspect(vm, MAL_VALUE_UNDEFINED, inspect_args, 3, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED);
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
    mal_text_buffer_append_string(&message, mal_value_to_string(roots[1]));
    mal_text_buffer_append_ascii(&message, ". MaxListeners is ");
    if (!mal_vm_to_string(vm, roots[0], &name)) goto done;
    mal_text_buffer_append_string(&message, name);
    mal_text_buffer_append_ascii(&message, ". Use emitter.setMaxListeners() to increase limit");
    if (message.status == MAL_TEXT_BUFFER_LENGTH_OVERFLOW) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Invalid string length");
        goto done;
    }
    MalString *text = mal_text_buffer_finish(&vm->heap, &message);
    if (text == nullptr) {
        mal_vm_throw_allocation_error(vm);
        goto done;
    }
    roots[1] = mal_value_from_string(text);
    roots[2] = mal_value_from_string(mal_intrinsic_ascii(vm, "MaxListenersExceededWarning"));
    roots[1] = mal_node_new_warning(vm, roots[1], roots[2]);
    if (!mal_value_is_object(roots[1])) goto done;
    MalObject *warning = mal_value_to_object(roots[1]);
    mal_intrinsic_define_data(vm, warning, "emitter", receiver, EE_WEC);
    mal_intrinsic_define_data(vm, warning, "type", type, EE_WEC);
    mal_intrinsic_define_data(vm, warning, "count", mal_ops_number_value(count), EE_WEC);
    MalValue process = vm->intrinsics[MAL_INTRINSIC_NODE_PROCESS_MODULE];
    if (mal_value_is_object(process)) {
        if (mal_vm_get_static(vm, process, (const byte *) "emitWarning", &roots[2]))
            mal_vm_call_value(vm, roots[2], process, &roots[1], 1);
    } else {
        mal_node_schedule_warning(vm, roots[1], false);
    }
done:
    mal_text_buffer_dispose(&message);
    mal_gc_unroot(&root);
}

static __attribute__((noinline)) MalValue ee_add_general(
    MalVm *vm, MalValue receiver, MalValue event_value, MalValue listener, bool prepend,
    bool once) {
    if (!mal_value_is_object(receiver)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                           "EventEmitter method called on incompatible receiver");
        return mal_value_new_undefined();
    }
    if (!mal_value_is_callable(listener)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                           "The listener argument must be a function");
        return mal_value_new_undefined();
    }
    MalKey event;
    if (!ee_event_key(vm, event_value, &event)) {
        return mal_value_new_undefined();
    }

    MalValue roots[] = {receiver, event.value, listener, mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalObject *events = ee_events(vm, roots[0], true);
    EeLookup found = ee_lookup(vm, events, event, MAL_HOT_KEY_NEW_LISTENER);
    if (found.meta) {
        MalValue meta_args[] = {ee_key_value(vm, event), roots[2]};
        MalRootSpan meta_root;
        mal_gc_root(&meta_root, meta_args, countof(meta_args));
        MalKey meta_event = ee_hot_key(vm, MAL_HOT_KEY_NEW_LISTENER);
        ee_emit_key(vm, roots[0], meta_event, meta_event.value, meta_args, 2);
        mal_gc_unroot(&meta_root);
        if (vm->completion.kind == MAL_COMPLETION_THROW) {
            mal_gc_unroot(&root);
            return mal_value_new_undefined();
        }
        // The meta event may replace the receiver's listener table.
        events = ee_events(vm, roots[0], true);
        found = ee_lookup(vm, events, event, MAL_HOT_KEY_NEW_LISTENER);
    }

    MalValue old = found.listeners;
    u32 old_length = ee_listener_length(old);
    bool absent = old_length == 0;
    if (once) {
        roots[3] = ee_new_once_wrapper(vm, roots[0], event, roots[2]);
    } else {
        roots[3] = roots[2];
    }
    if (absent) {
        MAL_PERF_COUNT(node_event_singleton_inserts);
        ee_store_listener(vm, roots[0], events, event, found.field, roots[3], true);
    } else {
        if (mal_value_is_callable(old)) {
            MAL_PERF_COUNT(node_event_listener_promotions);
        }
        roots[3] = ee_copy_listener_array(vm, old, -1, roots[3], prepend);
        ee_store_listener(vm, roots[0], events, event, found.field, roots[3], false);
    }
    ee_notify_changed(vm, roots[0]);
    if (!absent) ee_check_listener_limit(vm, receiver, event_value, roots[3]);
    mal_gc_unroot(&root);
    return receiver;
}

static inline __attribute__((always_inline)) MalValue ee_add(
    MalVm *vm, MalValue receiver, MalValue type, MalValue listener, bool prepend, bool once) {
    if (ee_change_singleton(vm, receiver, type, listener, true, once)) return receiver;
    return ee_add_general(vm, receiver, type, listener, prepend, once);
}

static bool ee_remove_one(
    MalVm *vm, MalValue receiver, MalKey event, MalValue listener, bool emit_meta) {
    MalObject *events = ee_events(vm, receiver, false);
    if (events == nullptr) {
        return false;
    }
    EeLookup lookup = ee_lookup(vm, events, event, MAL_HOT_KEY_REMOVE_LISTENER);
    MalValue old = lookup.listeners;
    u32 old_length = ee_listener_length(old);
    if (old_length == 0) {
        return false;
    }
    i32 found = -1;
    MalValue original = mal_value_new_undefined();
    for (i32 i = (i32) old_length - 1; i >= 0; i--) {
        MalValue raw = ee_listener_at(old, (u32) i);
        MalValue candidate = ee_original_listener(raw);
        if (mal_ops_same_value(raw, listener) || mal_ops_same_value(candidate, listener)) {
            found = i;
            original = candidate;
            break;
        }
    }
    if (found < 0) {
        return false;
    }

    MalValue roots[] = {old, original, event.value, mal_value_from_object(events)};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (old_length == 1) {
        i32 count = ee_adjust_event_count(vm, receiver, -1);
        ee_clear_last_listener(vm, receiver, events, event, lookup.field, count, ee_table_keeps_keys(vm, receiver, events));
    } else if (old_length == 2) {
        MalValue remaining = ee_listener_at(old, found == 0 ? 1u : 0u);
        MAL_PERF_COUNT(node_event_listener_demotions);
        ee_store_listener(vm, receiver, events, event, lookup.field, remaining, false);
    } else {
        MalValue next =
            ee_copy_listener_array(vm, old, found, mal_value_new_empty(), false);
        ee_store_listener(vm, receiver, events, event, lookup.field, next, false);
    }
    // Before the meta event: a `removeListener` handler must observe the state
    // the removal already produced, including any host registration it drives.
    ee_notify_changed(vm, receiver);

    // Node checks the table it removed from, after the removal, which only changed
    // the meta entry when removing a removeListener listener.
    bool meta = event.kind == MAL_KEY_STRING
            && mal_string_equals(mal_value_to_string(event.value),
                                 mal_intrinsic_hot_ascii(vm, MAL_HOT_KEY_REMOVE_LISTENER))
        ? ee_has_listeners(vm, events, MAL_HOT_KEY_REMOVE_LISTENER)
        : lookup.meta;
    if (emit_meta && meta) {
        MalValue meta_args[] = {ee_key_value(vm, event), roots[1]};
        MalRootSpan meta_root;
        mal_gc_root(&meta_root, meta_args, countof(meta_args));
        MalKey meta_event = ee_hot_key(vm, MAL_HOT_KEY_REMOVE_LISTENER);
        ee_emit_key(vm, receiver, meta_event, meta_event.value, meta_args, 2);
        mal_gc_unroot(&meta_root);
    }
    mal_gc_unroot(&root);
    return true;
}

static MalValue ee_invoke_once_wrapper(MalVm *vm, const MalValue *args, i32 argc, MalValue callee) {
    MalNativeFunctionObject *function = mal_value_to_native_function_object(callee);
    MalValue saved_event = mal_native_function_object_get_slot(function, EE_ONCE_EVENT);
    if (mal_value_is_empty(saved_event)) {
        return mal_value_new_undefined();
    }
    mal_native_function_object_set_slot(function, EE_ONCE_EVENT, mal_value_new_empty());
    MalValue receiver = mal_native_function_object_get_slot(function, EE_ONCE_TARGET);
    MalValue listener = mal_native_function_object_get_slot(function, EE_ONCE_LISTENER);
    // A subclass follows its listeners by overriding removeListener, as Readable does.
    MalValue removal[] = {saved_event, callee, MAL_VALUE_UNDEFINED};
    MalRootSpan root;
    mal_gc_root(&root, removal, countof(removal));
    removal[0] = ee_key_value(vm, mal_key_from_value(saved_event));
    MalValue removed;
    if (mal_vm_get_property(vm, receiver, ee_hot_key(vm, MAL_HOT_KEY_REMOVE_LISTENER), &removal[2])
        && !mal_node_events_call_listener_method(vm, removal[2], receiver, removal, 2, &removed))
        mal_vm_call_value(vm, removal[2], receiver, removal, 2);
    mal_gc_unroot(&root);
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        return mal_value_new_undefined();
    }
    return mal_vm_call_cached_checked(vm, listener, receiver, args, argc).value;
}

static MalValue ee_once_wrapper(
    MalVm *vm, MalValue this_value, const MalValue *args, i32 argc, MalValue new_target,
    MalValue callee) {
    (void) this_value;
    if (mal_value_is_undefined(new_target)) return ee_invoke_once_wrapper(vm, args, argc, callee);

    MalObject *prototype;
    if (!mal_vm_get_prototype_from_constructor(vm, new_target, MAL_INTRINSIC_OBJECT_PROTOTYPE, &prototype)) {
        return MAL_VALUE_UNDEFINED;
    }
    MalValue instance = mal_value_from_object(mal_object_new(&vm->heap, prototype));
    MalRootSpan root;
    mal_gc_root(&root, &instance, 1);
    MalValue value = ee_invoke_once_wrapper(vm, args, argc, callee);
    mal_gc_unroot(&root);
    return mal_value_is_object(value) ? value : instance;
}

static void ee_init_capture(MalVm *vm, MalValue receiver, MalValue options) {
    MalValue value = mal_value_new_undefined();
    if (!mal_value_is_nil(options) &&
        !mal_vm_get_static(vm, options, (const byte *) "captureRejections", &value)) return;
    if (mal_value_is_truthy(value)) {
        if (!mal_vm_get_static(vm, options, (const byte *) "captureRejections", &value)) return;
        if (!mal_value_is_boolean(value)) {
            mal_node_throw_invalid_arg_type(vm, "options.captureRejections", "of type boolean", value);
            return;
        }
        if (!mal_vm_get_static(vm, options, (const byte *) "captureRejections", &value)) return;
        value = mal_value_new_boolean(mal_value_is_truthy(value));
    } else if (!mal_vm_get_property(vm, vm->intrinsics[MAL_INTRINSIC_NODE_EVENT_EMITTER_PROTOTYPE],
        ee_capture_key(vm), &value)) return;
    mal_vm_set_property(vm, receiver, ee_capture_key(vm), value, receiver);
}

void mal_node_events_init(MalVm *vm, MalValue receiver, MalValue options) {
    MalValue roots[] = {receiver, options, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalKey events = ee_hot_key(vm, MAL_HOT_KEY_EVENTS);
    if (!mal_vm_get_property(vm, receiver, events, &roots[2])) goto done;
    bool shaped = !mal_value_is_undefined(roots[2]);
    if (shaped) {
        if (!mal_vm_get_property(vm, receiver, events, &roots[2])) goto done;
        MalObject *prototype = mal_object_get_prototype(mal_value_to_object(receiver));
        if (prototype != nullptr) {
            if (!mal_vm_get_property(vm, mal_value_from_object(prototype), events, &roots[3])) goto done;
            shaped = roots[2] != roots[3];
        }
    }
    if (!shaped) {
        roots[2] = mal_value_from_object(ee_new_event_table(vm));
        if (!mal_vm_set_property(vm, receiver, events, roots[2], receiver)
            || !mal_vm_set_property(vm, receiver, ee_hot_key(vm, MAL_HOT_KEY_EVENTS_COUNT),
                mal_value_from_i32(0), receiver)) goto done;
    }
    if (!mal_vm_set_property(vm, receiver, ee_shape_mode_key(vm), mal_value_new_boolean(shaped), receiver)) goto done;
    mal_value_to_object(receiver)->node_event_fields = true;
    MalKey maximum = ee_name_key(vm, "_maxListeners");
    if (!mal_vm_get_property(vm, receiver, maximum, &roots[3])) goto done;
    if (!mal_value_is_truthy(roots[3]) &&
        !mal_vm_set_property(vm, receiver, maximum, MAL_VALUE_UNDEFINED, receiver)) goto done;
    ee_init_capture(vm, receiver, options);
done:
    mal_gc_unroot(&root);
}

static MalValue ee_constructor(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target,
    MalValue callee) {
    MalValue options = argc > 0 ? args[0] : mal_value_new_undefined();
    if (mal_value_is_undefined(new_target)) {
        MalObject *object;
        if (ee_require_receiver(vm, receiver, &object)) mal_node_events_init(vm, receiver, options);
        return mal_value_new_undefined();
    }
    (void) callee;
    MalObject *prototype;
    if (!mal_vm_get_prototype_from_constructor(vm, new_target, MAL_INTRINSIC_OBJECT_PROTOTYPE, &prototype)) {
        return MAL_VALUE_UNDEFINED;
    }
    MalValue result = mal_value_from_object(mal_object_new_reserved(&vm->heap, prototype, EE_RECEIVER_SLOTS));
    MalRootSpan root;
    mal_gc_root(&root, &result, 1);
    mal_node_events_init(vm, result, options);
    mal_gc_unroot(&root);
    return result;
}

MalValue mal_node_events_on(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target,
    MalValue callee) {
    (void) new_target;
    (void) callee;
    return ee_add(vm, receiver, argc > 0 ? args[0] : mal_value_new_undefined(),
                  argc > 1 ? args[1] : mal_value_new_undefined(), false, false);
}

static MalValue ee_prepend_listener(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target,
    MalValue callee) {
    (void) new_target;
    (void) callee;
    return ee_add(vm, receiver, argc > 0 ? args[0] : mal_value_new_undefined(),
                  argc > 1 ? args[1] : mal_value_new_undefined(), true, false);
}

static MalValue ee_once(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target,
    MalValue callee) {
    (void) new_target;
    (void) callee;
    return ee_add(vm, receiver, argc > 0 ? args[0] : mal_value_new_undefined(),
                  argc > 1 ? args[1] : mal_value_new_undefined(), false, true);
}

static MalValue ee_prepend_once_listener(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target,
    MalValue callee) {
    (void) new_target;
    (void) callee;
    return ee_add(vm, receiver, argc > 0 ? args[0] : mal_value_new_undefined(),
                  argc > 1 ? args[1] : mal_value_new_undefined(), true, true);
}

static __attribute__((noinline)) MalValue ee_emit_slow(
    MalVm *vm, MalValue receiver, MalObject *events, MalValue type, const MalValue *args, i32 argc) {
    if (events == nullptr) {
        // Coercion can add a listener to a stream's still-deferred table.
        events = mal_value_is_object(type) && mal_value_is_object(receiver)
            ? ee_read_events(vm, mal_value_to_object(receiver)) : ee_events(vm, receiver, false);
        if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;
    }
    // Node looks up the coerced key on the table it read before coercion. Collection
    // stays suppressed until the lookup ends, even if coercion detaches the table.
    MalKey event;
    if (!ee_event_key(vm, type, &event)) return MAL_VALUE_UNDEFINED;
    MalValue listeners = events == nullptr ? MAL_VALUE_UNDEFINED : ee_listener_value(events, event);
    mal_gc_native_rooted_begin(vm);
    bool emitted = ee_emit_listeners(vm, receiver, event, type, listeners, args, argc);
    mal_gc_native_rooted_end(vm);
    return mal_value_new_boolean(emitted);
}

static __attribute__((noinline)) MalValue ee_emit_known(
    MalVm *vm, MalValue receiver, MalValue type, MalValue listeners, const MalValue *args, i32 argc) {
    mal_gc_native_rooted_begin(vm);
    bool emitted = ee_emit_listeners(vm, receiver, mal_key_from_value(type), type, listeners, args, argc);
    mal_gc_native_rooted_end(vm);
    return mal_value_new_boolean(emitted);
}

static MalValue ee_emit(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target,
    MalValue callee) {
    (void) new_target;
    (void) callee;
    if (argc == 0) return ee_emit_slow(vm, receiver, nullptr, MAL_VALUE_UNDEFINED, nullptr, 0);
    MalValue type = args[0];
    MalObject *events = mal_value_is_object(receiver)
        ? ee_constructed_events(vm, mal_value_to_object(receiver)) : nullptr;
    // An identical shaped key is already a property name. Other keys may need coercion.
    if (events == nullptr || !mal_shape_slot_holds_data_key(mal_object_shape(events), 0, type)) {
        return ee_emit_slow(vm, receiver, events, type, args + 1, argc - 1);
    }
    MalValue listeners = mal_object_field_read(events, 0);
    if (!mal_value_is_function_object(listeners)) {
        return ee_emit_known(vm, receiver, type, listeners, args + 1, argc - 1);
    }
    // The call seam roots receiver and arguments. The listener can remove itself.
    MalRootSpan root;
    MalIsolateLocals *isolate = vm->isolate;
    root = (MalRootSpan) {.prev = isolate->root_span_head, .slots = &listeners, .count = 1};
    isolate->root_span_head = &root;
    mal_gc_native_rooted_begin(vm);
    ee_call_listener(vm, listeners, receiver, type, args + 1, argc - 1);
    mal_gc_native_rooted_end(vm);
    isolate->root_span_head = root.prev;
    return mal_value_new_boolean(true);
}

/*
 * Native code emits on every kind of emitter, so the VM's shared static site for
 * `emit` goes megamorphic and evicts other names. These sites serve only that
 * load. A set of receiver shapes holds two rows, because a pipe emits on its
 * source and its destination in turn and two shapes that share a one-row set
 * would evict each other on every chunk. They are ordinary inline caches, so a
 * replaced `emit` misses them like any other load.
 */
#define EE_EMIT_SETS 4
#define EE_EMIT_ROWS 2
#define EE_LISTENER_ROWS 32

enum { EE_LISTENER_ABSENT = -1 };

/*
 * Where event tables of one shape keep the listeners of one statically named event:
 * an inline property, or EE_LISTENER_ABSENT. A shape fixes its keys and a static
 * name never changes, so a row stays exact; only the overflow table, which belongs
 * to the object, is checked on each use.
 */
typedef struct EeListenerRow {
    const MalShape *shape;
    const char *name;
    i32 property;
} EeListenerRow;

typedef struct EeModeRow {
    const MalShape *shape;
    i32 slot;
} EeModeRow;

#define EE_MODE_ROWS 16

// A 'data' delivery reads both slots again after callbacks can replace the table or its listener.
typedef struct MalNodeDataSite {
    const MalShape *receiver_shape;
    const MalObject *prototype;
    const MalShape *events_shape;
    u64 epoch;
    u64 heap_epoch;
#if MAL_REALMS
    MalRealm *realm;
#endif
    u32 data_slot;
} MalNodeDataSite;

typedef struct EeEventField {
    const MalShape *receiver_shape;
    const MalShape *table_shape;
    MalValue key;
#if MAL_REALMS
    MalRealm *realm;
#endif
    i16 count_slot;
    i16 event_slot;
    i16 mode_slot;
} EeEventField;

#define EE_EVENT_FIELD_ROWS 32

// The VM owns these, since inline caches register with the prototypes they depend on.
struct MalNodeEmitLoads {
    MalInlineCache sites[EE_EMIT_SETS][EE_EMIT_ROWS];
    u8 refill[EE_EMIT_SETS];
    EeListenerRow listeners[EE_LISTENER_ROWS];
    EeModeRow modes[EE_MODE_ROWS];
    EeEventField fields[2][EE_EVENT_FIELD_ROWS];
    MalNodeDataSite flow_data;
};

static void ee_emit_loads_free(MalVm *vm) {
    struct MalNodeEmitLoads *loads = vm->node_emit_loads;
    if (loads == nullptr) return;
    for (u32 set = 0; set < EE_EMIT_SETS; set++) {
        for (u32 row = 0; row < EE_EMIT_ROWS; row++) {
            mal_object_unregister_prototype_cache(&loads->sites[set][row]);
        }
    }
    free(loads);
    vm->node_emit_loads = nullptr;
}

static __attribute__((noinline)) struct MalNodeEmitLoads *ee_emit_loads_create(MalVm *vm) {
    struct MalNodeEmitLoads *loads = calloc(1, sizeof(*loads));
    if (loads == nullptr || !mal_vm_register_runtime_cleanup(vm, ee_emit_loads_free)) {
        free(loads);
        return nullptr;
    }
    vm->node_emit_loads = loads;
    return loads;
}

// A row describes only data fields. Their values, both shapes, and object-specific
// write restrictions are live on each mutation. A table with a meta-event takes
// the ordinary path, since its listener can replace the table or change the count.
static __attribute__((noinline)) MalObject *ee_fill_event_field(
    MalVm *vm, EeEventField *row, MalObject *object, MalValue type) {
    bool symbol = mal_value_is_symbol(type);
    if (!symbol && !(mal_value_is_string(type) && mal_value_to_string(type)->property_atom
        && mal_value_to_string(type)->array_index_impossible)) return nullptr;
    MalObject *table = ee_constructed_events(vm, object);
    if (table == nullptr || table->header.type != MAL_HEAP_OBJECT) return nullptr;
    const MalShape *shape = mal_object_shape(table);
    MalKey key = {.kind = symbol ? MAL_KEY_SYMBOL : MAL_KEY_STRING, .value = type};
    i32 event = mal_shape_find(shape, key, MAL_SHAPE_FIND_GET_OWN);
    if ((event >= 0 && (shape->props[event].key != type || shape->props[event].attrs != EE_WEC))
        || (event < 0 && symbol)
        || mal_shape_find(shape, ee_hot_key(vm, MAL_HOT_KEY_NEW_LISTENER), MAL_SHAPE_FIND_GET_OWN) >= 0
        || mal_shape_find(shape, ee_hot_key(vm, MAL_HOT_KEY_REMOVE_LISTENER), MAL_SHAPE_FIND_GET_OWN) >= 0) return nullptr;
    i32 count = ee_constructed_count_field(vm, object);
    i32 mode = mal_shape_find(mal_object_shape(object), ee_shape_mode_key(vm), MAL_SHAPE_FIND_GET_OWN);
    *row = (EeEventField) {.receiver_shape = mal_object_shape(object), .table_shape = shape, .key = type,
#if MAL_REALMS
        .realm = vm->current_realm,
#endif
        .event_slot = event < 0 ? -1 : (i16) shape->props[event].slot, .count_slot = (i16) count,
        .mode_slot = mode < 0 || (mal_object_shape(object)->props[mode].attrs & MAL_PROPERTY_ACCESSOR)
            ? -1 : (i16) mal_object_shape(object)->props[mode].slot};
    return table;
}

static inline EeEventField *ee_event_field_row(
    struct MalNodeEmitLoads *loads, const MalObject *object, MalValue type, bool add) {
    u32 hash = (u32) ((uptr) mal_object_shape(object) >> 4) ^ (u32) type;
    return &loads->fields[add][(hash * 2654435761u) >> 27];
}

static inline MalObject *ee_event_field_table(
    MalVm *vm, const EeEventField *row, const MalObject *object, MalValue type, const MalValue *fields) {
    (void) vm;
    if (row->receiver_shape != mal_object_shape(object) || row->key != type
#if MAL_REALMS
        || row->realm != vm->current_realm
#endif
    ) return nullptr;
    MalValue table = fields[0];
    return mal_value_is_heap_type(table, MAL_HEAP_OBJECT) && mal_object_shape(mal_value_to_object(table)) == row->table_shape
        ? mal_value_to_object(table) : nullptr;
}

static inline __attribute__((always_inline)) bool ee_change_singleton(
    MalVm *vm, MalValue receiver, MalValue type, MalValue listener, bool add, bool once) {
    if (!mal_value_is_heap_type(receiver, MAL_HEAP_OBJECT) || !mal_value_is_callable(listener)) return false;
    MalObject *object = mal_value_to_object(receiver);
    if (object->is_prototype || object->watched_method_proto || object->primordial_locked) return false;
    struct MalNodeEmitLoads *loads = vm->node_emit_loads;
    if (loads == nullptr && (loads = ee_emit_loads_create(vm)) == nullptr) return false;
    EeEventField *row = ee_event_field_row(loads, object, type, add);
    MalValue *fields = mal_object_fields_nonempty(object);
    MalObject *table = ee_event_field_table(vm, row, object, type, fields);
    if (table == nullptr && (table = ee_fill_event_field(vm, row, object, type)) == nullptr) return false;
    if (object == table || table->is_prototype || table->watched_method_proto || table->primordial_locked
        || mal_object_has_public_overflow(table)) return false;
    i32 slot = row->event_slot;
    if (slot < 0) {
        if (!add || !table->extensible) return false;
        MalObject *proto = mal_object_prototype(table);
        if (proto != nullptr
            && mal_value_from_object(proto) != vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]) return false;
    } else if (mal_object_field_load_shaped(table, (u32) slot) != (add ? MAL_VALUE_UNDEFINED : listener)) return false;
    i32 count_slot = row->count_slot;
    if (count_slot < 0 && !add) return false;
    MalValue before = count_slot < 0 ? mal_value_from_i32(0) : fields[count_slot];
    if (!mal_value_is_int32(before)) return false;
    i32 count = (i32) (add ? (u32) mal_value_to_i32(before) + 1 : (u32) mal_value_to_i32(before) - 1);
    MalKey event = {.kind = mal_value_is_symbol(type) ? MAL_KEY_SYMBOL : MAL_KEY_STRING, .value = type};
    if (add) {
        MAL_PERF_COUNT(node_event_singleton_inserts);
        if (once) listener = ee_new_once_wrapper(vm, receiver, event, listener);
        if (slot >= 0) {
            mal_vm_object_store_hit(vm, table, (u32) slot, listener);
        } else {
            MalRootSpan root;
            mal_gc_root(&root, &listener, 1);
            mal_object_set(table, event, listener);
            mal_gc_unroot(&root);
        }
    }
    // A cached own count holds an immediate integer. A stream can still inherit
    // its count when the first registration adds the receiver's own field.
    if (count_slot >= 0) fields[count_slot] = mal_value_from_i32(count);
    else ee_adjust_event_count(vm, receiver, 1);
    if (!add) {
        bool keep;
        if (row->mode_slot >= 0 && object->node_event_fields) {
            MalValue mode = fields[row->mode_slot];
            keep = mal_value_is_boolean(mode) ? mode == MAL_VALUE_TRUE : mal_value_is_truthy(mode);
        } else {
            keep = ee_table_keeps_keys(vm, receiver, table);
        }
        ee_clear_last_listener(vm, receiver, table, event, slot, count, keep);
    }
    ee_notify_changed(vm, receiver);
    return true;
}

static __attribute__((noinline)) i32 ee_mode_slot(MalVm *vm, const MalShape *shape) {
    i32 index = mal_shape_find(shape, ee_shape_mode_key(vm), MAL_SHAPE_FIND_GET_OWN);
    if (index < 0 || (shape->props[index].attrs & MAL_PROPERTY_ACCESSOR)) return -1;
    return (i32) shape->props[index].slot;
}

static __attribute__((noinline)) bool ee_table_keeps_keys_resolved(
    MalVm *vm, const MalObject *object, const MalObject *events) {
    const MalShape *shape = mal_object_shape(object);
    struct MalNodeEmitLoads *loads = vm->node_emit_loads;
    if (loads == nullptr) loads = ee_emit_loads_create(vm);
    i32 slot;
    if (loads != nullptr) {
        u32 index = (u32) ((((uptr) shape >> 4) * 0x9E3779B97F4A7C15ull) >> 60);
        EeModeRow *row = &loads->modes[index];
        if (row->shape != shape) *row = (EeModeRow) {.shape = shape, .slot = ee_mode_slot(vm, shape)};
        slot = row->slot;
    } else {
        slot = ee_mode_slot(vm, shape);
    }
    if (slot >= 0) return mal_value_is_truthy(mal_object_field_load_shaped(object, (u32) slot));
    if (mal_object_has_public_overflow(object)) {
        MalPropertyLookup mode = mal_object_get_own(object, ee_shape_mode_key(vm));
        if (mode.present && !(mode.desc.flags & MAL_PROPERTY_ACCESSOR)) return mal_value_is_truthy(mode.desc.value);
    }
    return mal_object_prototype(events) != nullptr;
}

static __attribute__((noinline)) MalValue ee_listener_row_fill(
    MalVm *vm, EeListenerRow *row, MalObject *events, const char *name) {
    MalKey event = mal_intrinsic_static_string_key(vm, (const byte *) name);
    const MalShape *shape = mal_object_shape(events);
    i32 index = mal_shape_find(shape, event, MAL_SHAPE_FIND_GET_OWN);
    if (index < 0) {
        *row = (EeListenerRow) {.shape = shape, .name = name, .property = EE_LISTENER_ABSENT};
    } else if (mal_shape_slot_holds_data_key(shape, (u32) index, shape->props[index].key)) {
        *row = (EeListenerRow) {.shape = shape, .name = name, .property = index};
    }
    return ee_listener_value(events, event);
}

/*
 * Native code emits statically named events on every chunk a stream moves, often
 * with nobody listening, such as 'data' on a piped stream. The rows answer a
 * repeated table shape and name without scanning the table's keys.
 */
static MalValue ee_listener_value_named(MalVm *vm, struct MalNodeEmitLoads *loads, MalObject *events, const char *name) {
    const MalShape *shape = mal_object_shape(events);
    usize index = (usize) (((((uptr) shape >> 4) ^ (uptr) name) * 0x9E3779B97F4A7C15ull) >> 59);
    EeListenerRow *row = &loads->listeners[index];
    if (row->shape == shape && row->name == name) {
        if (row->property >= 0) return mal_object_field_read(events, shape->props[row->property].slot);
        if (mal_object_overflow(events) == nullptr) return MAL_VALUE_UNDEFINED;
    }
    return ee_listener_row_fill(vm, row, events, name);
}

static usize ee_emit_set(const MalShape *shape) {
    return shape == nullptr ? 0 : (usize) (((uptr) shape >> 4) * 0x9E3779B97F4A7C15ull >> 62);
}

static MalInlineCache *ee_emit_row(MalInlineCache *rows, const MalShape *shape) {
    return rows[0].shape == shape ? &rows[0] : rows[1].shape == shape ? &rows[1] : nullptr;
}

static bool ee_load_emit(MalVm *vm, MalValue receiver, MalValue *out) {
    struct MalNodeEmitLoads *loads = vm->node_emit_loads;
    if (__builtin_expect(loads == nullptr, 0) && (loads = ee_emit_loads_create(vm)) == nullptr) {
        return mal_vm_get_static(vm, receiver, (const byte *) "emit", out);
    }
    const MalShape *shape = mal_value_is_object(receiver) ? mal_object_shape(mal_value_to_object(receiver)) : nullptr;
    usize set = ee_emit_set(shape);
    MalInlineCache *rows = loads->sites[set];
    MalInlineCache *site = ee_emit_row(rows, shape);
    if (site != nullptr && mal_vm_property_try_load_static_method(vm, receiver, site, out)) return true;
    if (site == nullptr) {
        // A row the miss path cannot replace would keep its old shape and never match,
        // so the victim starts empty. Registered rows stay at their address until then.
        site = &rows[loads->refill[set]];
        loads->refill[set] ^= 1;
        mal_object_unregister_prototype_cache(site);
        *site = (MalInlineCache) {0};
    }
    *out = mal_vm_op_load_property_ic(
        vm, receiver, mal_intrinsic_static_string_key(vm, (const byte *) "emit").value, site);
    return vm->completion.kind != MAL_COMPLETION_THROW;
}

static bool ee_is_native_emit(MalVm *vm, MalValue emit) {
    (void) vm;
    return mal_value_is_native_function_object(emit)
        && mal_native_function_object_callback(mal_value_to_native_function_object(emit)) == ee_emit
#if MAL_REALMS
        && mal_vm_callee_realm(vm, emit) == vm->current_realm
#endif
        ;
}

// `emit` from a row of the emit sites, only when the row answers without running code.
static bool ee_emit_cached(MalVm *vm, struct MalNodeEmitLoads *loads, MalValue receiver, MalValue *out) {
    if (loads == nullptr || !mal_value_is_object(receiver)) return false;
    const MalShape *shape = mal_object_shape(mal_value_to_object(receiver));
    MalInlineCache *site = ee_emit_row(loads->sites[ee_emit_set(shape)], shape);
    return site != nullptr && mal_vm_property_try_load_static_method(vm, receiver, site, out);
}

// Calls the listeners an emit_named found, which need roots and may run JavaScript.
static __attribute__((noinline)) MalCompletion ee_emit_named_listeners(
    MalVm *vm, MalValue receiver, const char *name, const MalValue *argument, MalValue listeners) {
    MalKey event = mal_intrinsic_static_string_key(vm, (const byte *) name);
    MalValue roots[] = {receiver, argument == nullptr ? MAL_VALUE_UNDEFINED : *argument, event.value, listeners};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    i32 argc = argument == nullptr ? 0 : 1;
    bool emitted = true;
    if (mal_value_is_callable(listeners)) {
        ee_call_listener(vm, listeners, roots[0], roots[2], roots + 1, argc);
    } else {
        emitted = ee_emit_listener_array(vm, roots[0], event, roots[2], listeners, roots + 1, argc);
    }
    mal_gc_unroot(&root);
    return vm->completion.kind == MAL_COMPLETION_THROW
        ? vm->completion
        : (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_boolean(emitted)};
}

// An emit whose `emit` the cached rows could not prove native: load it and call it.
static __attribute__((noinline)) MalCompletion ee_emit_named_loaded(
    MalVm *vm, MalValue receiver, const char *name, const MalValue *argument) {
    MalKey event = mal_intrinsic_static_string_key(vm, (const byte *) name);
    MalValue roots[] = {
        receiver,
        argument == nullptr ? mal_value_new_undefined() : *argument,
        event.value,
        mal_value_new_undefined(),
    };
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (!ee_load_emit(vm, roots[0], &roots[3]) || vm->completion.kind == MAL_COMPLETION_THROW) {
        mal_gc_unroot(&root);
        return vm->completion;
    }
    MalCompletion completion;
    if (ee_is_native_emit(vm, roots[3])) {
        bool emitted = ee_emit_key(vm, roots[0], event, roots[2], roots + 1, argument == nullptr ? 0 : 1);
        completion = vm->completion.kind == MAL_COMPLETION_THROW
            ? vm->completion
            : (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_boolean(emitted)};
    } else {
        MalValue args[] = {roots[2], roots[1]};
        completion = mal_vm_call_value(vm, roots[3], roots[0], args, argument == nullptr ? 1 : 2);
    }
    mal_gc_unroot(&root);
    return completion;
}

/*
 * With EventEmitter's own `emit`, the emit runs in place. Streams emit 'data' on every
 * chunk a native pipe or iterator consumes, usually with nobody listening, and that
 * answer needs no roots: the cached load and the table lookup run no code. Everything
 * else lives in the helpers above, so this check keeps a small frame.
 */
MalCompletion mal_node_events_emit_named(
    MalVm *vm, MalValue receiver, const char *name, const MalValue *argument
) {
    struct MalNodeEmitLoads *loads = vm->node_emit_loads;
    MalValue emit;
    if (!ee_emit_cached(vm, loads, receiver, &emit) || !ee_is_native_emit(vm, emit)) {
        return ee_emit_named_loaded(vm, receiver, name, argument);
    }
    MalObject *events = ee_constructed_events(vm, mal_value_to_object(receiver));
    if (events == nullptr) events = ee_events(vm, receiver, false);
    MalValue listeners = events == nullptr ? MAL_VALUE_UNDEFINED : ee_listener_value_named(vm, loads, events, name);
    // An unheard 'error' still throws.
    if (mal_value_is_undefined(listeners) && (name[0] != 'e' || strcmp(name, "error") != 0)) {
        return (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_boolean(false)};
    }
    return ee_emit_named_listeners(vm, receiver, name, argument, listeners);
}

static __attribute__((noinline)) MalValue ee_flow_listener_fill(MalVm *vm, MalValue receiver, MalNodeDataSite *site, bool *ordinary_emit) {
    MalObject *source = mal_value_to_object(receiver);
    if (source->storage_kind != MAL_OBJECT_COMPACT) return MAL_VALUE_EMPTY;
    MalObject *events = ee_constructed_events(vm, source);
    if (events == nullptr || events->header.type != MAL_HEAP_OBJECT) return MAL_VALUE_EMPTY;
    MalKey key = ee_hot_key(vm, MAL_HOT_KEY_DATA);
    i32 index = mal_shape_find(mal_object_shape(events), key, MAL_SHAPE_FIND_GET_OWN);
    if (index < 0 || !mal_shape_slot_holds_data_key(mal_object_shape(events), (u32) index, key.value)) return MAL_VALUE_EMPTY;
    MalInlineCache *emit = ee_emit_row(vm->node_emit_loads->sites[ee_emit_set(mal_object_shape(source))], mal_object_shape(source));
    if (emit == nullptr || emit->mode != MAL_IC_MODE_INHERITED_VALUE || emit->poly_count == 0
        || emit->receiver_type != MAL_HEAP_OBJECT || emit->proto_object[0] != mal_object_prototype(source)
        || !ee_is_native_emit(vm, emit->value)) {
        return mal_object_field_load_shaped(events, mal_object_shape(events)->props[index].slot);
    }
    *ordinary_emit = true;
    *site = (MalNodeDataSite) {
        .receiver_shape = mal_object_shape(source), .prototype = mal_object_prototype(source),
#if MAL_REALMS
        .realm = vm->current_realm,
#endif
        .events_shape = mal_object_shape(events), .epoch = vm->isolate->prototype_chain_epoch,
        .heap_epoch = vm->heap.epoch, .data_slot = mal_object_shape(events)->props[index].slot,
    };
    return mal_object_field_load_shaped(events, site->data_slot);
}

MalValue mal_node_events_flow_listener(MalVm *vm, MalValue receiver, bool *ordinary_emit) {
    *ordinary_emit = false;
    if (vm->node_emit_loads == nullptr || !mal_value_is_heap_type(receiver, MAL_HEAP_OBJECT)) return MAL_VALUE_EMPTY;
    MalNodeDataSite *site = &vm->node_emit_loads->flow_data;
    MalObject *source = mal_value_to_object(receiver);
    if (mal_object_has_plain_shape(source, site->receiver_shape)
        && site->epoch == vm->isolate->prototype_chain_epoch && site->epoch != 0
#if MAL_REALMS
        && site->realm == vm->current_realm
#endif
        && site->heap_epoch == vm->heap.epoch && site->prototype == mal_object_prototype(source)) {
        MalValue events = mal_object_field_load_shaped(source, 0);
        if (mal_value_is_heap_type(events, MAL_HEAP_OBJECT) && mal_object_shape(mal_value_to_object(events)) == site->events_shape) {
            *ordinary_emit = true;
            return mal_object_field_load_shaped(mal_value_to_object(events), site->data_slot);
        }
    }
    return ee_flow_listener_fill(vm, receiver, site, ordinary_emit);
}

void mal_node_events_flow_listener_result(MalVm *vm, MalValue receiver, const MalValue *chunk, MalValue result) {
    ee_listener_returned(vm, result, receiver, ee_hot_key(vm, MAL_HOT_KEY_DATA).value, chunk, 1);
}

bool mal_node_events_call_flow_listener(MalVm *vm, MalValue receiver, const MalValue *chunk, MalValue listener, MalCompiledFunction *leaf) {
    *leaf = nullptr;
    MalHostCallback scope = {0};
    MalCompletion value = mal_vm_call_host_callback(vm, listener, receiver, chunk, 1, &scope);
    if (value.kind == MAL_COMPLETION_THROW) return false;
    if (mal_value_is_nil(value.value)) {
        if (scope.numeric_leaf) *leaf = vm->call_entries[mal_vm_compiled_call_index(vm, listener)];
        return scope.handled;
    }
    ee_listener_returned(vm, value.value, receiver, ee_hot_key(vm, MAL_HOT_KEY_DATA).value, chunk, 1);
    return false;
}

bool mal_node_events_emit_data(
    MalVm *vm, MalValue receiver, MalValue chunk, MalValue direct) {
    struct MalNodeEmitLoads *loads = vm->node_emit_loads;
    MalValue emit;
    if (!ee_emit_cached(vm, loads, receiver, &emit) || !ee_is_native_emit(vm, emit)) {
        ee_emit_named_loaded(vm, receiver, "data", &chunk);
        return false;
    }
    MalObject *events = ee_constructed_events(vm, mal_value_to_object(receiver));
    if (events == nullptr) events = ee_events(vm, receiver, false);
    if (events == nullptr) return false;
    MalValue listeners = ee_listener_value_named(vm, loads, events, "data");
    if (listeners == direct
#if MAL_REALMS
        && mal_vm_callee_realm(vm, listeners) == vm->current_realm
#endif
    ) {
        return true;
    }
    if (!mal_value_is_undefined(listeners)) ee_emit_named_listeners(vm, receiver, "data", &chunk, listeners);
    return false;
}

static __attribute__((noinline)) MalValue ee_remove_general(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc) {
    if (!mal_value_is_object(receiver)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                           "EventEmitter method called on incompatible receiver");
        return mal_value_new_undefined();
    }
    MalValue listener = argc > 1 ? args[1] : mal_value_new_undefined();
    if (!mal_value_is_callable(listener)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                           "The listener argument must be a function");
        return mal_value_new_undefined();
    }
    MalKey event;
    if (!ee_event_key(vm, argc > 0 ? args[0] : mal_value_new_undefined(), &event)) {
        return mal_value_new_undefined();
    }
    MalValue event_root = event.value;
    MalRootSpan root;
    mal_gc_root(&root, &event_root, 1);
    ee_remove_one(vm, receiver, event, listener, true);
    mal_gc_unroot(&root);
    return receiver;
}

MalValue mal_node_events_remove_listener(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    if (argc >= 2 && ee_change_singleton(vm, receiver, args[0], args[1], false, false)) return receiver;
    return ee_remove_general(vm, receiver, args, argc);
}

static MalValue ee_listener_count(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee);

bool mal_node_events_call_listener_method(
    MalVm *vm, MalValue method, MalValue receiver, const MalValue *args, i32 argc, MalValue *out) {
    if (!mal_value_is_native_function_object(method)) return false;
#if MAL_REALMS
    if (mal_vm_callee_realm(vm, method) != vm->current_realm) return false;
#endif
    MalNativeFunctionCallback callback =
        mal_native_function_object_callback(mal_value_to_native_function_object(method));
    if (callback != mal_node_events_on && callback != ee_once && callback != ee_prepend_listener
        && callback != ee_prepend_once_listener && callback != mal_node_events_remove_listener) {
        if (callback != ee_listener_count) return false;
        struct MalNodeEmitLoads *loads = vm->node_emit_loads;
        // A guarded removal already located this field. Count its live value after hooks run.
        if (loads != nullptr && argc == 1 && mal_value_is_heap_type(receiver, MAL_HEAP_OBJECT)) {
            const MalObject *object = mal_value_to_object(receiver);
            const EeEventField *row = ee_event_field_row(loads, object, args[0], false);
            MalObject *table = ee_event_field_table(vm, row, object, args[0], mal_object_fields_nonempty(object));
            if (table != nullptr && !mal_object_has_public_overflow(table)) {
                u32 count = row->event_slot < 0 ? 0 : ee_listener_length(mal_object_field_read(table, (u32) row->event_slot));
                *out = mal_value_from_i32((i32) count);
                return true;
            }
        }
    }
    *out = callback(vm, receiver, args, argc, mal_value_new_undefined(), method);
    return true;
}

static void ee_remove_all_key(MalVm *vm, MalValue receiver, MalKey event) {
    MalObject *events = ee_events(vm, receiver, false);
    MalValue listeners = events == nullptr
        ? mal_value_new_undefined()
        : ee_listener_value(events, event);
    u32 length = ee_listener_length(listeners);
    if (length == 0) {
        return;
    }
    // Without removeListener listeners Node drops the key at once, in shape mode too.
    if (!ee_has_listeners(vm, events, MAL_HOT_KEY_REMOVE_LISTENER)) {
        i32 count = ee_adjust_event_count(vm, receiver, -1);
        if (count == 0) {
            ee_reset_events(vm, receiver);
        } else {
            mal_object_delete_own(events, event);
        }
        ee_notify_changed(vm, receiver);
        return;
    }
    MalValue snapshot = listeners;
    MalRootSpan root;
    mal_gc_root(&root, &snapshot, 1);
    for (i32 i = (i32) length - 1;
         i >= 0 && vm->completion.kind != MAL_COMPLETION_THROW; i--) {
        MalValue raw = ee_listener_at(snapshot, (u32) i);
        ee_remove_one(vm, receiver, event, raw, true);
    }
    mal_gc_unroot(&root);
}

static MalValue ee_event_names_value(MalVm *vm, MalValue receiver) {
    MalObject *events = ee_events(vm, receiver, false);
    if (events == nullptr) {
        return mal_value_from_array_object(mal_intrinsic_new_array(vm, 0));
    }
    i32 count = ee_event_count(vm, receiver);
    MalValue result = mal_value_from_array_object(
        mal_intrinsic_new_dense_array(vm, count > 0 ? (u32) count : 0));
    MalRootSpan root;
    mal_gc_root(&root, &result, 1);
    MalPropertyIter iter;
    mal_property_iter_init(&iter, events, MAL_PROPERTY_ITER_OWN_PROPERTY_ORDER);
    MalKey key;
    MalPropertyDesc desc;
    u32 index = 0;
    while (mal_property_iter_next(&iter, &key, &desc)) {
        if (ee_listener_length(desc.value) > 0) {
            mal_array_object_store(mal_value_to_array_object(result), mal_key_index(index++),
                                   ee_key_value(vm, key));
        }
    }
    mal_array_object_set_length(mal_value_to_array_object(result), index);
    mal_gc_unroot(&root);
    return result;
}

static MalValue ee_remove_all_listeners(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target,
    MalValue callee) {
    (void) new_target;
    (void) callee;
    if (ee_events(vm, receiver, false) == nullptr) {
        return vm->completion.kind == MAL_COMPLETION_THROW ? mal_value_new_undefined()
                                                           : receiver;
    }
    if (argc > 0) {
        MalKey event;
        if (!ee_event_key(vm, args[0], &event)) {
            return mal_value_new_undefined();
        }
        MalValue event_root = event.value;
        MalRootSpan root;
        mal_gc_root(&root, &event_root, 1);
        ee_remove_all_key(vm, receiver, event);
        mal_gc_unroot(&root);
        return receiver;
    }

    if (!ee_has_listeners(vm, ee_events(vm, receiver, false), MAL_HOT_KEY_REMOVE_LISTENER)) {
        MalValue fresh = mal_value_from_object(mal_object_new(&vm->heap, nullptr));
        MalRootSpan root;
        mal_gc_root(&root, &fresh, 1);
        mal_object_set(mal_value_to_object(receiver), ee_hot_key(vm, MAL_HOT_KEY_EVENTS), fresh);
        ee_set_event_count(vm, receiver, 0);
        ee_notify_changed(vm, receiver);
        mal_gc_unroot(&root);
        return receiver;
    }

    MalValue names = ee_event_names_value(vm, receiver);
    MalRootSpan root;
    mal_gc_root(&root, &names, 1);
    MalArrayObject *array = mal_value_to_array_object(names);
    u32 length = mal_array_object_length(array);
    for (u32 i = 0; i < length && vm->completion.kind != MAL_COMPLETION_THROW; i++) {
        MalValue name = ee_array_value(array, i);
        if (ee_string_is(name, "removeListener")) {
            continue;
        }
        MalKey event;
        if (ee_event_key(vm, name, &event)) {
            ee_remove_all_key(vm, receiver, event);
        }
    }
    if (vm->completion.kind != MAL_COMPLETION_THROW) {
        ee_remove_all_key(vm, receiver, ee_hot_key(vm, MAL_HOT_KEY_REMOVE_LISTENER));
    }
    mal_gc_unroot(&root);
    return receiver;
}

static MalValue ee_listeners_common(
    MalVm *vm, MalValue receiver, MalValue event_value, bool raw) {
    MalKey event;
    if (!ee_event_key(vm, event_value, &event)) {
        return mal_value_new_undefined();
    }
    MalObject *events = ee_events(vm, receiver, false);
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        return mal_value_new_undefined();
    }
    MalValue old = events == nullptr
        ? mal_value_new_undefined()
        : ee_listener_value(events, event);
    u32 length = ee_listener_length(old);
    MalValue result = mal_value_from_array_object(mal_intrinsic_new_dense_array(vm, length));
    MalRootSpan root;
    mal_gc_root(&root, &result, 1);
    for (u32 i = 0; i < length; i++) {
        MalValue listener = ee_listener_at(old, i);
        mal_array_object_store(mal_value_to_array_object(result), mal_key_index(i),
                               raw ? listener : ee_original_listener(listener));
    }
    mal_gc_unroot(&root);
    return result;
}

static MalValue ee_listeners(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target,
    MalValue callee) {
    (void) new_target;
    (void) callee;
    return ee_listeners_common(
        vm, receiver, argc > 0 ? args[0] : mal_value_new_undefined(), false);
}

static MalValue ee_raw_listeners(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target,
    MalValue callee) {
    (void) new_target;
    (void) callee;
    return ee_listeners_common(
        vm, receiver, argc > 0 ? args[0] : mal_value_new_undefined(), true);
}

static i32 ee_listener_count_value(
    MalVm *vm, MalValue receiver, MalValue event_value, MalValue listener) {
    MalKey event;
    if (!ee_event_key(vm, event_value, &event)) {
        return 0;
    }
    MalObject *events = ee_events(vm, receiver, false);
    if (events == nullptr) {
        return 0;
    }
    MalValue listeners = ee_listener_value(events, event);
    u32 length = ee_listener_length(listeners);
    if (mal_value_is_undefined(listener)) {
        return (i32) length;
    }
    i32 count = 0;
    for (u32 i = 0; i < length; i++) {
        MalValue raw = ee_listener_at(listeners, i);
        if (mal_ops_same_value(raw, listener)
            || mal_ops_same_value(ee_original_listener(raw), listener)) {
            count++;
        }
    }
    return count;
}

static MalValue ee_listener_count(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target,
    MalValue callee) {
    (void) new_target;
    (void) callee;
    return mal_value_from_i32(ee_listener_count_value(
        vm, receiver, argc > 0 ? args[0] : mal_value_new_undefined(),
        argc > 1 ? args[1] : mal_value_new_undefined()));
}

static MalValue ee_static_listener_count(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target,
    MalValue callee) {
    (void) receiver;
    (void) new_target;
    (void) callee;
    return mal_value_from_i32(ee_listener_count_value(
        vm, argc > 0 ? args[0] : mal_value_new_undefined(),
        argc > 1 ? args[1] : mal_value_new_undefined(), mal_value_new_undefined()));
}

static MalValue ee_event_names(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target,
    MalValue callee) {
    (void) args;
    (void) argc;
    (void) new_target;
    (void) callee;
    return ee_event_names_value(vm, receiver);
}

static MalValue ee_set_max_listeners(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target,
    MalValue callee) {
    (void) new_target;
    (void) callee;
    MalObject *object;
    if (!ee_require_receiver(vm, receiver, &object)) {
        return mal_value_new_undefined();
    }
    MalValue value = argc > 0 ? args[0] : mal_value_new_undefined();
    if (!mal_ops_is_number(value)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                           "The maxListeners argument must be a number");
        return mal_value_new_undefined();
    }
    f64 number = mal_ops_number_as_f64(value);
    if (isnan(number) || number < 0) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
                           "The maxListeners argument must be non-negative");
        return mal_value_new_undefined();
    }
    ee_events(vm, receiver, true);
    mal_object_set(object, ee_name_key(vm, "_maxListeners"), value);
    return receiver;
}

static MalValue ee_get_max_listeners(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target,
    MalValue callee) {
    (void) args;
    (void) argc;
    (void) new_target;
    (void) callee;
    MalObject *object;
    if (!ee_require_receiver(vm, receiver, &object)) {
        return mal_value_new_undefined();
    }
    MalPropertyLookup lookup =
        mal_object_get_own_static(vm, object, (const byte *) "_maxListeners");
    return lookup.present && mal_ops_is_number(lookup.desc.value)
        ? lookup.desc.value : mal_ops_number_value(ee_default_max_listeners);
}

u32 mal_node_events_listener_count(MalVm *vm, MalValue receiver, const char *event) {
    if (!mal_value_is_object(receiver)) {
        return 0;
    }
    MalPropertyLookup lookup = mal_object_get_own(
        mal_value_to_object(receiver), ee_hot_key(vm, MAL_HOT_KEY_EVENTS));
    if (!lookup.present || !mal_value_is_object(lookup.desc.value)) {
        return 0;
    }
    return ee_listener_length(ee_listener_value(
        mal_value_to_object(lookup.desc.value), ee_name_key(vm, event)));
}

typedef struct MalNodeEventsMethod {
    const char *name;
    i32 length;
    MalNativeFunctionCallback callback;
} MalNodeEventsMethod;

static MalValue ee_new_function(
    MalVm *vm, const char *name, i32 length, MalNativeFunctionCallback callback) {
    return mal_value_from_native_function_object(mal_native_function_object_new_arity(
        &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_ascii(vm, (const byte *) name), length, callback));
}

static MalValue ee_resource(MalVm *vm, MalValue receiver, MalValue callee) {
    if (mal_value_is_object(receiver)) {
        MalValue brand = mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0);
        MalPropertyLookup lookup = mal_object_get_own(mal_value_to_object(receiver), (MalKey){.kind = MAL_KEY_SYMBOL, .value = brand});
        if (lookup.present) return lookup.desc.value;
    }
    mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "EventEmitterAsyncResource method called on incompatible receiver");
    return mal_value_new_undefined();
}

static MalValue ee_resource_constructor(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    if (mal_value_is_undefined(new_target)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "EventEmitterAsyncResource requires new");
        return mal_value_new_undefined();
    }
    MalValue roots[] = {ee_constructor(vm, receiver, args, argc, new_target, callee),
        mal_value_new_undefined(), mal_value_new_undefined(), argc > 0 ? args[0] : mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
    roots[1] = mal_value_from_string(mal_intrinsic_static_ascii(vm, (const byte *) "EventEmitterAsyncResource"));
    if (mal_value_is_object(roots[3])) {
        MalValue name;
        if (!mal_vm_get_property(vm, roots[3], ee_name_key(vm, "name"), &name)) goto done;
        if (!mal_value_is_undefined(name)) roots[1] = name;
    }
    MalNativeFunctionObject *function = mal_value_to_native_function_object(callee);
    MalValue constructor = mal_node_async_resource_class(vm);
    MalValue resource_args[] = {roots[1], roots[3]};
    MalCompletion completion = mal_vm_construct_value(vm, constructor, resource_args, 2);
    if (completion.kind == MAL_COMPLETION_THROW) goto done;
    roots[2] = completion.value;
    MalValue brand = mal_native_function_object_get_slot(function, 0);
    MalPropertyDesc descriptor = mal_intrinsic_data_desc(roots[2], MAL_PROPERTY_NONE);
    mal_object_define_own(mal_value_to_object(roots[0]), (MalKey){.kind = MAL_KEY_SYMBOL, .value = brand}, &descriptor);
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[2]), (const byte *) "eventEmitter", roots[0], MAL_PROPERTY_NONE);
done:
    mal_gc_unroot(&root);
    return vm->completion.kind == MAL_COMPLETION_THROW ? mal_value_new_undefined() : roots[0];
}

static MalValue ee_resource_get(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) args; (void) argc; (void) new_target;
    return ee_resource(vm, receiver, callee);
}

static MalValue ee_resource_method(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) args; (void) argc; (void) new_target;
    MalValue resource = ee_resource(vm, receiver, callee);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return mal_value_new_undefined();
    MalNativeFunctionObject *function = mal_value_to_native_function_object(callee);
    MalValue method_name = mal_native_function_object_get_slot(function, 1);
    MalRootSpan root;
    mal_gc_root(&root, &resource, 1);
    MalValue method;
    MalKey method_key;
    if (!mal_vm_to_property_key(vm, method_name, &method_key) || !mal_vm_get_property(vm, resource, method_key, &method)) {
        mal_gc_unroot(&root);
        return mal_value_new_undefined();
    }
    MalCompletion completion = mal_vm_call_value(vm, method, resource, nullptr, 0);
    mal_gc_unroot(&root);
    return completion.value;
}

static MalValue ee_resource_emit(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) new_target;
    MalValue resource = ee_resource(vm, receiver, callee);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return mal_value_new_undefined();
    MalValue roots[] = {resource, mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (!mal_vm_get_property(vm, resource, ee_name_key(vm, "runInAsyncScope"), &roots[1])) goto done;
    roots[2] = ee_new_function(vm, "emit", 1, ee_emit);
    MalValue *call_args = malloc(((usize) argc + 2) * sizeof(MalValue));
    if (call_args == nullptr) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "Could not allocate event arguments");
        goto done;
    }
    call_args[0] = roots[2];
    call_args[1] = receiver;
    if (argc > 0) memcpy(call_args + 2, args, (usize) argc * sizeof(MalValue));
    MalCompletion completion = mal_vm_call_value(vm, roots[1], resource, call_args, argc + 2);
    free(call_args);
    roots[2] = completion.value;
done:
    mal_gc_unroot(&root);
    return vm->completion.kind == MAL_COMPLETION_THROW ? mal_value_new_undefined() : roots[2];
}

static MalValue ee_once_property(MalVm *vm, MalValue state, const char *key) {
    return mal_object_get_own(mal_value_to_object(state), ee_name_key(vm, key)).desc.value;
}

static void ee_once_remove(MalVm *vm, MalValue state, const char *event_key, const char *listener_key) {
    MalValue receiver = ee_once_property(vm, state, "emitter");
    MalValue method;
    if (!mal_vm_get_property(vm, receiver, ee_name_key(vm, "removeListener"), &method)) return;
    if (!mal_value_is_callable(method)) {
        if (!mal_vm_get_property(vm, receiver, ee_name_key(vm, "off"), &method)) return;
    }
    if (!mal_value_is_callable(method)) return;
    MalValue args[] = {ee_once_property(vm, state, event_key), ee_once_property(vm, state, listener_key)};
    if (!mal_value_is_undefined(args[1])) mal_vm_call_value(vm, method, receiver, args, 2);
}

static MalValue ee_once_settle(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) new_target;
    MalNativeFunctionObject *function = mal_value_to_native_function_object(callee);
    MalValue roots[] = {mal_native_function_object_get_slot(function, 0), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (mal_value_is_truthy(ee_once_property(vm, roots[0], "done"))) {
        mal_gc_unroot(&root);
        return mal_value_new_undefined();
    }
    mal_object_set(mal_value_to_object(roots[0]), ee_name_key(vm, "done"), mal_value_new_boolean(true));
    bool rejected = mal_value_to_boolean(mal_native_function_object_get_slot(function, 1));
    if (rejected) roots[1] = argc > 0 ? args[0] : mal_value_new_undefined();
    else {
        roots[1] = mal_value_from_array_object(mal_intrinsic_new_dense_array(vm, (u32) argc));
        for (i32 index = 0; index < argc; index++) mal_array_object_store(mal_value_to_array_object(roots[1]), mal_key_index((u32) index), args[index]);
    }
    ee_once_remove(vm, roots[0], "event", "listener");
    if (vm->completion.kind != MAL_COMPLETION_THROW) ee_once_remove(vm, roots[0], "error", "errorListener");
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        rejected = true;
        roots[1] = vm->completion.value;
        vm->completion = (MalCompletion){.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
    }
    mal_promise_settle_direct(vm, ee_once_property(vm, roots[0], "promise"), vm->intrinsics[MAL_INTRINSIC_PROMISE_CONSTRUCTOR], rejected, roots[1]);
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static MalValue ee_static_once(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) new_target; (void) callee;
    MalValue roots[] = {argc > 0 ? args[0] : mal_value_new_undefined(), argc > 1 ? args[1] : mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue resolve, reject;
    mal_promise_new_direct_capability(vm, &roots[2], &resolve, &reject);
    roots[3] = mal_value_from_object(mal_intrinsic_new_object(vm));
    const char *names[] = {"emitter", "event", "promise", "error", "errorListener", "listener", "done"};
    MalValue values[] = {roots[0], roots[1], roots[2], mal_value_from_string(mal_intrinsic_static_ascii(vm, (const byte *) "error")), mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_boolean(false)};
    for (usize index = 0; index < countof(names); index++) mal_object_set(mal_value_to_object(roots[3]), ee_name_key(vm, names[index]), values[index]);
    MalValue slots[] = {roots[3], mal_value_new_boolean(false)};
    roots[4] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots_arity(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]), mal_intrinsic_static_ascii(vm, (const byte *) "eventOnce"), 0, ee_once_settle, slots, 2));
    mal_object_set(mal_value_to_object(roots[3]), ee_name_key(vm, "listener"), roots[4]);
    if (!mal_vm_get_property(vm, roots[0], ee_name_key(vm, "once"), &roots[5])) goto failure;
    if (!mal_value_is_callable(roots[5])) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "once requires an EventEmitter");
        goto failure;
    }
    MalValue listener_args[] = {roots[1], roots[4]};
    mal_vm_call_value(vm, roots[5], roots[0], listener_args, 2);
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto failure;
    if (!ee_string_is(roots[1], "error")) {
        slots[1] = mal_value_new_boolean(true);
        roots[4] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots_arity(&vm->heap,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]), mal_intrinsic_static_ascii(vm, (const byte *) "eventOnceError"), 1, ee_once_settle, slots, 2));
        mal_object_set(mal_value_to_object(roots[3]), ee_name_key(vm, "errorListener"), roots[4]);
        MalValue error_args[] = {ee_once_property(vm, roots[3], "error"), roots[4]};
        mal_vm_call_value(vm, roots[5], roots[0], error_args, 2);
        if (vm->completion.kind == MAL_COMPLETION_THROW) goto failure;
    }
    mal_gc_unroot(&root);
    return roots[2];
failure:
    roots[4] = vm->completion.value;
    vm->completion = (MalCompletion){.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
    mal_promise_settle_direct(vm, roots[2], vm->intrinsics[MAL_INTRINSIC_PROMISE_CONSTRUCTOR], true, roots[4]);
    mal_gc_unroot(&root);
    return roots[2];
}

static bool ee_valid_max_listeners(MalVm *vm, MalValue value, f64 *out) {
    if (!mal_ops_is_number(value)) {
        mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "The \"n\" argument must be of type number", "ERR_INVALID_ARG_TYPE");
        return false;
    }
    f64 number = mal_ops_number_as_f64(value);
    if (isnan(number) || number < 0) {
        mal_node_throw_code(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
            "The value of \"n\" is out of range. It must be a non-negative number.",
            "ERR_OUT_OF_RANGE");
        return false;
    }
    *out = number;
    return true;
}

static MalValue ee_get_default_max_listeners(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target,
    MalValue callee) {
    (void) vm, (void) receiver, (void) args, (void) argc, (void) new_target, (void) callee;
    return mal_ops_number_value(ee_default_max_listeners);
}

static MalValue ee_set_default_max_listeners(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target,
    MalValue callee) {
    (void) receiver, (void) new_target, (void) callee;
    f64 number;
    if (ee_valid_max_listeners(vm, argc > 0 ? args[0] : mal_value_new_undefined(), &number))
        ee_default_max_listeners = number;
    return mal_value_new_undefined();
}

static bool ee_call_method(
    MalVm *vm, MalValue target, const char *name, const MalValue *args, i32 argc, MalValue *out) {
    MalValue method;
    if (!mal_vm_get_property(vm, target, ee_name_key(vm, name), &method)) return false;
    if (!mal_value_is_callable(method)) return false;
    MalRootSpan root;
    mal_gc_root(&root, &method, 1);
    MalCompletion completion = mal_vm_call_value(vm, method, target, args, argc);
    mal_gc_unroot(&root);
    if (completion.kind == MAL_COMPLETION_THROW) {
        vm->completion = completion;
        return false;
    }
    if (out != nullptr) *out = completion.value;
    return true;
}

// Event targets such as AbortSignal accept the limit without a per-target warning threshold.
static MalValue ee_static_set_max_listeners(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target,
    MalValue callee) {
    (void) receiver, (void) new_target, (void) callee;
    f64 number = ee_default_max_listeners;
    if (argc > 0 && !mal_value_is_undefined(args[0]) &&
        !ee_valid_max_listeners(vm, args[0], &number)) {
        return mal_value_new_undefined();
    }
    if (argc <= 1) {
        ee_default_max_listeners = number;
        return mal_value_new_undefined();
    }
    MalValue limit = mal_ops_number_value(number);
    for (i32 i = 1; i < argc; i++) {
        MalValue target = args[i];
        if (!mal_value_is_object(target)) {
            mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                "The \"eventTargets\" argument must be an instance of EventEmitter or EventTarget",
                "ERR_INVALID_ARG_TYPE");
            return mal_value_new_undefined();
        }
        MalValue method;
        if (!mal_vm_get_property(vm, target, ee_name_key(vm, "setMaxListeners"), &method))
            return mal_value_new_undefined();
        if (mal_value_is_callable(method)) {
            if (!ee_call_method(vm, target, "setMaxListeners", &limit, 1, nullptr))
                return mal_value_new_undefined();
        }
    }
    return mal_value_new_undefined();
}

static MalValue ee_static_get_max_listeners(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target,
    MalValue callee) {
    (void) receiver, (void) new_target, (void) callee;
    MalValue target = argc > 0 ? args[0] : mal_value_new_undefined();
    if (!mal_value_is_object(target)) {
        mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "The \"emitter\" argument must be an instance of EventEmitter or EventTarget",
            "ERR_INVALID_ARG_TYPE");
        return mal_value_new_undefined();
    }
    MalValue method;
    if (!mal_vm_get_property(vm, target, ee_name_key(vm, "getMaxListeners"), &method))
        return mal_value_new_undefined();
    MalValue result = mal_ops_number_value(ee_default_max_listeners);
    if (mal_value_is_callable(method)) ee_call_method(vm, target, "getMaxListeners", nullptr, 0, &result);
    return result;
}

static MalValue ee_static_get_event_listeners(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target,
    MalValue callee) {
    (void) receiver, (void) new_target, (void) callee;
    MalValue target = argc > 0 ? args[0] : mal_value_new_undefined();
    MalValue name = argc > 1 ? args[1] : mal_value_new_undefined();
    if (mal_value_is_event_target_object(target)) {
        MalEventTargetObject *events = mal_value_to_event_target_object(target);
        MalArrayObject *result = mal_intrinsic_new_dense_array(vm, 0);
        MalValue roots[] = {target, name, mal_value_from_array_object(result)};
        MalRootSpan root;
        mal_gc_root(&root, roots, countof(roots));
        u32 length = 0;
        for (i32 i = 0; i < events->count; i++) {
            MalEventListener *listener = &events->listeners[i];
            if (!mal_event_listener_active(listener) || !mal_value_is_string(roots[1])
                || !mal_string_equals(listener->type, mal_value_to_string(roots[1]))) {
                continue;
            }
            mal_array_object_store(result, mal_key_index(length++), listener->callback);
        }
        mal_gc_unroot(&root);
        return roots[2];
    }
    MalValue result = mal_value_new_undefined();
    if (mal_value_is_object(target)) {
        MalValue method;
        if (!mal_vm_get_property(vm, target, ee_name_key(vm, "listeners"), &method)) {
            return mal_value_new_undefined();
        }
        if (mal_value_is_callable(method)) {
            ee_call_method(vm, target, "listeners", &name, 1, &result);
            return result;
        }
    }
    mal_node_throw_invalid_arg_type(vm, "emitter", "an instance of EventEmitter or EventTarget", target);
    return mal_value_new_undefined();
}

/* EventEmitter.init(opts) is the constructor body, reused by pre-class subclasses. */
static MalValue ee_static_init(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target,
    MalValue callee) {
    (void) new_target, (void) callee;
    MalCompletion completion = mal_vm_call_value(
        vm, vm->intrinsics[MAL_INTRINSIC_NODE_EVENT_EMITTER_CONSTRUCTOR], receiver, args, argc);
    if (completion.kind == MAL_COMPLETION_THROW) vm->completion = completion;
    return mal_value_new_undefined();
}

static MalValue ee_abort_listener_dispose(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target,
    MalValue callee) {
    (void) receiver, (void) args, (void) argc, (void) new_target;
    MalNativeFunctionObject *self = mal_value_to_native_function_object(callee);
    MalValue signal = mal_native_function_object_get_slot(self, 0);
    if (mal_value_is_undefined(signal)) return mal_value_new_undefined();
    MalValue remove_args[] = {
        mal_value_from_string(mal_intrinsic_static_ascii(vm, (const byte *) "abort")),
        mal_native_function_object_get_slot(self, 1),
    };
    MalRootSpan root;
    mal_gc_root(&root, remove_args, countof(remove_args));
    mal_native_function_object_set_slot(self, 0, mal_value_new_undefined());
    ee_call_method(vm, signal, "removeEventListener", remove_args, 2, nullptr);
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static MalValue ee_add_abort_listener(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target,
    MalValue callee) {
    (void) receiver, (void) new_target, (void) callee;
    MalValue roots[] = {
        argc > 0 ? args[0] : mal_value_new_undefined(),
        argc > 1 ? args[1] : mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined(),
    };
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (!mal_value_is_object(roots[0])) {
        mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "The \"signal\" argument must be an instance of AbortSignal", "ERR_INVALID_ARG_TYPE");
        goto done;
    }
    if (!mal_value_is_callable(roots[1])) {
        mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "The \"listener\" argument must be of type function", "ERR_INVALID_ARG_TYPE");
        goto done;
    }
    if (!mal_vm_get_property(vm, roots[0], ee_name_key(vm, "aborted"), &roots[2])) goto done;
    MalValue dispose_slots[] = {mal_value_new_undefined(), roots[1]};
    if (mal_value_is_truthy(roots[2])) {
        mal_vm_enqueue_reaction_job(vm, roots[1], false, mal_value_new_undefined(),
            mal_value_new_undefined(), mal_value_new_undefined());
    } else {
        roots[3] = mal_value_from_object(mal_intrinsic_new_object(vm));
        mal_object_set(mal_value_to_object(roots[3]), ee_name_key(vm, "once"),
            mal_value_new_boolean(true));
        MalValue add_args[] = {
            mal_value_from_string(mal_intrinsic_static_ascii(vm, (const byte *) "abort")),
            roots[1], roots[3],
        };
        if (!ee_call_method(vm, roots[0], "addEventListener", add_args, 3, nullptr)) goto done;
        dispose_slots[0] = roots[0];
    }
    roots[3] = mal_value_from_native_function_object(
        mal_native_function_object_new_with_slots_arity(&vm->heap,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_static_ascii(vm, (const byte *) "[Symbol.dispose]"), 0,
            ee_abort_listener_dispose, dispose_slots, 2));
    roots[4] = mal_value_from_object(mal_object_new(&vm->heap, nullptr));
    mal_object_set(mal_value_to_object(roots[4]),
        mal_key_from_value(vm->intrinsics[MAL_INTRINSIC_SYMBOL_DISPOSE]), roots[3]);
    mal_gc_unroot(&root);
    return roots[4];
done:
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

// events.on(): the iterator state lives in one hub function's slots, so a delivered
// event appends to a queue or settles a waiting promise without property lookups.
enum {
    EE_ON_EMITTER,
    EE_ON_EVENT,
    EE_ON_QUEUE,
    EE_ON_QUEUE_HEAD,
    EE_ON_PENDING,
    EE_ON_PENDING_HEAD,
    EE_ON_ERROR,
    EE_ON_DONE,
    EE_ON_LISTENER,
    EE_ON_ERROR_LISTENER,
    EE_ON_SIGNAL,
    EE_ON_ABORT_LISTENER,
    EE_ON_SLOT_COUNT,
};

static MalNativeFunctionObject *ee_on_hub(MalValue callee) {
    return mal_value_to_native_function_object(mal_native_function_object_get_slot(
        mal_value_to_native_function_object(callee), 0));
}

static MalValue ee_on_resolved(MalVm *vm, MalValue value, bool done, bool reject) {
    MalValue roots[] = {mal_value_new_undefined(), mal_value_new_undefined(), value};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue resolve, reject_fn;
    mal_promise_new_direct_capability(vm, &roots[0], &resolve, &reject_fn);
    roots[1] = reject ? roots[2] : mal_vm_create_iter_result(vm, roots[2], done);
    mal_promise_settle_direct(vm, roots[0], vm->intrinsics[MAL_INTRINSIC_PROMISE_CONSTRUCTOR],
        reject, roots[1]);
    mal_gc_unroot(&root);
    return roots[0];
}

static u32 ee_on_index(MalNativeFunctionObject *hub, i32 slot) {
    return (u32) mal_ops_number_as_f64(mal_native_function_object_get_slot(hub, slot));
}

static bool ee_on_take(MalNativeFunctionObject *hub, i32 list_slot, i32 head_slot, MalValue *out) {
    MalArrayObject *list = mal_value_to_array_object(mal_native_function_object_get_slot(hub, list_slot));
    u32 head = ee_on_index(hub, head_slot);
    if (head >= list->length) return false;
    *out = ee_array_value(list, head);
    mal_array_object_store(list, mal_key_index(head), mal_value_new_undefined());
    if (head + 1 == list->length) {
        mal_array_object_set_length(list, 0);
        mal_native_function_object_set_slot(hub, head_slot, mal_value_from_i32(0));
    } else {
        mal_native_function_object_set_slot(hub, head_slot, mal_value_from_i32((i32) head + 1));
    }
    return true;
}

static void ee_on_push(MalNativeFunctionObject *hub, i32 list_slot, MalValue value) {
    MalArrayObject *list = mal_value_to_array_object(mal_native_function_object_get_slot(hub, list_slot));
    mal_array_object_store(list, mal_key_index(list->length), value);
}

static void ee_on_close(MalVm *vm, MalNativeFunctionObject *hub) {
    if (mal_value_is_truthy(mal_native_function_object_get_slot(hub, EE_ON_DONE))) return;
    mal_native_function_object_set_slot(hub, EE_ON_DONE, mal_value_new_boolean(true));
    MalValue roots[] = {
        mal_native_function_object_get_slot(hub, EE_ON_EMITTER),
        mal_native_function_object_get_slot(hub, EE_ON_EVENT),
        mal_native_function_object_get_slot(hub, EE_ON_LISTENER),
        mal_value_from_string(mal_intrinsic_static_ascii(vm, (const byte *) "error")),
        mal_native_function_object_get_slot(hub, EE_ON_ERROR_LISTENER),
        mal_native_function_object_get_slot(hub, EE_ON_SIGNAL),
        mal_native_function_object_get_slot(hub, EE_ON_ABORT_LISTENER),
        mal_value_new_undefined(),
    };
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalCompletion saved = vm->completion;
    vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
    ee_call_method(vm, roots[0], "removeListener", &roots[1], 2, nullptr);
    if (!mal_value_is_undefined(roots[4])) {
        vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
        ee_call_method(vm, roots[0], "removeListener", &roots[3], 2, nullptr);
    }
    if (!mal_value_is_undefined(roots[5])) {
        MalValue abort_args[] = {
            mal_value_from_string(mal_intrinsic_static_ascii(vm, (const byte *) "abort")), roots[6],
        };
        vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
        ee_call_method(vm, roots[5], "removeEventListener", abort_args, 2, nullptr);
    }
    vm->completion = saved;
    while (ee_on_take(hub, EE_ON_PENDING, EE_ON_PENDING_HEAD, &roots[7])) {
        MalValue result = mal_vm_create_iter_result(vm, mal_value_new_undefined(), true);
        mal_promise_settle_direct(vm, roots[7], vm->intrinsics[MAL_INTRINSIC_PROMISE_CONSTRUCTOR],
            false, result);
    }
    mal_gc_unroot(&root);
}

static void ee_on_fail(MalVm *vm, MalNativeFunctionObject *hub, MalValue error) {
    MalValue roots[] = {error, mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (ee_on_take(hub, EE_ON_PENDING, EE_ON_PENDING_HEAD, &roots[1])) {
        mal_promise_settle_direct(vm, roots[1], vm->intrinsics[MAL_INTRINSIC_PROMISE_CONSTRUCTOR],
            true, roots[0]);
    } else {
        mal_native_function_object_set_slot(hub, EE_ON_ERROR, roots[0]);
    }
    ee_on_close(vm, hub);
    mal_gc_unroot(&root);
}

static MalValue ee_on_listener(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target,
    MalValue callee) {
    (void) receiver, (void) new_target;
    MalNativeFunctionObject *hub = ee_on_hub(callee);
    if (mal_value_is_truthy(mal_native_function_object_get_slot(hub, EE_ON_DONE)))
        return mal_value_new_undefined();
    MalValue roots[] = {
        mal_value_from_array_object(mal_intrinsic_new_dense_array(vm, (u32) argc)),
        mal_value_new_undefined(),
    };
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    for (i32 i = 0; i < argc; i++)
        mal_array_object_store(mal_value_to_array_object(roots[0]), mal_key_index((u32) i), args[i]);
    if (ee_on_take(hub, EE_ON_PENDING, EE_ON_PENDING_HEAD, &roots[1])) {
        MalValue result = mal_vm_create_iter_result(vm, roots[0], false);
        mal_promise_settle_direct(vm, roots[1], vm->intrinsics[MAL_INTRINSIC_PROMISE_CONSTRUCTOR],
            false, result);
    } else {
        ee_on_push(hub, EE_ON_QUEUE, roots[0]);
    }
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static MalValue ee_on_error_listener(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target,
    MalValue callee) {
    (void) receiver, (void) new_target;
    ee_on_fail(vm, ee_on_hub(callee), argc > 0 ? args[0] : mal_value_new_undefined());
    return mal_value_new_undefined();
}

static MalValue ee_on_abort_listener(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target,
    MalValue callee) {
    (void) receiver, (void) args, (void) argc, (void) new_target;
    MalNativeFunctionObject *hub = ee_on_hub(callee);
    MalValue reason = mal_value_new_undefined();
    mal_vm_get_property(vm, mal_native_function_object_get_slot(hub, EE_ON_SIGNAL),
        ee_name_key(vm, "reason"), &reason);
    ee_on_fail(vm, hub, mal_node_abort_error(vm, reason));
    return mal_value_new_undefined();
}

static MalValue ee_on_next(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target,
    MalValue callee) {
    (void) receiver, (void) args, (void) argc, (void) new_target;
    MalNativeFunctionObject *hub = ee_on_hub(callee);
    MalValue value;
    if (ee_on_take(hub, EE_ON_QUEUE, EE_ON_QUEUE_HEAD, &value)) {
        return ee_on_resolved(vm, value, false, false);
    }
    MalValue error = mal_native_function_object_get_slot(hub, EE_ON_ERROR);
    if (!mal_value_is_empty(error)) {
        mal_native_function_object_set_slot(hub, EE_ON_ERROR, mal_value_new_empty());
        return ee_on_resolved(vm, error, false, true);
    }
    if (mal_value_is_truthy(mal_native_function_object_get_slot(hub, EE_ON_DONE))) {
        return ee_on_resolved(vm, mal_value_new_undefined(), true, false);
    }
    MalValue promise, resolve, reject;
    mal_promise_new_direct_capability(vm, &promise, &resolve, &reject);
    MalRootSpan root;
    mal_gc_root(&root, &promise, 1);
    ee_on_push(hub, EE_ON_PENDING, promise);
    mal_gc_unroot(&root);
    return promise;
}

static MalValue ee_on_return(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target,
    MalValue callee) {
    (void) receiver, (void) args, (void) argc, (void) new_target;
    ee_on_close(vm, ee_on_hub(callee));
    return ee_on_resolved(vm, mal_value_new_undefined(), true, false);
}

static MalValue ee_on_throw(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target,
    MalValue callee) {
    (void) receiver, (void) new_target;
    MalValue error = argc > 0 ? args[0] : mal_value_new_undefined();
    if (!mal_value_is_object(error)) {
        mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "The \"EventEmitter.AsyncIterator\" property must be an instance of Error",
            "ERR_INVALID_ARG_TYPE");
        return mal_value_new_undefined();
    }
    ee_on_fail(vm, ee_on_hub(callee), error);
    return mal_value_new_undefined();
}

static MalValue ee_on_iterator_self(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target,
    MalValue callee) {
    (void) vm, (void) args, (void) argc, (void) new_target, (void) callee;
    return receiver;
}

static MalValue ee_static_on(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target,
    MalValue callee) {
    (void) receiver, (void) new_target, (void) callee;
    MalValue emitter = argc > 0 ? args[0] : mal_value_new_undefined();
    MalValue event = argc > 1 ? args[1] : mal_value_new_undefined();
    MalValue options = argc > 2 ? args[2] : mal_value_new_undefined();
    if (!mal_value_is_object(emitter)) {
        mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "The \"emitter\" argument must be an instance of EventEmitter", "ERR_INVALID_ARG_TYPE");
        return mal_value_new_undefined();
    }
    MalValue hub_slots[EE_ON_SLOT_COUNT];
    for (i32 i = 0; i < EE_ON_SLOT_COUNT; i++) hub_slots[i] = mal_value_new_undefined();
    hub_slots[EE_ON_EMITTER] = emitter;
    hub_slots[EE_ON_EVENT] = event;
    hub_slots[EE_ON_QUEUE_HEAD] = mal_value_from_i32(0);
    hub_slots[EE_ON_PENDING_HEAD] = mal_value_from_i32(0);
    hub_slots[EE_ON_ERROR] = mal_value_new_empty();
    hub_slots[EE_ON_DONE] = mal_value_new_boolean(false);
    MalValue roots[] = {
        options, mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(),
    };
    MalRootSpan root, slots_root;
    mal_gc_root(&root, roots, countof(roots));
    mal_gc_root(&slots_root, hub_slots, countof(hub_slots));
    if (mal_value_is_object(roots[0])) {
        if (!mal_vm_get_property(vm, roots[0], ee_name_key(vm, "signal"), &hub_slots[EE_ON_SIGNAL]))
            goto failure;
        if (mal_value_is_null(hub_slots[EE_ON_SIGNAL])) hub_slots[EE_ON_SIGNAL] = mal_value_new_undefined();
    }
    if (!mal_value_is_undefined(hub_slots[EE_ON_SIGNAL])) {
        if (!mal_vm_get_property(vm, hub_slots[EE_ON_SIGNAL], ee_name_key(vm, "aborted"), &roots[1]))
            goto failure;
        if (mal_value_is_truthy(roots[1])) {
            if (!mal_vm_get_property(vm, hub_slots[EE_ON_SIGNAL], ee_name_key(vm, "reason"), &roots[1]))
                goto failure;
            vm->completion = (MalCompletion) {
                .kind = MAL_COMPLETION_THROW, .value = mal_node_abort_error(vm, roots[1])};
            goto failure;
        }
    }
    hub_slots[EE_ON_QUEUE] = mal_value_from_array_object(mal_intrinsic_new_dense_array(vm, 0));
    hub_slots[EE_ON_PENDING] = mal_value_from_array_object(mal_intrinsic_new_dense_array(vm, 0));
    MalObject *function_prototype = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]);
    roots[2] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots_arity(
        &vm->heap, function_prototype, mal_intrinsic_static_ascii(vm, (const byte *) "on"), 0,
        ee_on_iterator_self, hub_slots, EE_ON_SLOT_COUNT));
    MalNativeFunctionObject *hub = mal_value_to_native_function_object(roots[2]);
    MalValue hub_ref[] = {roots[2]};
    roots[3] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots_arity(
        &vm->heap, function_prototype, mal_intrinsic_static_ascii(vm, (const byte *) "eventHandler"), 0,
        ee_on_listener, hub_ref, 1));
    mal_native_function_object_set_slot(hub, EE_ON_LISTENER, roots[3]);
    MalValue add_args[] = {event, roots[3]};
    if (!ee_call_method(vm, emitter, "on", add_args, 2, nullptr)) {
        if (vm->completion.kind != MAL_COMPLETION_THROW)
            mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                "The \"emitter\" argument must be an instance of EventEmitter", "ERR_INVALID_ARG_TYPE");
        goto failure;
    }
    if (!ee_string_is(event, "error")) {
        roots[3] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots_arity(
            &vm->heap, function_prototype, mal_intrinsic_static_ascii(vm, (const byte *) "errorHandler"), 1,
            ee_on_error_listener, hub_ref, 1));
        mal_native_function_object_set_slot(hub, EE_ON_ERROR_LISTENER, roots[3]);
        MalValue error_args[] = {mal_value_from_string(mal_intrinsic_static_ascii(vm, (const byte *) "error")), roots[3]};
        if (!ee_call_method(vm, emitter, "on", error_args, 2, nullptr)) goto failure;
    }
    if (!mal_value_is_undefined(hub_slots[EE_ON_SIGNAL])) {
        roots[3] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots_arity(
            &vm->heap, function_prototype, mal_intrinsic_static_ascii(vm, (const byte *) "abortListener"), 0,
            ee_on_abort_listener, hub_ref, 1));
        mal_native_function_object_set_slot(hub, EE_ON_ABORT_LISTENER, roots[3]);
        roots[4] = mal_value_from_object(mal_intrinsic_new_object(vm));
        mal_object_set(mal_value_to_object(roots[4]), ee_name_key(vm, "once"), mal_value_new_boolean(true));
        MalValue abort_args[] = {
            mal_value_from_string(mal_intrinsic_static_ascii(vm, (const byte *) "abort")), roots[3], roots[4],
        };
        if (!ee_call_method(vm, hub_slots[EE_ON_SIGNAL], "addEventListener", abort_args, 3, nullptr))
            goto failure;
    }
    roots[5] = mal_value_from_object(mal_object_new(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ASYNC_ITERATOR_PROTOTYPE])));
    static const struct { const char *name; i32 length; MalNativeFunctionCallback callback; } methods[] = {
        {"next", 0, ee_on_next}, {"return", 0, ee_on_return}, {"throw", 1, ee_on_throw},
    };
    for (usize i = 0; i < countof(methods); i++) {
        roots[3] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots_arity(
            &vm->heap, function_prototype, mal_intrinsic_ascii(vm, (const byte *) methods[i].name),
            methods[i].length, methods[i].callback, hub_ref, 1));
        mal_intrinsic_define_data(vm, mal_value_to_object(roots[5]), (const byte *) methods[i].name,
            roots[3], MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    }
    mal_gc_unroot(&slots_root);
    mal_gc_unroot(&root);
    return roots[5];
failure:
    mal_gc_unroot(&slots_root);
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

// Publication skips accessors; Node's ESM export is a snapshot of the current default.
static void ee_publish_defaults(MalVm *vm, const MalHostInstallSlot *slots, i32 count) {
    for (i32 i = 0; i < count; i++) {
        if (strcmp(slots[i].name, "defaultMaxListeners") == 0) {
            vm->globals[slots[i].slot] = mal_value_from_f64(ee_default_max_listeners);
        } else if (strcmp(slots[i].name, "captureRejections") == 0) {
            mal_vm_get_property(vm, vm->intrinsics[MAL_INTRINSIC_NODE_EVENT_EMITTER_PROTOTYPE],
                ee_capture_key(vm), &vm->globals[slots[i].slot]);
        }
    }
}

void mal_host_install_node_events(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count,
    const MalHostLaunchContext *launch) {
    (void) launch;
    if (mal_node_module_install_cached(vm, "node:events", slots, count)) {
        ee_publish_defaults(vm, slots, count);
        return;
    }
    static const MalNodeEventsMethod methods[] = {
        {"emit", 1, ee_emit},
        {"eventNames", 0, ee_event_names},
        {"getMaxListeners", 0, ee_get_max_listeners},
        {"listenerCount", 1, ee_listener_count},
        {"listeners", 1, ee_listeners},
        {"once", 2, ee_once},
        {"prependListener", 2, ee_prepend_listener},
        {"prependOnceListener", 2, ee_prepend_once_listener},
        {"rawListeners", 1, ee_raw_listeners},
        {"removeAllListeners", 0, ee_remove_all_listeners},
        {"setMaxListeners", 1, ee_set_max_listeners},
    };

    MalValue roots[9] = {
        mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(),
    };
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));

    MalObject *prototype = mal_object_new(
        &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]));
    roots[0] = mal_value_from_object(prototype);
    roots[2] = mal_value_from_symbol(mal_symbol_new(&vm->heap, mal_intrinsic_ascii(vm, "kCapture")));
    (void) mal_shape_admit_symbol(&vm->heap, mal_value_to_symbol(roots[2]));
    MalPropertyDesc capture = mal_intrinsic_data_desc(mal_value_new_boolean(false), MAL_PROPERTY_WRITABLE);
    mal_object_define_own(prototype, mal_key_from_value(roots[2]), &capture);
    roots[3] = mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) "wrapper"));
    roots[4] = mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) "listener"));
    roots[5] = mal_value_from_symbol(mal_symbol_new(&vm->heap, mal_intrinsic_ascii(vm, "shapeMode")));
    (void) mal_shape_admit_symbol(&vm->heap, mal_value_to_symbol(roots[5]));
    static_assert(EE_CTOR_SLOTS == 4);
    MalNativeFunctionObject *constructor = mal_native_function_object_new_with_slots_arity(
        &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_static_ascii(vm, (const byte *) "EventEmitter"), 1, ee_constructor, &roots[2],
        EE_CTOR_SLOTS);
    mal_native_function_object_set_constructor(constructor);
    mal_native_function_object_set_handles_new_target_prototype(constructor);
    roots[1] = mal_value_from_native_function_object(constructor);
    vm->intrinsics[MAL_INTRINSIC_NODE_EVENT_EMITTER_CONSTRUCTOR] = roots[1];
    vm->intrinsics[MAL_INTRINSIC_NODE_EVENT_EMITTER_PROTOTYPE] = roots[0];
    mal_object_register_deferred_data_initializer(MAL_HEAP_OBJECT, ee_materialize_table);

    mal_intrinsic_define_data(vm, (MalObject *) constructor, (const byte *) "prototype",
                              roots[0], MAL_PROPERTY_WRITABLE);
    mal_intrinsic_define_data(vm, prototype, (const byte *) "constructor", roots[1],
                              MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    mal_intrinsic_define_data(vm, prototype, (const byte *) "_eventsCount", mal_value_from_i32(0), EE_WEC);

    for (usize i = 0; i < countof(methods); i++) {
        roots[2] = ee_new_function(vm, methods[i].name, methods[i].length,
                                   methods[i].callback);
        mal_intrinsic_define_data(vm, prototype, (const byte *) methods[i].name,
                                  roots[2], EE_WEC);
    }

    roots[2] = ee_new_function(vm, "addListener", 2, mal_node_events_on);
    mal_intrinsic_define_data(vm, prototype, (const byte *) "addListener", roots[2],
                              EE_WEC);
    mal_intrinsic_define_data(vm, prototype, (const byte *) "on", roots[2],
                              EE_WEC);
    roots[3] = ee_new_function(vm, "removeListener", 2, mal_node_events_remove_listener);
    mal_intrinsic_define_data(vm, prototype, (const byte *) "removeListener", roots[3],
                              EE_WEC);
    mal_intrinsic_define_data(vm, prototype, (const byte *) "off", roots[3],
                              EE_WEC);

    MalValue static_count = ee_new_function(vm, "listenerCount", 2,
                                             ee_static_listener_count);
    MalRootSpan static_root;
    mal_gc_root(&static_root, &static_count, 1);
    mal_intrinsic_define_data(vm, (MalObject *) constructor,
                              (const byte *) "listenerCount", static_count, EE_WEC);
    mal_intrinsic_define_data(vm, (MalObject *) constructor,
                              (const byte *) "EventEmitter", roots[1], EE_WEC);
    roots[4] = mal_value_from_symbol(mal_symbol_new(
        &vm->heap, mal_intrinsic_static_ascii(vm, (const byte *) "events.errorMonitor")));
    mal_intrinsic_define_data(vm, (MalObject *) constructor,
                              (const byte *) "errorMonitor", roots[4], EE_WEC);
    mal_gc_unroot(&static_root);

    MalObject *function_prototype = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]);
    roots[5] = mal_value_from_symbol(mal_symbol_new(&vm->heap, mal_intrinsic_static_ascii(vm, (const byte *) "events.asyncResource")));
    roots[6] = mal_value_from_object(mal_object_new(&vm->heap, prototype));
    MalNativeFunctionObject *resource_constructor = mal_native_function_object_new_with_slots_arity(&vm->heap,
        function_prototype, mal_intrinsic_static_ascii(vm, (const byte *) "EventEmitterAsyncResource"), 1, ee_resource_constructor, &roots[5], 1);
    mal_native_function_object_set_constructor(resource_constructor);
    roots[7] = mal_value_from_native_function_object(resource_constructor);
    mal_intrinsic_define_data(vm, (MalObject *) resource_constructor, (const byte *) "prototype", roots[6], MAL_PROPERTY_NONE);
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[6]), (const byte *) "constructor", roots[7], MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    roots[8] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots_arity(&vm->heap,
        function_prototype, mal_intrinsic_static_ascii(vm, (const byte *) "emit"), 1, ee_resource_emit, &roots[5], 1));
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[6]), (const byte *) "emit", roots[8], MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    MalValue resource_slots[] = {roots[5], MAL_VALUE_UNDEFINED};
    const char *resource_names[] = {"asyncResource", "asyncId", "triggerAsyncId", "emitDestroy"};
    for (usize index = 0; index < countof(resource_names); index++) {
        resource_slots[1] = mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) resource_names[index]));
        roots[8] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots_arity(&vm->heap,
            function_prototype, mal_intrinsic_ascii(vm, (const byte *) resource_names[index]), 0,
            index == 0 ? ee_resource_get : ee_resource_method, resource_slots, 2));
        if (index < 3) {
            MalPropertyDesc descriptor = mal_intrinsic_accessor_desc(roots[8], mal_value_new_undefined(), MAL_PROPERTY_CONFIGURABLE);
            mal_object_define_own(mal_value_to_object(roots[6]), ee_name_key(vm, resource_names[index]), &descriptor);
        } else mal_intrinsic_define_data(vm, mal_value_to_object(roots[6]), (const byte *) resource_names[index], roots[8], MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    }
    mal_intrinsic_define_data(vm, (MalObject *) constructor, (const byte *) "EventEmitterAsyncResource", roots[7], EE_WEC);
    roots[8] = ee_new_function(vm, "once", 2, ee_static_once);
    mal_intrinsic_define_data(vm, (MalObject *) constructor, (const byte *) "once", roots[8], EE_WEC);
    static const MalNodeEventsMethod statics[] = {
        {"on", 2, ee_static_on},
        {"setMaxListeners", 0, ee_static_set_max_listeners},
        {"getMaxListeners", 1, ee_static_get_max_listeners},
        {"addAbortListener", 2, ee_add_abort_listener},
        {"getEventListeners", 2, ee_static_get_event_listeners},
        {"init", 1, ee_static_init},
    };
    for (usize i = 0; i < countof(statics); i++) {
        roots[8] = ee_new_function(vm, statics[i].name, statics[i].length, statics[i].callback);
        mal_intrinsic_define_data(vm, (MalObject *) constructor, (const byte *) statics[i].name,
            roots[8], EE_WEC);
    }
    mal_intrinsic_define_data(vm, (MalObject *) constructor, (const byte *) "captureRejectionSymbol",
        mal_node_registered_symbol(vm, "nodejs.rejection"), EE_WEC);
    mal_intrinsic_define_accessor_n(vm, (MalObject *) constructor, ee_name_key(vm, "captureRejections"),
        (const byte *) "get", 0, ee_get_capture_default, (const byte *) "set", 1, ee_set_capture_default,
        MAL_PROPERTY_ENUMERABLE);
    mal_intrinsic_define_data(vm, (MalObject *) constructor, (const byte *) "usingDomains",
        mal_value_new_boolean(false), EE_WEC);
    mal_intrinsic_define_accessor_n(vm, (MalObject *) constructor,
        ee_name_key(vm, "defaultMaxListeners"),
        (const byte *) "get", 0, ee_get_default_max_listeners,
        (const byte *) "set", 1, ee_set_default_max_listeners,
        MAL_PROPERTY_ENUMERABLE);

    mal_node_module_publish(vm, "node:events", slots, count, roots[1]);
    ee_publish_defaults(vm, slots, count);
    mal_gc_unroot(&root);
}

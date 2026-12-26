#include "node_immediate.h"

#include <math.h>
#include <stdlib.h>

#include "async_context.h"
#include "node_async_hooks.h"
#include "gc.h"
#include "heap_symbol.h"
#include "intrinsics.h"
#include "object.h"
#include "shape.h"
#include "value_ops.h"
#include "vm_ops.h"
#include "web_host_timer.h"

typedef struct MalNodeImmediate {
    i64 id;
    u64 trigger_async_id;
    MalVm *vm;
    MalValue callback;
    MalValue handle;
    i32 arg_count;
    bool referenced;
    MalAsyncContext *async_context;
    struct MalNodeImmediate *previous;
    struct MalNodeImmediate *next;
    MalValue args[];
} MalNodeImmediate;

// The immediate queue and its root registration belong to this mutator's isolate.
static MAL_ISOLATE_LOCAL MalNodeImmediate *node_immediates;
static MAL_ISOLATE_LOCAL MalNodeImmediate *node_immediates_tail;
static MAL_ISOLATE_LOCAL bool node_immediate_roots_installed;
/*
 * Node's Immediate objects share one prototype per VM and record their id under a
 * private symbol, as Timeout objects do (web_host_timer.c).
 */
static MAL_ISOLATE_LOCAL MalVm *immediate_vm;
static MAL_ISOLATE_LOCAL MalValue immediate_prototype;
static MAL_ISOLATE_LOCAL MalValue immediate_id_symbol;
// The heap's transition tree interns this shape and retains its key.
static MAL_ISOLATE_LOCAL MalShape *immediate_shape;

static void node_immediate_unlink(MalNodeImmediate *immediate) {
    if (immediate->previous == nullptr) node_immediates = immediate->next;
    else immediate->previous->next = immediate->next;
    if (immediate->next == nullptr) node_immediates_tail = immediate->previous;
    else immediate->next->previous = immediate->previous;
}

static void node_immediate_scan_roots(MalVm *vm, void *data) {
    (void) data;
    if (vm == immediate_vm) {
        mal_gc_mark_value(immediate_prototype);
        mal_gc_mark_value(immediate_id_symbol);
    }
    for (MalNodeImmediate *immediate = node_immediates; immediate != nullptr;
         immediate = immediate->next) {
        if (immediate->vm != vm) continue;
        mal_gc_mark_value(immediate->callback);
        mal_gc_mark_value(immediate->handle);
        mal_gc_mark_values(immediate->args, immediate->arg_count);
        mal_gc_mark_value(
            mal_async_internal_value((MalHeapHeader *) immediate->async_context));
    }
}

static bool node_immediate_has_referenced(MalVm *vm) {
    for (MalNodeImmediate *immediate = node_immediates; immediate != nullptr; immediate = immediate->next) {
        if (immediate->vm == vm && immediate->referenced) return true;
    }
    return false;
}

static bool node_immediate_drain(MalVm *vm, i64 *cutoff) {
    MalNodeImmediate *immediate = node_immediates;
    while (immediate != nullptr && immediate->vm != vm) immediate = immediate->next;
    if (immediate == nullptr) return false;
    if (*cutoff == 0) *cutoff = node_immediates_tail->id;
    if (immediate->id > *cutoff) return false;
    node_immediate_unlink(immediate);

    MalValue frame[] = {immediate->callback, immediate->handle};
    MalValue *args = immediate->args;
    i32 arg_count = immediate->arg_count;
    MalAsyncContext *async_context = immediate->async_context;
    MalAsyncExecution execution = {(u64) immediate->id, immediate->trigger_async_id, frame[1]};
    MalRootSpan frame_root;
    mal_gc_root(&frame_root, frame, countof(frame));
    MalRootSpan args_root;
    if (arg_count > 0) mal_gc_root(&args_root, args, arg_count);
    mal_host_call_timer(vm, execution, async_context, frame[0], args, arg_count);
    if (arg_count > 0) mal_gc_unroot(&args_root);
    mal_gc_unroot(&frame_root);
    free(immediate);
    return true;
}

static MalKey immediate_id_key(void) {
    return (MalKey) {.kind = MAL_KEY_SYMBOL, .value = immediate_id_symbol};
}

/* The id an Immediate object records, or 0 when `value` is not one. */
static i64 immediate_id(MalVm *vm, MalValue value) {
    if (vm != immediate_vm || !mal_value_is_object(value)) return 0;
    MalObject *object = mal_value_to_object(value);
    // An Immediate nobody extended still has its allocation shape, whose only slot is the id.
    if (object->shape == immediate_shape)
        return (i64) mal_ops_number_as_f64(mal_object_field_load_shaped(object, 0));
    MalPropertyLookup id = mal_object_get_own(object, immediate_id_key());
    return id.present ? (i64) mal_ops_number_as_f64(id.desc.value) : 0;
}

/* The queued immediate behind an Immediate receiver, or nullptr once it ran or was cleared. */
static MalNodeImmediate *immediate_pending(MalVm *vm, MalValue self) {
    i64 id = immediate_id(vm, self);
    for (MalNodeImmediate *immediate = node_immediates; id != 0 && immediate != nullptr;
         immediate = immediate->next) {
        if (immediate->vm == vm && immediate->id == id) return immediate;
    }
    return nullptr;
}

/*
 * The flag is observable through hasRef(); the loop still runs every queued
 * immediate before it can go idle, so unref() does not end the process early.
 */
static MalValue immediate_set_ref(MalVm *vm, MalValue self, bool referenced) {
    MalNodeImmediate *immediate = immediate_pending(vm, self);
    if (immediate != nullptr) immediate->referenced = referenced;
    return self;
}

static MalValue immediate_ref(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt; (void) callee;
    return immediate_set_ref(vm, self, true);
}

static MalValue immediate_unref(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt; (void) callee;
    return immediate_set_ref(vm, self, false);
}

static MalValue immediate_has_ref(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt; (void) callee;
    MalNodeImmediate *immediate = immediate_pending(vm, self);
    return mal_value_new_boolean(immediate != nullptr && immediate->referenced);
}

static MalValue immediate_to_primitive(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt; (void) callee;
    i64 id = immediate_id(vm, self);
    if (id == 0) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Receiver is not an Immediate");
        return mal_value_new_undefined();
    }
    return mal_value_from_f64((f64) id);
}

static void immediate_runtime_cleanup(MalVm *vm) {
    mal_node_immediates_free(vm);
    if (immediate_vm != vm) return;
    immediate_vm = nullptr;
    immediate_prototype = mal_value_new_undefined();
    immediate_id_symbol = mal_value_new_undefined();
    immediate_shape = nullptr;
}

static MalValue immediate_schedule(MalVm *vm, MalObject *prototype, MalValue callback,
                                   const MalValue *args, i32 arg_count);

static __attribute__((cold, noinline)) MalValue immediate_construct(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
                                    MalValue new_target, MalValue callee) {
    (void) receiver; (void) callee;
    if (mal_value_is_undefined(new_target)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Class constructor Immediate cannot be invoked without 'new'");
        return MAL_VALUE_UNDEFINED;
    }
    MalObject *prototype;
    if (!mal_vm_get_prototype_from_constructor(vm, new_target, MAL_INTRINSIC_OBJECT_PROTOTYPE, &prototype))
        return MAL_VALUE_UNDEFINED;
    MalValue callback = argc > 0 ? args[0] : MAL_VALUE_UNDEFINED;
    if (argc < 2 || mal_value_is_undefined(args[1]))
        return immediate_schedule(vm, prototype, callback, nullptr, 0);
    MalValue small[4], *items;
    i32 count;
    if (!mal_vm_create_list_from_array_like(vm, args[1], small, countof(small), &items, &count))
        return MAL_VALUE_UNDEFINED;
    MalRootSpan root;
    mal_gc_root(&root, items, count);
    MalValue handle = immediate_schedule(vm, prototype, callback, items, count);
    mal_gc_unroot(&root);
    if (items != small) free(items);
    return handle;
}

static void immediate_prototype_install(MalVm *vm) {
    if (immediate_vm == vm) return;
    MalValue roots[] = {
        mal_value_from_object(mal_intrinsic_new_object(vm)),
        mal_value_from_symbol(mal_symbol_new_private(&vm->heap)),
    };
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalObject *prototype = mal_value_to_object(roots[0]);
    mal_async_define_resource_class(vm, roots[0], "Immediate", 2, immediate_construct);
    mal_intrinsic_define_method_n(vm, prototype, "ref", 0, immediate_ref);
    mal_intrinsic_define_method_n(vm, prototype, "unref", 0, immediate_unref);
    mal_intrinsic_define_method_n(vm, prototype, "hasRef", 0, immediate_has_ref);
    mal_intrinsic_define_symbol_method(vm, prototype, MAL_INTRINSIC_SYMBOL_TO_PRIMITIVE,
        (const byte *) "[Symbol.toPrimitive]", immediate_to_primitive);
    immediate_prototype = roots[0];
    immediate_id_symbol = roots[1];
    immediate_shape =
        mal_shape_add_property(mal_shape_root(&vm->heap), immediate_id_key(), MAL_PROPERTY_NONE);
    immediate_vm = vm;
    mal_gc_unroot(&root);
}

static MalValue immediate_schedule(MalVm *vm, MalObject *prototype, MalValue callback,
                                   const MalValue *args, i32 arg_count) {
    MalNodeImmediate *immediate = malloc(sizeof(*immediate) + sizeof(MalValue) * (usize) arg_count);
    if (immediate == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    *immediate = (MalNodeImmediate) {
        .id = (i64) vm->async_next_id++,
        .trigger_async_id = vm->async_execution.id,
        .vm = vm,
        .callback = callback,
        .handle = MAL_VALUE_UNDEFINED,
        .arg_count = arg_count,
        .referenced = true,
        .async_context = vm->async_context,
        .previous = node_immediates_tail,
    };
    for (i32 i = 0; i < arg_count; i++) immediate->args[i] = args[i];
    if (node_immediates_tail == nullptr) node_immediates = immediate;
    else node_immediates_tail->next = immediate;
    node_immediates_tail = immediate;
    MalValue id_value = mal_value_from_f64((f64) immediate->id);
    immediate->handle = mal_value_from_object(mal_object_new_shaped(
        &vm->heap, prototype, immediate_shape, &id_value, 1));
    MalValue handle = immediate->handle;
    if (vm->async_hook_flags & (1u << HOOK_INIT))
        mal_async_emit_init(vm, "Immediate", (MalAsyncExecution) {(u64) immediate->id, immediate->trigger_async_id, handle});
    return handle;
}

static MalValue node_set_immediate(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) receiver;
    (void) new_target;
    (void) callee;
    if (argc < 1 || !mal_value_is_callable(args[0])) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                           "setImmediate callback must be a function");
        return mal_value_new_undefined();
    }
    return immediate_schedule(vm, mal_value_to_object(immediate_prototype), args[0], args + 1, argc - 1);
}

static void immediate_clear(MalVm *vm, i64 id) {
    for (MalNodeImmediate *immediate = node_immediates; immediate != nullptr;
         immediate = immediate->next) {
        if (immediate->vm != vm || immediate->id != id) continue;
        node_immediate_unlink(immediate);
        free(immediate);
        break;
    }
}

void mal_node_clear_immediate_handle(MalVm *vm, MalValue handle) {
    i64 id = immediate_id(vm, handle);
    if (id != 0) immediate_clear(vm, id);
}

static MalValue node_clear_immediate(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) receiver;
    (void) new_target;
    (void) callee;
    if (argc < 1) return mal_value_new_undefined();
    i64 id = immediate_id(vm, args[0]);
    if (id == 0) {
        f64 number;
        if (!mal_vm_to_number(vm, args[0], &number)) return mal_value_new_undefined();
        if (!isfinite(number) || trunc(number) != number) return mal_value_new_undefined();
        id = (i64) number;
    }
    immediate_clear(vm, id);
    return mal_value_new_undefined();
}

static bool ensure_node_immediates(MalVm *vm) {
    if (immediate_vm == vm) return true;
    if (!mal_vm_register_runtime_cleanup(vm, immediate_runtime_cleanup)) {
        mal_vm_throw_allocation_error(vm);
        return false;
    }
    if (!node_immediate_roots_installed) {
        mal_gc_register_root_source(node_immediate_scan_roots, nullptr);
        mal_host_set_immediate_drain(node_immediate_drain, node_immediate_has_referenced);
        node_immediate_roots_installed = true;
    }
    immediate_prototype_install(vm);
    return true;
}

MalValue mal_node_schedule_immediate_handle(MalVm *vm, MalValue callback) {
    if (!ensure_node_immediates(vm)) return mal_value_new_undefined();
    return immediate_schedule(vm, mal_value_to_object(immediate_prototype), callback, nullptr, 0);
}

bool mal_node_schedule_immediate(MalVm *vm, MalValue callback) {
    return !mal_value_is_undefined(mal_node_schedule_immediate_handle(vm, callback));
}

void mal_node_immediates_install(MalVm *vm, MalObject *global_this) {
    if (!ensure_node_immediates(vm)) return;
    mal_intrinsic_define_method_n(vm, global_this, "setImmediate", 1, node_set_immediate);
    mal_intrinsic_define_method_n(vm, global_this, "clearImmediate", 1, node_clear_immediate);
}

void mal_node_immediates_free(MalVm *vm) {
    MalNodeImmediate *immediate = node_immediates;
    while (immediate != nullptr) {
        MalNodeImmediate *next = immediate->next;
        if (immediate->vm == vm) {
            node_immediate_unlink(immediate);
            free(immediate);
        }
        immediate = next;
    }
}

#include "web_surface.h"

#include <stdio.h>
#include <stdlib.h>
#include "array_object.h"
#include "function_object.h"
#include "gc.h"
#include "heap_string.h"
#include "intrinsics.h"
#include "mal_url_pattern.h"
#include "object_ops.h"
#include "utf8.h"
#include "vm_ops.h"

typedef struct {
    MalObject object;
    MalObjectStorage object_storage;
    void *pattern;
} MalUrlPatternObject;

static const byte *const fields[MAL_PATTERN_FIELDS] = {
    "baseURL", "hash", "hostname", "password", "pathname", "port", "protocol", "search", "username"
};
static const MalPropertyFlags visible = MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE;

static void pattern_finalize(MalHeapHeader *cell) {
    mal_url_pattern_free(((MalUrlPatternObject *) cell)->pattern);
}

static MalValue pattern_error(MalVm *vm, const char *reason) {
    mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, (const byte *) reason);
    return mal_value_new_undefined();
}

static bool pattern_string(MalVm *vm, MalValue value, MalUrlPatternString *out) {
    MalString *string;
    if (!mal_vm_to_string(vm, value, &string)) return false;
    out->data = (const char *) mal_string_to_utf8(string, &out->len);
    if (out->data != nullptr) return true;
    mal_vm_throw_allocation_error(vm);
    return false;
}

static MalValue pattern_js_string(MalVm *vm, MalUrlPatternString string) {
    return string.data == nullptr ? mal_value_new_undefined() :
        mal_value_from_string(mal_string_from_utf8(&vm->heap, (const byte *) string.data, string.len));
}

static bool pattern_input(MalVm *vm, MalValue value, MalUrlPatternInput *input) {
    if (mal_value_is_undefined(value) || mal_value_is_null(value)) return true;
    if (!mal_value_is_object(value)) return pattern_string(vm, value, &input->string);
    // Web IDL reads inherited dictionary members once in lexicographic order.
    for (int i = 0; i < MAL_PATTERN_FIELDS; i++) {
        MalValue member;
        if (!mal_vm_get_property(vm, value, mal_intrinsic_string_key(vm, fields[i]), &member) ||
            (!mal_value_is_undefined(member) && !pattern_string(vm, member, &input->fields[i])))
            return false;
    }
    return true;
}

static void pattern_input_free(MalUrlPatternInput *input) {
    free((void *) input->string.data);
    free((void *) input->base.data);
    for (int i = 0; i < MAL_PATTERN_FIELDS; i++) free((void *) input->fields[i].data);
}

static MalValue pattern_constructor(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self;
    (void) callee;
    if (mal_value_is_undefined(nt)) return pattern_error(vm, "URLPattern requires new");
    MalUrlPatternInput input = {0};
    MalValue result = mal_value_new_undefined();
    if (argc && !pattern_input(vm, args[0], &input)) goto done;
    MalValue options = argc >= 2 ? args[1] : mal_value_new_undefined();
    if (argc >= 3 || (!mal_value_is_object(options) && !mal_value_is_null(options) &&
        !mal_value_is_undefined(options))) {
        if (!pattern_string(vm, options, &input.base)) goto done;
        options = argc >= 3 ? args[2] : mal_value_new_undefined();
    }
    bool ignore_case = false;
    if (!mal_value_is_undefined(options) && !mal_value_is_null(options)) {
        MalValue flag;
        if (!mal_value_is_object(options)) {
            pattern_error(vm, "URLPattern options must be a dictionary");
            goto done;
        }
        if (!mal_vm_get_property(vm, options, mal_intrinsic_string_key(vm, "ignoreCase"), &flag)) goto done;
        ignore_case = mal_value_is_truthy(flag);
    }
    MalObject *proto;
    if (!mal_vm_get_prototype_from_constructor(vm, nt, MAL_INTRINSIC_URL_PATTERN_PROTOTYPE, &proto)) goto done;
    void *handle = mal_url_pattern_compile(&input, ignore_case);
    if (handle == nullptr) {
        pattern_error(vm, "Invalid URLPattern");
        goto done;
    }
    MalValue prototype = mal_value_from_object(proto);
    MalRootSpan root;
    mal_gc_root(&root, &prototype, 1);
    MalUrlPatternObject *object = mal_heap_alloc(&vm->heap, sizeof(*object), MAL_HEAP_URL_PATTERN_OBJECT);
    mal_object_init(&vm->heap, &object->object, MAL_HEAP_URL_PATTERN_OBJECT, proto);
    object->pattern = handle;
    mal_gc_unroot(&root);
    result = mal_value_from_object(&object->object);
done:
    pattern_input_free(&input);
    return result;
}

static void *pattern_this(MalVm *vm, MalValue self) {
    if (mal_value_is_heap_type(self, MAL_HEAP_URL_PATTERN_OBJECT))
        return ((MalUrlPatternObject *) mal_value_to_object(self))->pattern;
    pattern_error(vm, "URLPattern method called on incompatible receiver");
    return nullptr;
}

static MalValue pattern_get(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt;
    void *pattern = pattern_this(vm, self);
    if (!pattern) return mal_value_new_undefined();
    i32 field = mal_value_to_i32(mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0));
    return field == MAL_PATTERN_FIELDS ? mal_value_new_boolean(mal_url_pattern_has_groups(pattern)) :
        pattern_js_string(vm, mal_url_pattern_component(pattern, field));
}

static MalValue pattern_inputs(MalVm *vm, const MalUrlPatternInput *input) {
    MalValue roots[3] = {mal_value_from_array_object(mal_intrinsic_new_array(vm, 0)),
        MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (input->string.data != nullptr) {
        roots[1] = pattern_js_string(vm, input->string);
    } else {
        roots[1] = mal_value_from_object(mal_intrinsic_new_object(vm));
        for (int i = 0; i < MAL_PATTERN_FIELDS; i++) {
            if (input->fields[i].data == nullptr) continue;
            roots[2] = pattern_js_string(vm, input->fields[i]);
            mal_intrinsic_define_data(vm, mal_value_to_object(roots[1]), fields[i], roots[2], visible);
        }
    }
    mal_array_object_set(mal_value_to_array_object(roots[0]), mal_key_index(0), roots[1]);
    if (input->base.data != nullptr) {
        roots[2] = pattern_js_string(vm, input->base);
        mal_array_object_set(mal_value_to_array_object(roots[0]), mal_key_index(1), roots[2]);
    }
    mal_gc_unroot(&root);
    return roots[0];
}

static MalValue pattern_result(MalVm *vm, void *pattern, void *result, const MalUrlPatternInput *input) {
    enum { OUT, COMPONENT, GROUPS, KEY, VALUE, SLOTS };
    MalValue roots[SLOTS] = {mal_value_from_object(mal_intrinsic_new_object(vm))};
    MalRootSpan root;
    mal_gc_root(&root, roots, SLOTS);
    for (int i = MAL_PATTERN_HASH; i < MAL_PATTERN_FIELDS; i++) {
        if (i == MAL_PATTERN_PASSWORD) {
            roots[VALUE] = pattern_inputs(vm, input);
            mal_intrinsic_define_data(vm, mal_value_to_object(roots[OUT]), "inputs", roots[VALUE], visible);
        }
        roots[COMPONENT] = mal_value_from_object(mal_intrinsic_new_object(vm));
        roots[GROUPS] = mal_value_from_object(mal_intrinsic_new_object(vm));
        size_t count = mal_url_pattern_group_count(pattern, i);
        for (size_t j = 0; j < count; j++) {
            MalUrlPatternString capture;
            MalUrlPatternString name = mal_url_pattern_group(pattern, result, i, j, &capture);
            roots[KEY] = pattern_js_string(vm, name);
            roots[VALUE] = pattern_js_string(vm, capture);
            MalPropertyDesc property = mal_intrinsic_data_desc(roots[VALUE], visible);
            MalKey key;
            if (!mal_vm_value_to_property_key(vm, roots[KEY], &key)) {
                mal_gc_unroot(&root);
                return MAL_VALUE_UNDEFINED;
            }
            mal_object_define_own(mal_value_to_object(roots[GROUPS]), key, &property);
        }
        mal_intrinsic_define_data(vm, mal_value_to_object(roots[COMPONENT]), "groups", roots[GROUPS], visible);
        roots[VALUE] = pattern_js_string(vm, mal_url_pattern_result_component(result, i));
        mal_intrinsic_define_data(vm, mal_value_to_object(roots[COMPONENT]), "input", roots[VALUE], visible);
        mal_intrinsic_define_data(vm, mal_value_to_object(roots[OUT]), fields[i], roots[COMPONENT], visible);
    }
    mal_gc_unroot(&root);
    return roots[OUT];
}

static MalValue pattern_match(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) nt;
    void *pattern = pattern_this(vm, self);
    if (!pattern) return mal_value_new_undefined();
    MalUrlPatternInput input = {0};
    MalValue value = mal_value_new_undefined();
    if (argc && !pattern_input(vm, args[0], &input)) goto done;
    if (argc >= 2 && !mal_value_is_undefined(args[1]) && !pattern_string(vm, args[1], &input.base)) goto done;
    bool exec = mal_value_is_truthy(mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0));
    void *result = nullptr;
    int match = mal_url_pattern_match(pattern, &input, exec ? &result : nullptr);
    if (match < 0) pattern_error(vm, "URLPattern dictionary input cannot have a separate base URL");
    else if (!exec) value = mal_value_new_boolean(match != 0);
    else if (match == 0) value = mal_value_new_null();
    else {
        value = pattern_result(vm, pattern, result, &input);
        mal_url_pattern_result_free(result);
    }
done:
    pattern_input_free(&input);
    return value;
}

static bool pattern_build(MalVm *vm, MalObject *exports) {
    MalObject *fn = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]);
    MalObject *proto = mal_intrinsic_new_object(vm);
    vm->intrinsics[MAL_INTRINSIC_URL_PATTERN_PROTOTYPE] = mal_value_from_object(proto);
    MalKey ctor_key = mal_intrinsic_string_key(vm, "URLPattern");
    MalNativeFunctionObject *ctor = mal_native_function_object_new_arity(&vm->heap, fn,
        mal_intrinsic_ascii(vm, "URLPattern"), 0, pattern_constructor);
    mal_native_function_object_set_constructor(ctor);
    mal_native_function_object_set_handles_new_target_prototype(ctor);
    MalValue constructor = mal_value_from_native_function_object(ctor);
    MalPropertyDesc exported = mal_intrinsic_data_desc(constructor, MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    mal_object_define_own(exports, ctor_key, &exported);
    mal_intrinsic_define_data(vm, (MalObject *) ctor, "prototype", mal_value_from_object(proto), MAL_PROPERTY_NONE);
    mal_intrinsic_define_data(vm, proto, "constructor", constructor, MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    MalPropertyDesc tag = mal_intrinsic_data_desc(mal_value_from_string(mal_intrinsic_ascii(vm, "URLPattern")), MAL_PROPERTY_CONFIGURABLE);
    mal_object_define_own(proto, mal_key_from_value(vm->intrinsics[MAL_INTRINSIC_SYMBOL_TO_STRING_TAG]), &tag);
    for (int i = MAL_PATTERN_HASH; i <= MAL_PATTERN_FIELDS; i++) {
        const byte *name = i == MAL_PATTERN_FIELDS ? (const byte *) "hasRegExpGroups" : fields[i];
        MalKey key = mal_intrinsic_string_key(vm, name);
        byte display[32];
        snprintf((char *) display, sizeof(display), "get %s", name);
        MalValue slot = mal_value_from_i32(i);
        MalNativeFunctionObject *getter = mal_native_function_object_new_with_slots_arity(&vm->heap, fn,
            mal_string_new_ascii(&vm->heap, display, strlen((const char *) display)), 0, pattern_get, &slot, 1);
        MalPropertyDesc desc = mal_intrinsic_accessor_desc(mal_value_from_native_function_object(getter),
            mal_value_new_undefined(), MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE);
        mal_object_define_own(proto, key, &desc);
    }
    for (int exec = 0; exec <= 1; exec++) {
        const byte *name = exec ? (const byte *) "exec" : (const byte *) "test";
        MalKey key = mal_intrinsic_string_key(vm, name);
        MalValue slot = mal_value_new_boolean(exec != 0);
        MalNativeFunctionObject *method = mal_native_function_object_new_with_slots_arity(&vm->heap, fn,
            mal_intrinsic_ascii(vm, name), 0, pattern_match, &slot, 1);
        MalPropertyDesc desc = mal_intrinsic_data_desc(mal_value_from_native_function_object(method), visible);
        mal_object_define_own(proto, key, &desc);
    }
    mal_gc_register_finalizer(MAL_HEAP_URL_PATTERN_OBJECT, pattern_finalize);
    return true;
}

MAL_WEB_GROUP_DEFINE(url_pattern, MAL_WEB_GROUP_URL_PATTERN, pattern_build)

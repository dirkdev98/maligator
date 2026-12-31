#include "module_data.h"

#include <stdlib.h>

#include "builtin_object.h"
#include "gc.h"
#include "heap_string.h"
#include "map_object.h"
#include "object_ops.h"
#include "set_object.h"
#include "shape.h"
#include "vm.h"
#include "vm_ops.h"

typedef struct MalModuleDataShape {
    MalShape *shape;
    u32 count;
} MalModuleDataShape;

typedef struct MalModuleData {
    MalVm *vm;
    const MalModuleDataImage *image;
    const u8 *next;
    const u8 *end;
    const MalValue *keys;
    const MalValue *values;
    const MalModuleDataShape *shapes;
    u32 key_count;
    u32 value_count;
    u32 shape_count;
    MalValue *references;
    MalValue target;
    const MalValue *inputs;
    u32 reference_count;
    u32 input_count;
    bool broken;
} MalModuleData;

/* The compiler emits six payload bits per ASCII unit, with bit six carrying continuation. */
static u32 mal_module_data_word(MalModuleData *data) {
    u32 value = 0;
    for (unsigned shift = 0; shift < 32 && data->next != data->end; shift += 6) {
        u8 unit = *data->next++;
        if (unit >= 128 || (shift == 30 && unit >= 4)) break;
        value |= (u32) (unit & 63) << shift;
        if (!(unit & 64)) return value;
    }
    data->broken = true;
    return 0;
}

static MalValue mal_module_data_value_at(MalModuleData *data, unsigned depth, bool null_prototype);

static MalValue mal_module_data_value(MalModuleData *data, unsigned depth) {
    return mal_module_data_value_at(data, depth, false);
}
static MalValue mal_module_data_fill_collection(MalModuleData *data, bool map, unsigned depth);

static bool mal_module_data_values(MalModuleData *data, MalValue *values, u32 count, unsigned depth) {
    for (u32 i = 0; i < count; i++) {
        values[i] = mal_module_data_value(data, depth + 1);
        if (data->broken || data->vm->completion.kind == MAL_COMPLETION_THROW) return false;
    }
    return true;
}

static MalValue mal_module_data_array(MalModuleData *data, u32 count, unsigned depth) {
    MalValue local[16];
    MalValue *values = count <= countof(local) ? local : malloc((usize) count * sizeof(*values));
    if (values == nullptr) {
        mal_vm_throw_allocation_error(data->vm);
        return MAL_VALUE_UNDEFINED;
    }
    for (u32 i = 0; i < count; i++) values[i] = MAL_VALUE_UNDEFINED;
    MalRootSpan root;
    mal_gc_root(&root, values, count);
    MalValue answer = MAL_VALUE_UNDEFINED;
    if (mal_module_data_values(data, values, count, depth)) {
        MalObject *prototype = mal_value_to_object(data->vm->intrinsics[MAL_INTRINSIC_ARRAY_PROTOTYPE]);
        answer = mal_value_from_array_object(mal_array_object_new_from_values(&data->vm->heap, prototype, values, count));
    }
    mal_gc_unroot(&root);
    if (values != local) free(values);
    return answer;
}

static MalValue mal_module_data_record(
    MalModuleData *data, MalModuleDataShape record, unsigned depth, bool null_prototype
) {
    MalValue values[MAL_SHAPE_ORDINARY_SLOTS];
    for (u32 i = 0; i < record.count; i++) values[i] = MAL_VALUE_UNDEFINED;
    MalRootSpan root;
    mal_gc_root(&root, values, record.count);
    MalValue answer = MAL_VALUE_UNDEFINED;
    if (mal_module_data_values(data, values, record.count, depth)) {
        MalObject *prototype = null_prototype ? nullptr : mal_value_to_object(data->vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]);
        answer = mal_value_from_ordinary_object(mal_object_new_shaped(
            &data->vm->heap, prototype, record.shape, values, record.count));
    }
    mal_gc_unroot(&root);
    return answer;
}

static MalKey mal_module_data_key(MalModuleData *data, bool indexed) {
    u32 key = mal_module_data_word(data);
    if (indexed) {
        if (key == 1) {
            u32 index = mal_module_data_word(data);
            if (index != UINT32_MAX && !data->broken) return mal_key_index(index);
            data->broken = true;
        }
        if (key & 1) data->broken = true;
        key >>= 1;
    }
    if (key < data->key_count && !data->broken) return mal_key_from_value(data->keys[key]);
    data->broken = true;
    return (MalKey) {0};
}

enum {
    MODULE_DATA_DEFAULT_FLAGS = MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE,
    MODULE_DATA_ASSIGNMENT = 8,
    MODULE_DATA_ACCESSOR = 16,
    MODULE_DATA_EXISTING = 32,
};

static bool mal_module_data_property(
    MalModuleData *data, MalObject *receiver, MalKey key, u32 flags, unsigned depth,
    bool described, MalValue *value
) {
    bool assigned = (flags & MODULE_DATA_ASSIGNMENT) != 0;
    bool accessor = (flags & MODULE_DATA_ACCESSOR) != 0;
    flags &= ~(MODULE_DATA_ASSIGNMENT | MODULE_DATA_ACCESSOR);
    if (flags > MODULE_DATA_DEFAULT_FLAGS || (assigned && (flags != MODULE_DATA_DEFAULT_FLAGS || accessor)) ||
            (accessor && (flags & MAL_PROPERTY_WRITABLE))) {
        data->broken = true;
        return false;
    }
    *value = mal_module_data_value(data, depth + 1);
    if (data->broken || data->vm->completion.kind == MAL_COMPLETION_THROW) return false;
    if (assigned) {
        // Preserve the wrapper's creation path, including inherited setter checks.
        if (mal_object_set(receiver, key, *value)) return true;
    } else if (accessor) {
        MalValue setter = mal_module_data_value(data, depth + 1);
        if (data->broken || data->vm->completion.kind == MAL_COMPLETION_THROW) return false;
        if ((mal_value_is_undefined(*value) || mal_value_is_callable(*value)) &&
                (mal_value_is_undefined(setter) || mal_value_is_callable(setter))) {
            MalRootSpan setter_root;
            mal_gc_root(&setter_root, &setter, 1);
            MalPropertyDesc property = mal_intrinsic_accessor_desc(*value, setter, (MalPropertyFlags) flags);
            MalDefineOwnStatus status = mal_object_define_own_script(receiver, key, &property);
            mal_gc_unroot(&setter_root);
            if (status == MAL_DEFINE_OWN_APPLIED) return true;
        }
    } else {
        MalPropertyDesc property = mal_intrinsic_data_desc(*value, (MalPropertyFlags) flags);
        MalDefineOwnStatus status = described
            ? mal_object_define_own_script(receiver, key, &property)
            : mal_object_define_own(receiver, key, &property);
        if (status == MAL_DEFINE_OWN_APPLIED) return true;
    }
    data->broken = true;
    return false;
}

static MalValue mal_module_data_object(
    MalModuleData *data, u32 count, unsigned depth, bool indexed, bool described, bool null_prototype
) {
    MalValue object = described ? data->target : MAL_VALUE_UNDEFINED;
    if (mal_value_is_undefined(object)) {
        object = mal_value_from_object(null_prototype
            ? mal_object_new(&data->vm->heap, nullptr) : mal_intrinsic_new_object(data->vm));
    } else data->target = MAL_VALUE_UNDEFINED;
    MalValue values[] = {object, MAL_VALUE_UNDEFINED};
    MalRootSpan root;
    mal_gc_root(&root, values, countof(values));
    for (u32 i = 0; i < count; i++) {
        MalKey key = mal_module_data_key(data, indexed);
        u32 flags = described ? mal_module_data_word(data) : MODULE_DATA_DEFAULT_FLAGS;
        if (data->broken || !mal_module_data_property(data, mal_value_to_object(object), key,
                flags, depth, described, &values[1])) break;
    }
    mal_gc_unroot(&root);
    return object;
}

static MalValue mal_module_data_guarded_exports(MalModuleData *data, u32 count, unsigned depth) {
    typedef struct {
        MalKey key;
        u32 flags;
    } Property;
    MalValue object = data->target;
    if (!mal_value_is_object(object)) {
        data->broken = true;
        return MAL_VALUE_UNDEFINED;
    }
    MalObject *receiver = mal_value_to_object(object);
    const bool empty = mal_object_shape(receiver) == mal_shape_root(&data->vm->heap) &&
        mal_object_overflow(receiver) == nullptr;
    Property local[16];
    Property *properties = count <= countof(local) ? local : malloc((usize) count * sizeof(*properties));
    if (properties == nullptr) {
        mal_vm_throw_allocation_error(data->vm);
        return MAL_VALUE_UNDEFINED;
    }
    MalValue answer = MAL_VALUE_UNDEFINED;
    // Check all touched descriptors before publishing anything on an observed object.
    for (u32 i = 0; i < count; i++) {
        MalKey key = mal_module_data_key(data, true);
        u32 flags = mal_module_data_word(data);
        if (data->broken) goto done;
        const bool existing = (flags & MODULE_DATA_EXISTING) != 0;
        bool matches = !existing;
        if (!empty) {
            MalPropertyLookup prior = mal_object_get_own(receiver, key);
            matches = prior.present == existing && (!existing || prior.desc.flags == MODULE_DATA_DEFAULT_FLAGS);
        }
        if (!matches) {
            data->next = data->end;
            answer = MAL_VALUE_FALSE;
            goto done;
        }
        properties[i] = (Property) {.key = key, .flags = flags & ~MODULE_DATA_EXISTING};
    }
    data->target = MAL_VALUE_UNDEFINED;
    MalValue values[] = {object, MAL_VALUE_UNDEFINED};
    MalRootSpan root;
    mal_gc_root(&root, values, countof(values));
    for (u32 i = 0; i < count; i++) {
        Property property = properties[i];
        if (!mal_module_data_property(data, receiver, property.key, property.flags,
                depth, true, &values[1])) break;
    }
    mal_gc_unroot(&root);
    answer = object;

done:
    if (properties != local) free(properties);
    return answer;
}

static MalValue mal_module_data_dictionary(
    MalModuleData *data, u32 count, unsigned depth, bool indexed, bool null_prototype
) {
    if (count <= MAL_SHAPE_ORDINARY_SLOTS || count > (usize) (data->end - data->next) / 3) {
        data->broken = true;
        return MAL_VALUE_UNDEFINED;
    }
    typedef struct {
        MalKey key;
        u32 slot;
    } Fixup;
    MalVm *vm = data->vm;
    MalValue *values = malloc((usize) count * (sizeof *values + sizeof(Fixup)));
    if (values == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return MAL_VALUE_UNDEFINED;
    }
    Fixup *fixups = (Fixup *) (values + count);
    for (u32 i = 0; i < count; i++) values[i] = MAL_VALUE_UNDEFINED;
    MalRootSpan root;
    mal_gc_root(&root, values, (i32) count);
    MalValue result = MAL_VALUE_UNDEFINED;
    for (u32 i = 0; i < count; i++) {
        MalKey key = mal_module_data_key(data, indexed);
        u32 slot = mal_module_data_word(data);
        if (data->broken) goto done;
        fixups[i] = (Fixup) {.key = key, .slot = slot};
        values[i] = mal_module_data_value(data, depth + 1);
        if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
    }
    if (data->broken) goto done;

    // Keep the table unattached until its pointer rows are complete. The raw
    // storage is invisible to the tracer; the input values are rooted separately.
    MalTable *table = mal_table_new();
    if (!mal_table_reserve(table, count)) {
        mal_table_free(table);
        mal_vm_throw_allocation_error(vm);
        goto done;
    }
    for (u32 i = 0; i < count; i++) {
        if (!mal_table_import_data(table, fixups[i].slot, fixups[i].key, values[i])) {
            mal_table_free(table);
            data->broken = true;
            goto done;
        }
    }
    MalObject *prototype = null_prototype ? nullptr : mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]);
    MalObject *object = mal_object_try_new_dictionary(&vm->heap, prototype, table);
    if (object == nullptr) {
        mal_table_free(table);
        mal_vm_throw_allocation_error(vm);
        goto done;
    }
    result = mal_value_from_ordinary_object(object);

done:
    mal_gc_unroot(&root);
    free(values);
    return result;
}

typedef struct MalModuleDataCaptures {
    MalEnv *env;
    u32 count;
} MalModuleDataCaptures;

static bool mal_module_data_capture_header(MalModuleData *data, unsigned depth, MalModuleDataCaptures *captures) {
    if (depth > 64 || data->next == data->end) goto invalid;
    u8 tag = *data->next++;
    if (tag == 'u') return true;
    u32 reference = mal_module_data_word(data);
    if (tag == 'Q') {
        if (data->broken || reference >= data->input_count ||
                !mal_value_is_function_object(data->inputs[reference])) goto invalid;
        captures->env = mal_value_to_function_object(data->inputs[reference])->creation_env;
        return true;
    }
    if (data->broken || reference >= data->reference_count) goto invalid;
    if (tag == 'v') {
        MalValue prior = data->references[reference];
        if (!mal_value_is_heap_type(prior, MAL_HEAP_ENV)) goto invalid;
        captures->env = (MalEnv *) mal_value_to_heap(prior);
        return true;
    }
    if (tag != 'c' || data->references[reference] != MAL_VALUE_EMPTY ||
            data->next == data->end || *data->next++ != 'e') goto invalid;
    u32 count = mal_module_data_word(data);
    if (data->broken || count == 0 || count > INT32_MAX || count > (usize) (data->end - data->next)) goto invalid;
    captures->env = mal_env_new_detached(data->vm, (i32) count, MAL_VALUE_UNDEFINED);
    captures->count = count;
    data->references[reference] = mal_value_from_heap(&captures->env->header);
    return true;

invalid:
    data->broken = true;
    return false;
}

static bool mal_module_data_fill_captures(MalModuleData *data, MalModuleDataCaptures captures, unsigned depth) {
    for (u32 slot = 0; slot < captures.count; slot++) {
        MalValue value;
        if (data->next != data->end && *data->next == 'E') {
            data->next++;
            MalModuleDataCaptures nested = {0};
            if (!mal_module_data_capture_header(data, depth + 1, &nested)) return false;
            if (nested.env == nullptr) {
                data->broken = true;
                return false;
            }
            if (!mal_module_data_fill_captures(data, nested, depth + 1)) return false;
            value = mal_value_from_heap(&nested.env->header);
        } else if (data->next != data->end && *data->next == 'h') {
            data->next++;
            value = MAL_VALUE_EMPTY;
        } else {
            value = mal_module_data_value(data, depth + 1);
        }
        if (data->broken || data->vm->completion.kind == MAL_COMPLETION_THROW) return false;
        mal_vm_replace_capture(captures.env, (i32) slot, value);
        mal_gc_card(&captures.env->header, value);
    }
    return true;
}

static MalValue mal_module_data_closure(MalModuleData *data, unsigned depth, MalValue *early) {
    u32 index = mal_module_data_word(data);
    const MalModuleDataImage *image = data->image;
    if (data->broken || image == nullptr || image->closure == nullptr || index >= image->reference_count) {
        data->broken = true;
        return MAL_VALUE_UNDEFINED;
    }
    MalModuleDataCaptures captures = {0};
    if (!mal_module_data_capture_header(data, depth + 1, &captures)) return MAL_VALUE_UNDEFINED;
    if (early == nullptr && !mal_module_data_fill_captures(data, captures, depth + 1)) return MAL_VALUE_UNDEFINED;
    MalValue closure = image->closure(data->vm, image, index, captures.env);
    if (early != nullptr && data->vm->completion.kind != MAL_COMPLETION_THROW) {
        *early = closure;
        if (!mal_module_data_fill_captures(data, captures, depth + 1)) return MAL_VALUE_UNDEFINED;
    }
    return closure;
}

static MalValue mal_module_data_value_at(MalModuleData *data, unsigned depth, bool null_prototype) {
    if (!data->broken && depth <= 64 && data->next != data->end) {
        u8 tag = *data->next++;
        switch (tag) {
        case 'N':
            if (data->next != data->end && strchr("rkopjD", *data->next) != nullptr && *data->next != 0)
                return mal_module_data_value_at(data, depth + 1, true);
            break;
        case 'n': return MAL_VALUE_NULL;
        case 'u': return MAL_VALUE_UNDEFINED;
        case 'i': {
            u32 encoded = mal_module_data_word(data);
            if (!data->broken) return mal_value_from_i32((i32) ((encoded >> 1) ^ -(encoded & 1u)));
            break;
        }
        case 'd': {
            u64 low = mal_module_data_word(data);
            u64 high = mal_module_data_word(data);
            MalValue bits = (high << 32) | low;
            if (!data->broken && mal_value_is_f64(bits))
                return mal_value_from_f64_convert_nan(mal_value_to_f64(bits));
            break;
        }
        case 'x': {
            u32 index = mal_module_data_word(data);
            if (!data->broken && index < data->input_count) return data->inputs[index];
            break;
        }
        case 'X': {
            const u32 index = mal_module_data_word(data);
            const MalKey key = mal_module_data_key(data, true);
            if (data->broken || index >= data->input_count ||
                    !mal_value_is_heap_type(data->inputs[index], MAL_HEAP_OBJECT)) break;
            const MalObject *source = mal_value_to_object(data->inputs[index]);
            MalPropertyLookup member = mal_object_get_own(source, key);
            if (member.present && member.desc.flags == MODULE_DATA_DEFAULT_FLAGS) return member.desc.value;
            break;
        }
        case 'c': {
            u32 index = mal_module_data_word(data);
            if (data->broken || index >= data->reference_count || data->references[index] != MAL_VALUE_EMPTY) break;
            if (data->next != data->end && *data->next == 'G') {
                data->next++;
                return mal_module_data_closure(data, depth + 1, &data->references[index]);
            }
            bool has_exports = depth == 0 && !mal_value_is_undefined(data->target) && data->next != data->end;
            bool guarded = has_exports && *data->next == 'P';
            if (has_exports && (guarded || *data->next == 'D')) data->references[index] = data->target;
            MalValue value = mal_module_data_value(data, depth + 1);
            if (guarded && value == MAL_VALUE_FALSE) return value;
            if (data->broken || !mal_value_is_object(value)) break;
            data->references[index] = value;
            return value;
        }
        case 'v': {
            u32 index = mal_module_data_word(data);
            if (!data->broken && index < data->reference_count) {
                MalValue prior = data->references[index];
                if (prior != MAL_VALUE_EMPTY && !mal_value_is_heap_type(prior, MAL_HEAP_ENV)) return prior;
            }
            break;
        }
        case 'F': return mal_module_data_closure(data, depth, nullptr);
        case 'M': return mal_module_data_fill_collection(data, true, depth);
        case 'S': return mal_module_data_fill_collection(data, false, depth);
        case 't': return MAL_VALUE_TRUE;
        case 'f': return MAL_VALUE_FALSE;
        case 's': {
            u32 index = mal_module_data_word(data);
            if (!data->broken && index < data->value_count) return data->values[index];
            break;
        }
        case 'r': {
            u32 index = mal_module_data_word(data);
            if (!data->broken && index < data->shape_count)
                return mal_module_data_record(data, data->shapes[index], depth, null_prototype);
            break;
        }
        case 'k':
        case 'p':
            return mal_module_data_dictionary(data, mal_module_data_word(data), depth, tag == 'k', null_prototype);
        case 'a':
        case 'j':
        case 'D':
        case 'P':
        case 'o': {
            u32 count = mal_module_data_word(data);
            if (data->broken || (usize) count > (usize) (data->end - data->next)) break;
            if (tag == 'P') return mal_module_data_guarded_exports(data, count, depth);
            return tag == 'a' ? mal_module_data_array(data, count, depth) :
                mal_module_data_object(data, count, depth, tag == 'j' || tag == 'D', tag == 'D', null_prototype);
        }
        }
    }
    data->broken = true;
    return MAL_VALUE_UNDEFINED;
}

static void mal_module_data_strings(MalModuleData *data, MalValue *cells, u32 count, bool keys) {
    for (u32 i = 0; i < count; i++) {
        u32 length = mal_module_data_word(data);
        if (data->broken || (usize) length > (usize) (data->end - data->next)) {
            data->broken = true;
            return;
        }
        MalString *string = mal_string_new_ascii(&data->vm->heap, (const byte *) data->next, length);
        data->next += length;
        cells[i] = mal_value_from_string(string);
        if (keys) cells[i] = mal_value_from_string(mal_property_atomize_string(data->vm, string));
    }
}

static void mal_module_data_shapes(MalModuleData *data, MalModuleDataShape *shapes) {
    for (u32 i = 0; i < data->shape_count; i++) {
        MalString *keys[MAL_SHAPE_ORDINARY_SLOTS];
        u32 count = mal_module_data_word(data);
        if (count == 0 || count > countof(keys)) {
            data->broken = true;
            return;
        }
        for (u32 j = 0; j < count; j++) {
            u32 index = mal_module_data_word(data);
            if (data->broken || index >= data->key_count) {
                data->broken = true;
                return;
            }
            keys[j] = mal_value_to_string(data->keys[index]);
        }
        shapes[i] = (MalModuleDataShape) {
            .shape = mal_shape_from_string_keys(&data->vm->heap, keys, count), .count = count,
        };
    }
}

typedef enum MalModuleDataTarget {
    MAL_MODULE_DATA_VALUE,
    MAL_MODULE_DATA_SET,
    MAL_MODULE_DATA_MAP,
} MalModuleDataTarget;

static MalValue mal_module_data_fill_collection(MalModuleData *data, bool map, unsigned depth) {
    if (data->broken || data->next == data->end || *data->next++ != 'a') {
        data->broken = true;
        return MAL_VALUE_UNDEFINED;
    }
    u32 count = mal_module_data_word(data);
    if (data->broken || (usize) count > (usize) (data->end - data->next)) {
        data->broken = true;
        return MAL_VALUE_UNDEFINED;
    }
    MalVm *vm = data->vm;
    MalObject *prototype = mal_value_to_object(vm->intrinsics[
        map ? MAL_INTRINSIC_MAP_PROTOTYPE : MAL_INTRINSIC_SET_PROTOTYPE]);
    MalValue roots[3] = {MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (map) {
        roots[0] = mal_value_from_map_object(mal_map_object_new_with_hint(&vm->heap, prototype, count));
    } else {
        roots[0] = mal_value_from_set_object(mal_set_object_new(&vm->heap, prototype));
        (void) mal_set_object_reserve(mal_value_to_set_object(roots[0]), count);
    }
    for (u32 row = 0; row < count; row++) {
        if (map && (data->next == data->end || *data->next++ != 'a' || mal_module_data_word(data) != 2)) {
            data->broken = true;
            break;
        }
        if (!mal_module_data_values(data, roots + 1, map ? 2 : 1, depth)) break;
        if (map) {
            mal_map_object_set(mal_value_to_map_object(roots[0]), roots[1], roots[2]);
        } else {
            mal_set_object_add(mal_value_to_set_object(roots[0]), roots[1]);
        }
    }
    mal_gc_unroot(&root);
    return roots[0];
}

static MalValue mal_module_data_read(
    MalVm *vm, const u8 *bytes, usize length, MalValue owner,
    const MalValue *inputs, u32 input_count, MalModuleDataTarget target,
    const MalModuleDataImage *image
) {
    if (bytes == nullptr || length == 0 || bytes[0] != '2') goto invalid;

    MalModuleData data = {
        .vm = vm, .image = image, .next = bytes + 1, .end = bytes + length,
        .target = image != nullptr && image->kind == MAL_MODULE_IMAGE_INITIALIZE_EXPORTS
            ? owner : MAL_VALUE_UNDEFINED,
        .inputs = inputs, .input_count = input_count,
    };
    data.key_count = mal_module_data_word(&data);
    data.value_count = mal_module_data_word(&data);
    data.shape_count = mal_module_data_word(&data);
    data.reference_count = mal_module_data_word(&data);
    usize strings = (usize) data.key_count + data.value_count;
    usize words = strings + data.reference_count;
    if (data.broken || words >= INT32_MAX ||
        words + data.shape_count > (usize) (data.end - data.next)) goto invalid;

    MalValue local_cells[64];
    MalModuleDataShape local_shapes[16];
    MalValue *cells = words < countof(local_cells) ? local_cells : malloc((words + 1) * sizeof(*cells));
    MalModuleDataShape *shapes = data.shape_count <= countof(local_shapes) ? local_shapes :
        malloc((usize) data.shape_count * sizeof(*shapes));
    if (cells == nullptr || shapes == nullptr) {
        if (cells != local_cells) free(cells);
        if (shapes != local_shapes) free(shapes);
        mal_vm_throw_allocation_error(vm);
        return MAL_VALUE_UNDEFINED;
    }

    cells[0] = owner;
    for (usize i = 1; i <= strings; i++) cells[i] = MAL_VALUE_UNDEFINED;
    for (usize i = strings + 1; i <= words; i++) cells[i] = MAL_VALUE_EMPTY;
    MalRootSpan root;
    mal_gc_root(&root, cells, (i32) words + 1);
    data.keys = cells + 1;
    data.values = cells + 1 + data.key_count;
    data.references = cells + 1 + strings;
    data.shapes = shapes;
    mal_module_data_strings(&data, cells + 1, data.key_count, true);
    if (!data.broken) mal_module_data_strings(&data, cells + 1 + data.key_count, data.value_count, false);
    if (!data.broken) mal_module_data_shapes(&data, shapes);
    MalValue answer = target == MAL_MODULE_DATA_VALUE ? mal_module_data_value(&data, 0) :
        mal_module_data_fill_collection(&data, target == MAL_MODULE_DATA_MAP, 0);
    mal_gc_unroot(&root);
    if (shapes != local_shapes) free(shapes);
    if (cells != local_cells) free(cells);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;
    if (!data.broken && data.next == data.end) return answer;

invalid:
    mal_vm_throw_error(vm, MAL_INTRINSIC_SYNTAX_ERROR_PROTOTYPE, "Invalid prepared module data");
    return MAL_VALUE_UNDEFINED;
}



static MalValue mal_module_data_string(MalVm *vm, MalValue source, const MalValue *inputs,
    u32 input_count, MalModuleDataTarget target) {
    MalString *text = mal_value_is_string(source) ? mal_value_to_string(source) : nullptr;
    return mal_module_data_read(vm, text == nullptr ? nullptr : mal_string_contiguous_latin1(text),
        text == nullptr ? 0 : mal_string_length(text), source, inputs, input_count, target, nullptr);
}

MalValue mal_module_data_materialize(
    MalVm *vm, MalValue source, const MalValue *inputs, u32 input_count
) {
    return mal_module_data_string(vm, source, inputs, input_count, MAL_MODULE_DATA_VALUE);
}

MalValue mal_module_data_image(MalVm *vm, const MalModuleDataImage *image,
    MalValue target, const MalValue *inputs, u32 input_count
) {
    return mal_module_data_read(vm, image->bytes, image->length,
        target, inputs, input_count, MAL_MODULE_DATA_VALUE, image);
}

bool mal_module_data_select_exports(const MalModuleDataImage *image, i32 index, MalModuleDataImage *result) {
    if (image->bytes == nullptr || image->length == 0 || index < 0) return false;
    if (image->kind != MAL_MODULE_IMAGE_EXPORT_REGIONS || image->bytes[0] != '2') return false;
    MalModuleData data = {.next = image->bytes + 1, .end = image->bytes + image->length};
    const u32 regions = mal_module_data_word(&data);
    if (data.broken || (u32) index >= regions) return false;
    u32 reference = 0;
    for (u32 region = 0; region <= (u32) index; region++) {
        const u32 bytes = mal_module_data_word(&data);
        const u32 references = mal_module_data_word(&data);
        if (data.broken || bytes == 0 || bytes > (usize) (data.end - data.next) ||
                references > image->reference_count - reference) return false;
        if (region == (u32) index) {
            *result = *image;
            result->bytes = data.next;
            result->length = bytes;
            result->reference_start = reference;
            result->reference_count = references;
            return true;
        }
        data.next += bytes;
        reference += references;
    }
    return false;
}

static bool mal_module_data_guards(MalVm *vm, MalModuleDataImage *image, const MalValue *inputs, u32 input_count) {
    if (image->length == 0 || image->bytes[0] != 'B') return true;
    MalModuleData data = {.next = image->bytes + 1, .end = image->bytes + image->length};
    const u32 count = mal_module_data_word(&data);
    if (data.broken || count > 16) return false;
    for (u32 guard = 0; guard < count; guard++) {
        const u32 input = mal_module_data_word(&data);
        const u32 capture = mal_module_data_word(&data);
        if (data.broken || input >= input_count || !mal_value_is_function_object(inputs[input])) return false;
        const MalEnv *env = mal_value_to_function_object(inputs[input])->creation_env;
        if (env == nullptr || capture >= (u32) env->slot_count ||
                !mal_builtin_object_define_property_matches(vm, mal_env_slot_load(env, (i32) capture))) return false;
    }
    image->bytes = data.next;
    image->length = (usize) (data.end - data.next);
    return image->length > 0;
}

bool mal_module_data_try_exports(MalVm *vm, const MalModuleDataImage *image,
    MalValue target, const MalValue *inputs, u32 input_count) {
    if (!mal_value_is_object(target)) return false;
    MalObject *object = mal_value_to_object(target);
    MalObject *prototype = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]);
    // The publication keeps the original object, whose identity can already be visible.
    if (object->header.type != MAL_HEAP_OBJECT || !object->extensible ||
            mal_object_prototype(object) != prototype) return false;
    if (image->kind != MAL_MODULE_IMAGE_EXPORT_REGIONS &&
            (mal_object_shape(object) != mal_shape_root(&vm->heap) ||
             mal_object_overflow(object) != nullptr)) return false;
    MalModuleDataImage named = *image;
    if (!mal_module_data_guards(vm, &named, inputs, input_count)) return false;
    named.kind = MAL_MODULE_IMAGE_INITIALIZE_EXPORTS;
    return mal_module_data_image(vm, &named, target, inputs, input_count) != MAL_VALUE_FALSE;
}

MalValue mal_module_data_collection(MalVm *vm, MalValue source, bool map) {
    return mal_module_data_string(vm, source, nullptr, 0, map ? MAL_MODULE_DATA_MAP : MAL_MODULE_DATA_SET);
}

#include "module_data.h"

#include <stdlib.h>

#include "gc.h"
#include "heap_string.h"
#include "map_object.h"
#include "object_ops.h"
#include "set_object.h"
#include "shape.h"
#include "vm.h"

typedef struct MalModuleDataShape {
    MalShape *shape;
    u32 count;
} MalModuleDataShape;

typedef struct MalModuleData {
    MalVm *vm;
    const u8 *next;
    const u8 *end;
    const MalValue *keys;
    const MalValue *values;
    const MalModuleDataShape *shapes;
    u32 key_count;
    u32 value_count;
    u32 shape_count;
    MalValue *references;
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

static MalValue mal_module_data_value(MalModuleData *data, unsigned depth);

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

static MalValue mal_module_data_record(MalModuleData *data, MalModuleDataShape record, unsigned depth) {
    MalValue values[MAL_SHAPE_ORDINARY_SLOTS];
    for (u32 i = 0; i < record.count; i++) values[i] = MAL_VALUE_UNDEFINED;
    MalRootSpan root;
    mal_gc_root(&root, values, record.count);
    MalValue answer = MAL_VALUE_UNDEFINED;
    if (mal_module_data_values(data, values, record.count, depth)) {
        MalObject *prototype = mal_value_to_object(data->vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]);
        answer = mal_value_from_ordinary_object(mal_object_new_shaped(
            &data->vm->heap, prototype, record.shape, values, record.count));
    }
    mal_gc_unroot(&root);
    return answer;
}

static MalValue mal_module_data_object(MalModuleData *data, u32 count, unsigned depth) {
    MalValue values[] = {mal_value_from_object(mal_intrinsic_new_object(data->vm)), MAL_VALUE_UNDEFINED};
    MalRootSpan root;
    mal_gc_root(&root, values, countof(values));
    for (u32 i = 0; i < count; i++) {
        u32 index = mal_module_data_word(data);
        if (index >= data->key_count) data->broken = true;
        if (data->broken) break;
        values[1] = mal_module_data_value(data, depth + 1);
        if (data->broken || data->vm->completion.kind == MAL_COMPLETION_THROW) break;
        MalPropertyDesc property = mal_intrinsic_data_desc(values[1],
            MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE);
        mal_object_define_own(mal_value_to_object(values[0]), mal_key_from_value(data->keys[index]), &property);
    }
    mal_gc_unroot(&root);
    return values[0];
}

static MalValue mal_module_data_value(MalModuleData *data, unsigned depth) {
    if (!data->broken && depth <= 64 && data->next != data->end) {
        u8 tag = *data->next++;
        switch (tag) {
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
        case 'c': {
            u32 index = mal_module_data_word(data);
            if (data->broken || index >= data->reference_count || data->references[index] != MAL_VALUE_EMPTY) break;
            MalValue value = mal_module_data_value(data, depth + 1);
            if (data->broken || !mal_value_is_object(value)) break;
            data->references[index] = value;
            return value;
        }
        case 'v': {
            u32 index = mal_module_data_word(data);
            if (!data->broken && index < data->reference_count && data->references[index] != MAL_VALUE_EMPTY)
                return data->references[index];
            break;
        }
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
                return mal_module_data_record(data, data->shapes[index], depth);
            break;
        }
        case 'a':
        case 'o': {
            u32 count = mal_module_data_word(data);
            if (data->broken || (usize) count > (usize) (data->end - data->next)) break;
            return tag == 'a' ? mal_module_data_array(data, count, depth) :
                mal_module_data_object(data, count, depth);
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

static MalValue mal_module_data_fill_collection(MalModuleData *data, bool map) {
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
        if (!mal_module_data_values(data, roots + 1, map ? 2 : 1, 0)) break;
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
    MalVm *vm, MalValue source, const MalValue *inputs, u32 input_count, MalModuleDataTarget target
) {
    if (!mal_value_is_string(source)) goto invalid;
    MalString *text = mal_value_to_string(source);
    const u8 *bytes = mal_string_contiguous_latin1(text);
    usize length = mal_string_length(text);
    if (bytes == nullptr || length == 0 || bytes[0] != '2') goto invalid;

    MalModuleData data = {
        .vm = vm, .next = bytes + 1, .end = bytes + length,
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

    cells[0] = source;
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
        mal_module_data_fill_collection(&data, target == MAL_MODULE_DATA_MAP);
    mal_gc_unroot(&root);
    if (shapes != local_shapes) free(shapes);
    if (cells != local_cells) free(cells);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;
    if (!data.broken && data.next == data.end) return answer;

invalid:
    mal_vm_throw_error(vm, MAL_INTRINSIC_SYNTAX_ERROR_PROTOTYPE, "Invalid prepared module data");
    return MAL_VALUE_UNDEFINED;
}



MalValue mal_module_data_materialize(
    MalVm *vm, MalValue source, const MalValue *inputs, u32 input_count
) {
    return mal_module_data_read(vm, source, inputs, input_count, MAL_MODULE_DATA_VALUE);
}

MalValue mal_module_data_collection(MalVm *vm, MalValue source, bool map) {
    return mal_module_data_read(vm, source, nullptr, 0, map ? MAL_MODULE_DATA_MAP : MAL_MODULE_DATA_SET);
}

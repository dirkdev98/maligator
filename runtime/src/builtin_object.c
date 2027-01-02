#include "builtin_members.h"
#include "builtin_object.h"

#include <stdlib.h>

#include "array_object.h"
#include "ascii.h"
#include "builtin_error.h"
#include "builtin_reflect.h"
#include "arguments_object.h"
#include "builtin_iterator.h"
#include "checked_size.h"
#include "error_text.h"
#include "heap_string.h"
#include "heap_symbol.h"
#include "module_namespace_object.h"
#include "primitive_wrapper_object.h"
#include "primordials.h"
#include "property_iter.h"
#include "proxy_object.h"
#include "rooted_collection.h"
#include "typed_array_object.h"
#include "value_ops.h"
#include "vm.h"
#include "vm_ops.h"

static MalValue mal_builtin_object_arg(const MalValue *args, i32 arg_count, i32 index) {
    return index < arg_count ? args[index] : mal_value_new_undefined();
}

static MalObject *mal_builtin_object_receiver_holder(MalVm *vm, MalValue this_value);

static bool mal_builtin_object_descriptor_prototype_is_empty(
    MalVm *vm, const MalObject *object
) {
    // None of the descriptor fields are installed on the original Object.prototype.
    const MalObject *prototype = mal_object_prototype(object);
    return prototype == nullptr || (mal_vm_watched_objects_intact(vm) &&
        prototype == mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]));
}

static bool mal_builtin_object_descriptor_field(
    MalVm *vm, MalValue descriptor, const byte *name, bool *present_out, MalValue *value_out) {
    if (mal_value_is_heap_type(descriptor, MAL_HEAP_OBJECT)) {
        const MalObject *object = mal_value_to_object(descriptor);
        // An earlier field getter can change either the prototype or its properties.
        if (!mal_object_is_process_environment(object) &&
            mal_builtin_object_descriptor_prototype_is_empty(vm, object)) {
            MalPropertyLookup own = mal_object_get_own_static(vm, object, name);
            *present_out = own.present;
            if (!own.present) return true;
            if (!(own.desc.flags & MAL_PROPERTY_ACCESSOR)) {
                *value_out = own.desc.value;
                return true;
            }
            return mal_vm_get_property(vm, descriptor, mal_intrinsic_static_string_key(vm, name), value_out);
        }
    }
    MalKey key = mal_intrinsic_static_string_key(vm, name);
    bool present = mal_vm_has_property(vm, descriptor, key);
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        return false;
    }
    *present_out = present;
    return !present || mal_vm_get_property(vm, descriptor, key, value_out);
}

typedef enum MalDescriptorField {
    MAL_DESCRIPTOR_ENUMERABLE,
    MAL_DESCRIPTOR_CONFIGURABLE,
    MAL_DESCRIPTOR_VALUE,
    MAL_DESCRIPTOR_WRITABLE,
    MAL_DESCRIPTOR_GET,
    MAL_DESCRIPTOR_SET,
    MAL_DESCRIPTOR_FIELD_COUNT,
} MalDescriptorField;

static MalDescriptorField mal_builtin_object_descriptor_name(MalValue key) {
    if (!mal_value_is_string(key)) return MAL_DESCRIPTOR_FIELD_COUNT;
    const MalString *name = mal_value_to_string(key);
    switch (name->length) {
    case 3:
        if (mal_string_equals_ascii(name, "get")) return MAL_DESCRIPTOR_GET;
        if (mal_string_equals_ascii(name, "set")) return MAL_DESCRIPTOR_SET;
        break;
    case 5:
        if (mal_string_equals_ascii(name, "value")) return MAL_DESCRIPTOR_VALUE;
        break;
    case 8:
        if (mal_string_equals_ascii(name, "writable")) return MAL_DESCRIPTOR_WRITABLE;
        break;
    case 10:
        if (mal_string_equals_ascii(name, "enumerable")) return MAL_DESCRIPTOR_ENUMERABLE;
        break;
    case 12:
        if (mal_string_equals_ascii(name, "configurable")) return MAL_DESCRIPTOR_CONFIGURABLE;
        break;
    }
    return MAL_DESCRIPTOR_FIELD_COUNT;
}

static bool mal_builtin_object_valid_descriptor_accessor(MalValue value) {
    return mal_value_is_undefined(value) || mal_value_is_callable(value);
}

/* A shape and the prototype guard can prove that all six queries are own data or
 * absent. Their order then has no effect, so one shape scan answers them together.
 * The ordered parser handles accessors, inherited fields and diagnostics. */
static bool mal_builtin_object_parse_shaped_descriptor(
    MalVm *vm, MalValue descriptor, MalPropertyDescriptorParse *out
) {
    if (!mal_value_is_heap_type(descriptor, MAL_HEAP_OBJECT)) return false;
    const MalObject *object = mal_value_to_object(descriptor);
    const MalShape *shape = mal_object_shape(object);
    if (shape->inline_count > MAL_DESCRIPTOR_FIELD_COUNT ||
            mal_object_has_public_overflow(object) ||
            !mal_builtin_object_descriptor_prototype_is_empty(vm, object)) return false;

    // The layout of a descriptor that came from the runtime tells its names.
    static const MalDescriptorField made_data[] = {
        MAL_DESCRIPTOR_VALUE, MAL_DESCRIPTOR_WRITABLE,
        MAL_DESCRIPTOR_ENUMERABLE, MAL_DESCRIPTOR_CONFIGURABLE,
    };
    const bool made = shape == vm->data_descriptor_shape;
    MalValue fields[MAL_DESCRIPTOR_FIELD_COUNT];
    u32 present = 0;
    for (u32 index = 0; index < shape->inline_count; index++) {
        const MalShapeProp *property = &shape->props[index];
        MalDescriptorField field = made ? made_data[index]
            : mal_builtin_object_descriptor_name(property->key);
        if (field == MAL_DESCRIPTOR_FIELD_COUNT) continue;
        if (property->attrs & MAL_PROPERTY_ACCESSOR) return false;
        MalValue value = mal_object_field_load_shaped(object, property->slot);
#if !MAL_REALMS
        if (value == MAL_VALUE_LAZY_ARRAY) return false;
#endif
        fields[field] = value;
        present |= 1u << field;
    }

    bool has_get = present & (1u << MAL_DESCRIPTOR_GET);
    bool has_set = present & (1u << MAL_DESCRIPTOR_SET);
    bool has_value = present & (1u << MAL_DESCRIPTOR_VALUE);
    bool has_writable = present & (1u << MAL_DESCRIPTOR_WRITABLE);
    bool has_enumerable = present & (1u << MAL_DESCRIPTOR_ENUMERABLE);
    bool has_configurable = present & (1u << MAL_DESCRIPTOR_CONFIGURABLE);
    if ((has_get || has_set) && (has_value || has_writable)) return false;
    MalValue getter = has_get ? fields[MAL_DESCRIPTOR_GET] : MAL_VALUE_UNDEFINED;
    MalValue setter = has_set ? fields[MAL_DESCRIPTOR_SET] : MAL_VALUE_UNDEFINED;
    if (!mal_builtin_object_valid_descriptor_accessor(getter) ||
            !mal_builtin_object_valid_descriptor_accessor(setter)) return false;

    MalPropertyFlags flags = has_get || has_set ? MAL_PROPERTY_ACCESSOR : MAL_PROPERTY_NONE;
    if (has_writable && mal_value_is_truthy(fields[MAL_DESCRIPTOR_WRITABLE]))
        flags |= MAL_PROPERTY_WRITABLE;
    if (has_enumerable && mal_value_is_truthy(fields[MAL_DESCRIPTOR_ENUMERABLE]))
        flags |= MAL_PROPERTY_ENUMERABLE;
    if (has_configurable && mal_value_is_truthy(fields[MAL_DESCRIPTOR_CONFIGURABLE]))
        flags |= MAL_PROPERTY_CONFIGURABLE;
    *out = (MalPropertyDescriptorParse) {
        .has_value = has_value, .has_writable = has_writable,
        .has_get = has_get, .has_set = has_set,
        .has_enumerable = has_enumerable, .has_configurable = has_configurable,
        .desc = {
            .flags = flags,
            .value = has_value ? fields[MAL_DESCRIPTOR_VALUE] : MAL_VALUE_UNDEFINED,
            .getter = getter,
            .setter = setter,
        },
    };
    return true;
}

bool mal_builtin_object_to_property_descriptor(
    MalVm *vm, MalValue descriptor, MalPropertyDescriptorParse *out) {
    if (!mal_value_is_object(descriptor)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Property description must be an object");
        return false;
    }

    if (mal_builtin_object_parse_shaped_descriptor(vm, descriptor, out)) return true;

    *out = (MalPropertyDescriptorParse) {
        .desc = mal_intrinsic_data_desc(mal_value_new_undefined(), MAL_PROPERTY_NONE),
    };
    MalValue roots[5] = {
        descriptor,
        mal_value_new_undefined(),
        mal_value_new_undefined(),
        mal_value_new_undefined(),
        mal_value_new_undefined(),
    };
    MalRootSpan roots_span;
    mal_gc_root(&roots_span, roots, 5);

    bool ok = false;
    if (!mal_builtin_object_descriptor_field(
            vm, roots[0], "enumerable", &out->has_enumerable, &roots[1])) {
        goto done;
    }
    if (out->has_enumerable && mal_value_is_truthy(roots[1])) {
        out->desc.flags |= MAL_PROPERTY_ENUMERABLE;
    }
    if (!mal_builtin_object_descriptor_field(
            vm, roots[0], "configurable", &out->has_configurable, &roots[1])) {
        goto done;
    }
    if (out->has_configurable && mal_value_is_truthy(roots[1])) {
        out->desc.flags |= MAL_PROPERTY_CONFIGURABLE;
    }
    if (!mal_builtin_object_descriptor_field(
            vm, roots[0], "value", &out->has_value, &roots[2])) {
        goto done;
    }
    if (!mal_builtin_object_descriptor_field(
            vm, roots[0], "writable", &out->has_writable, &roots[1])) {
        goto done;
    }
    if (out->has_writable && mal_value_is_truthy(roots[1])) {
        out->desc.flags |= MAL_PROPERTY_WRITABLE;
    }
    if (!mal_builtin_object_descriptor_field(
            vm, roots[0], "get", &out->has_get, &roots[3])) {
        goto done;
    }
    if (out->has_get && !mal_builtin_object_valid_descriptor_accessor(roots[3])) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Getter must be a function");
        goto done;
    }
    if (!mal_builtin_object_descriptor_field(
            vm, roots[0], "set", &out->has_set, &roots[4])) {
        goto done;
    }
    if (out->has_set && !mal_builtin_object_valid_descriptor_accessor(roots[4])) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Setter must be a function");
        goto done;
    }
    if ((out->has_value || out->has_writable) && (out->has_get || out->has_set)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Property descriptors must not mix data and accessor fields");
        goto done;
    }

    out->desc.value = roots[2];
    out->desc.getter = roots[3];
    out->desc.setter = roots[4];
    if (out->has_get || out->has_set) {
        out->desc.flags |= MAL_PROPERTY_ACCESSOR;
    }
    ok = true;

done:
    mal_gc_unroot(&roots_span);
    return ok;
}

static MalDefineOwnStatus mal_builtin_object_try_define_parsed_impl(
    MalVm *vm, MalObject *target, MalKey key,
    const MalPropertyDescriptorParse *parsed, MalPropertyLookup existing) {
    MalPropertyDescriptorParse parse = *parsed;
    MalArgumentsObject *mapped_arguments = nullptr;
    i32 mapped_slot = -1;
    if (mal_object_is_arguments(target)) {
        mapped_arguments = (MalArgumentsObject *) target;
        mapped_slot = mal_arguments_object_mapped_slot(mapped_arguments, key);
        if (mapped_slot >= 0) {
            if (!parse.has_value && parse.has_writable &&
                !(parse.desc.flags & MAL_PROPERTY_WRITABLE)) {
                parse.has_value = true;
                parse.desc.value = mal_arguments_object_read_parameter(mapped_arguments, mapped_slot);
            }
        }
    }
    // String exotic [[DefineOwnProperty]]: an index/length own property is not
    // in the table. It is non-configurable (and non-writable), so the only
    // permitted redefinition is one compatible with the current exotic
    // descriptor (IsCompatiblePropertyDescriptor with extensible=false). A
    // compatible request is a no-op; an incompatible one is rejected.
    MalPropertyDesc string_exotic;
    if (mal_primitive_wrapper_string_exotic_own(&vm->heap, target, key, &string_exotic)) {
        bool current_enumerable = (string_exotic.flags & MAL_PROPERTY_ENUMERABLE) != 0;
        if (parse.has_configurable && (parse.desc.flags & MAL_PROPERTY_CONFIGURABLE)) {
            return MAL_DEFINE_OWN_REJECTED;
        }
        if (parse.has_enumerable && ((parse.desc.flags & MAL_PROPERTY_ENUMERABLE) != 0) != current_enumerable) {
            return MAL_DEFINE_OWN_REJECTED;
        }
        // The current descriptor is a non-writable data property: an accessor
        // request, a writable upgrade, or a different value is incompatible.
        if (parse.has_get || parse.has_set) {
            return MAL_DEFINE_OWN_REJECTED;
        }
        if (parse.has_writable && (parse.desc.flags & MAL_PROPERTY_WRITABLE)) {
            return MAL_DEFINE_OWN_REJECTED;
        }
        if (parse.has_value &&
            !mal_value_is_truthy(mal_ops_strict_equal(parse.desc.value, string_exotic.value))) {
            return MAL_DEFINE_OWN_REJECTED;
        }
        return MAL_DEFINE_OWN_APPLIED;
    }

    if (target->header.type == MAL_HEAP_ARRAY_OBJECT && mal_array_key_is_length(key)) {
        // ArraySetLength (10.4.2.4): length lives in the array header, not the
        // property table. It is non-configurable, non-enumerable, and its
        // writability downgrade is one-way.
        MalArrayObject *array = (MalArrayObject *) target;

        // A new value is validated first: ToUint32 must round-trip ToNumber (a
        // fractional, negative, NaN or >= 2^32 length is a RangeError); ToNumber
        // runs the value's user coercion and may throw.
        u32 new_length = 0;
        if (parse.has_value) {
            f64 uint32_number;
            if (!mal_vm_to_number(vm, parse.desc.value, &uint32_number)) {
                return MAL_DEFINE_OWN_REJECTED;
            }
            new_length = mal_ops_number_to_uint32(uint32_number);
            f64 number_length;
            if (!mal_vm_to_number(vm, parse.desc.value, &number_length)) {
                return MAL_DEFINE_OWN_REJECTED;
            }
            if ((f64) new_length != number_length) {
                mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Invalid array length");
                return MAL_DEFINE_OWN_REJECTED;
            }
        }

        bool upgrades_writable = !array->length_writable && !array->length_shown_writable &&
            parse.has_writable && (parse.desc.flags & MAL_PROPERTY_WRITABLE);
        if (parse.has_get || parse.has_set ||
            (parse.has_enumerable && (parse.desc.flags & MAL_PROPERTY_ENUMERABLE)) ||
            (parse.has_configurable && (parse.desc.flags & MAL_PROPERTY_CONFIGURABLE)) ||
            upgrades_writable) {
            return MAL_DEFINE_OWN_REJECTED;
        }

        if (parse.has_value) {
            // A non-writable length only accepts its current value.
            if (!array->length_writable && new_length != mal_array_object_length(array)) {
                return MAL_DEFINE_OWN_REJECTED;
            }
            mal_array_object_set_length(array, new_length);
            // A non-configurable element can block the shrink: length is left at
            // that element + 1, the writability downgrade still applies, then the
            // operation reports failure.
            if (mal_array_object_length(array) != new_length) {
                if (parse.has_writable && !(parse.desc.flags & MAL_PROPERTY_WRITABLE)) {
                    array->length_writable = false;
                }
                return MAL_DEFINE_OWN_REJECTED;
            }
        }

        if (parse.has_writable && !(parse.desc.flags & MAL_PROPERTY_WRITABLE)) {
            array->length_writable = false;
            if (array->length_shown_writable) {
                array->length_shown_writable = false;
                mal_object_note_prototype_mutation(target);
            }
        }
        return MAL_DEFINE_OWN_APPLIED;
    }

    // TypedArray [[DefineOwnProperty]] for an integer index (10.4.5.3): an
    // out-of-bounds index is rejected. Immutable-buffer elements are fixed data
    // properties; mutable-buffer elements accept only the standard writable,
    // enumerable, configurable descriptor and write [[Value]] to the buffer.
    if (target->header.type == MAL_HEAP_TYPED_ARRAY_OBJECT) {
        MalTypedArrayObject *typed_array = (MalTypedArrayObject *) target;
        if (key.kind == MAL_KEY_INDEX) {
            u32 index = mal_key_index_value(key);
            if (index >= mal_typed_array_object_length(typed_array)) {
                return MAL_DEFINE_OWN_REJECTED;
            }
            if (typed_array->buffer->immutable) {
                if (parse.has_get || parse.has_set ||
                    (parse.has_configurable && (parse.desc.flags & MAL_PROPERTY_CONFIGURABLE)) ||
                    (parse.has_enumerable && !(parse.desc.flags & MAL_PROPERTY_ENUMERABLE)) ||
                    (parse.has_writable && (parse.desc.flags & MAL_PROPERTY_WRITABLE))) {
                    return MAL_DEFINE_OWN_REJECTED;
                }
                if (parse.has_value) {
                    MalValue current = mal_typed_array_object_get(vm, typed_array, index);
                    if (vm->completion.kind == MAL_COMPLETION_THROW ||
                        !mal_ops_same_value(parse.desc.value, current)) return MAL_DEFINE_OWN_REJECTED;
                }
                return MAL_DEFINE_OWN_APPLIED;
            }
            if (parse.has_get || parse.has_set ||
                (parse.has_configurable && !(parse.desc.flags & MAL_PROPERTY_CONFIGURABLE)) ||
                (parse.has_enumerable && !(parse.desc.flags & MAL_PROPERTY_ENUMERABLE)) ||
                (parse.has_writable && !(parse.desc.flags & MAL_PROPERTY_WRITABLE))) {
                return MAL_DEFINE_OWN_REJECTED;
            }
            if (parse.has_value) {
                mal_typed_array_object_set(vm, typed_array, index, parse.desc.value);
            }
            return MAL_DEFINE_OWN_APPLIED;
        }
        // A canonical-numeric string key (e.g. "-1", "1.5", "-0", "NaN") is an
        // integer-index key; since it is not a valid in-bounds index here, the
        // exotic [[DefineOwnProperty]] rejects it rather than creating a table slot.
        if (key.kind == MAL_KEY_STRING &&
            mal_vm_string_is_canonical_numeric_index(vm, mal_value_to_string(key.value))) {
            return MAL_DEFINE_OWN_REJECTED;
        }
        // Any other (ordinary) key falls through to the generic define below.
    }

    // Merge fields the descriptor left out from the current descriptor, so
    // partial updates keep the unmentioned attributes.
    MalPropertyDesc desc = parse.desc;
    if (existing.present) {
        bool existing_accessor = (existing.desc.flags & MAL_PROPERTY_ACCESSOR) != 0;
        if (parse.has_get || parse.has_set) {
            if (existing_accessor) {
                if (!parse.has_get) {
                    desc.getter = existing.desc.getter;
                }
                if (!parse.has_set) {
                    desc.setter = existing.desc.setter;
                }
            }
        } else if (!parse.has_value && !parse.has_writable && existing_accessor) {
            // A generic descriptor keeps the current kind and slots.
            desc.flags |= MAL_PROPERTY_ACCESSOR;
            desc.getter = existing.desc.getter;
            desc.setter = existing.desc.setter;
        } else if (!existing_accessor) {
            if (!parse.has_value) {
                desc.value = existing.desc.value;
            }
            if (!parse.has_writable && (existing.desc.flags & MAL_PROPERTY_WRITABLE)) {
                desc.flags |= MAL_PROPERTY_WRITABLE;
            }
        }

        if (!parse.has_enumerable && (existing.desc.flags & MAL_PROPERTY_ENUMERABLE)) {
            desc.flags |= MAL_PROPERTY_ENUMERABLE;
        }
        if (!parse.has_configurable && (existing.desc.flags & MAL_PROPERTY_CONFIGURABLE)) {
            desc.flags |= MAL_PROPERTY_CONFIGURABLE;
        }
        desc.flags |= existing.desc.flags & MAL_PROPERTY_INTERNAL_FLAGS;
        bool original = mal_property_flags_locked_primordial(existing.desc.flags);
        if ((target->header.type == MAL_HEAP_OBJECT || original) && mapped_slot < 0) {
            MalPropertyFlags changed = desc.flags ^ existing.desc.flags;
            bool same = !(changed & MAL_PROPERTY_ACCESSOR) && (existing_accessor
                ? desc.getter == existing.desc.getter && desc.setter == existing.desc.setter
                : (!parse.has_value || mal_ops_same_value(desc.value, existing.desc.value)));
            if (same && changed == MAL_PROPERTY_NONE) return MAL_DEFINE_OWN_APPLIED;
            if (original) {
                // An original may lose attributes, as in Object.freeze, but nothing else
                // of it changes.
                MalPropertyFlags lost = changed & existing.desc.flags;
                if (!same || changed != lost || (lost & MAL_PROPERTY_ENUMERABLE)) {
                    return MAL_DEFINE_OWN_REJECTED;
                }
                mal_object_restrict_original(target, key, desc.flags);
                return MAL_DEFINE_OWN_APPLIED;
            }
        }
    } else if (target->header.type == MAL_HEAP_OBJECT && target->extensible &&
               target->storage_kind == MAL_OBJECT_COMPACT && mal_object_shape(target)->inline_count == 0 &&
               !target->is_arguments && !mal_object_is_observed(target) && key.kind == MAL_KEY_STRING &&
               !(desc.flags & MAL_PROPERTY_ACCESSOR)) {
        // A CommonJS module's `exports` often starts with a hidden `__esModule`. Kept in a
        // shape, the object answers its importers from their sites instead of from a table.
        // Compact means that it has no properties yet. Prototypes and intrinsics take the
        // general way, which also tells what depends on them.
        MalShape *child = mal_shape_add_property(mal_object_shape(target), key, (u8) desc.flags);
        mal_object_append_shaped_field(target, child, desc.value);
        return MAL_DEFINE_OWN_APPLIED;
    }

    // Array exotic [[DefineOwnProperty]] (10.4.2.1) grows length when a definition
    // reaches past the last index. A non-writable length disallows that definition.
    bool grows_array_length = false;
    if (target->header.type == MAL_HEAP_ARRAY_OBJECT && key.kind == MAL_KEY_INDEX) {
        MalArrayObject *array = (MalArrayObject *) target;
        u32 index = mal_key_index_value(key);
        if (index >= mal_array_object_length(array)) {
            if (!array->length_writable) {
                return MAL_DEFINE_OWN_REJECTED;
            }
            grows_array_length = true;
        }
    }

    MalDefineOwnStatus status = mal_object_define_own_script(target, key, &desc);
    if (status == MAL_DEFINE_OWN_APPLIED && grows_array_length) {
        mal_array_object_set_length((MalArrayObject *) target, mal_key_index_value(key) + 1);
    }
    if (status == MAL_DEFINE_OWN_APPLIED && mapped_slot >= 0) {
        if (parse.has_value) {
            mal_arguments_object_write_parameter(mapped_arguments, mapped_slot, parse.desc.value);
        }
        if ((parse.desc.flags & MAL_PROPERTY_ACCESSOR) ||
            (parse.has_writable && !(parse.desc.flags & MAL_PROPERTY_WRITABLE))) {
            mal_arguments_object_unmap(mapped_arguments, key);
        }
    }
    return status;
}

MalDefineOwnStatus mal_builtin_object_try_define_parsed(
    MalVm *vm, MalObject *target, MalKey key,
    const MalPropertyDescriptorParse *parsed
) {
    if (mal_object_is_process_environment(target)) {
        MalPropertyFlags required =
            MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE;
        if (!parsed->has_value || (parsed->desc.flags & required) != required) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                "Environment properties must be writable, enumerable, and configurable");
            return MAL_DEFINE_OWN_REJECTED;
        }
        return mal_vm_set_process_env(vm, mal_value_from_object(target), key, parsed->desc.value)
            ? MAL_DEFINE_OWN_APPLIED : MAL_DEFINE_OWN_REJECTED;
    }
    MalPropertyLookup before = mal_object_get_own(target, key);
    if (before.present && mal_native_function_lazy_prototype(target, before.desc)) {
        mal_vm_function_prototype(vm, mal_value_from_object(target));
        before = mal_object_get_own(target, key);
    }
    if (!before.present && target->header.type == MAL_HEAP_FUNCTION_OBJECT) {
        // Script functions make their non-configurable `prototype` on demand, and a descriptor
        // without a value keeps what it finds.
        MalPropertyDesc made;
        if (!mal_vm_get_own_property(vm, mal_value_from_object(target), key, &before.present, &made)) {
            return MAL_DEFINE_OWN_REJECTED;
        }
        if (before.present) before = mal_object_get_own(target, key);
    }
    before.desc.flags = mal_property_flags_shown(before.desc.flags);
    MalDefineOwnStatus status =
        mal_builtin_object_try_define_parsed_impl(vm, target, key, parsed, before);
    if (status == MAL_DEFINE_OWN_REJECTED &&
        (before.present
            ? mal_property_flags_locked_primordial(before.desc.flags)
            : mal_object_refuses_addition(target, key)) &&
        vm->completion.kind != MAL_COMPLETION_THROW) {
        mal_primordials_throw_property_mutation(
            vm, "Cannot define locked primordial property '", key);
    }
    return status;
}

MalDefineOwnStatus mal_builtin_object_try_define(
    MalVm *vm, MalObject *target, MalKey key, MalValue descriptor_value) {
    MalPropertyDescriptorParse parsed;
    if (!mal_builtin_object_to_property_descriptor(vm, descriptor_value, &parsed)) {
        return MAL_DEFINE_OWN_REJECTED;
    }
    MalValue roots[5] = {
        mal_value_from_object(target), key.value,
        parsed.desc.value, parsed.desc.getter, parsed.desc.setter,
    };
    MalRootSpan roots_span;
    mal_gc_root(&roots_span, roots, 5);
    target = mal_value_to_object(roots[0]);
    key.value = roots[1];
    parsed.desc.value = roots[2];
    parsed.desc.getter = roots[3];
    parsed.desc.setter = roots[4];
    MalDefineOwnStatus status;
    if (target->header.type == MAL_HEAP_MODULE_NAMESPACE_OBJECT) {
        status = mal_builtin_object_define_own_property_parsed(
                     vm, roots[0], key, &parsed)
            ? MAL_DEFINE_OWN_APPLIED
            : MAL_DEFINE_OWN_REJECTED;
    } else {
        status = mal_builtin_object_try_define_parsed(vm, target, key, &parsed);
    }
    mal_gc_unroot(&roots_span);
    return status;
}

bool mal_builtin_object_define_own_property_parsed(
    MalVm *vm, MalValue target, MalKey key,
    const MalPropertyDescriptorParse *parsed
) {
    if (mal_value_is_proxy_object(target)) {
        return mal_proxy_traps.define_own_property_parsed(
            vm, mal_value_to_proxy_object(target), key, parsed);
    }

    bool present = false;
    MalPropertyDesc current = {0};
    // Module namespace properties are synthetic descriptors.
    if (mal_value_is_module_namespace_object(target) &&
        !mal_vm_get_own_property(vm, target, key, &present, &current)) {
        return false;
    }
    if (mal_value_is_module_namespace_object(target) && key.kind == MAL_KEY_SYMBOL) {
        // OrdinaryDefineOwnProperty on a non-extensible object whose only symbol
        // property, @@toStringTag, is non-configurable: a descriptor is accepted
        // only when it changes nothing.
        bool enumerable = (current.flags & MAL_PROPERTY_ENUMERABLE) != 0;
        return present &&
            !(parsed->has_configurable &&
              (parsed->desc.flags & MAL_PROPERTY_CONFIGURABLE)) &&
            !(parsed->has_enumerable &&
              ((parsed->desc.flags & MAL_PROPERTY_ENUMERABLE) != 0) != enumerable) &&
            !parsed->has_get && !parsed->has_set &&
            !(parsed->has_writable && (parsed->desc.flags & MAL_PROPERTY_WRITABLE)) &&
            (!parsed->has_value || mal_ops_same_value(parsed->desc.value, current.value));
    }
    if (mal_value_is_module_namespace_object(target)) {
        if (!present ||
            (parsed->has_configurable &&
             (parsed->desc.flags & MAL_PROPERTY_CONFIGURABLE)) ||
            (parsed->has_enumerable &&
             !(parsed->desc.flags & MAL_PROPERTY_ENUMERABLE)) ||
            parsed->has_get || parsed->has_set ||
            (parsed->has_writable &&
             !(parsed->desc.flags & MAL_PROPERTY_WRITABLE))) {
            return false;
        }
        return !parsed->has_value ||
            mal_ops_same_value(parsed->desc.value, current.value);
    }

    MalDefineOwnStatus status = mal_builtin_object_try_define_parsed(
        vm, mal_value_to_object(target), key, parsed);
    return vm->completion.kind != MAL_COMPLETION_THROW &&
        status == MAL_DEFINE_OWN_APPLIED;
}

/**
 * Object.defineProperty raises a TypeError when the target refuses the descriptor.
 */
static void mal_builtin_object_define_from_value(MalVm *vm, MalObject *target, MalKey key, MalValue descriptor_value) {
    if (mal_builtin_object_try_define(vm, target, key, descriptor_value) == MAL_DEFINE_OWN_REJECTED &&
        vm->completion.kind != MAL_COMPLETION_THROW) {
        mal_error_throw_refused(vm, mal_value_from_object(target), key, MAL_REFUSED_DEFINE);
    }
}

static bool mal_builtin_object_define_value(
    MalVm *vm, MalValue target, MalKey key, MalValue descriptor
) {
    if (mal_value_is_proxy_object(target)) {
        bool ok = mal_proxy_traps.define_own_property(
            vm, mal_value_to_proxy_object(target), key, descriptor);
        if (!ok) mal_error_throw_refused(vm, target, key, MAL_REFUSED_DEFINE);
        return ok;
    }
    mal_builtin_object_define_from_value(
        vm, mal_value_to_object(target), key, descriptor);
    return vm->completion.kind != MAL_COMPLETION_THROW;
}

typedef struct MalPlainDefinition {
    MalKey key;
    MalPropertyDescriptorParse parsed;
} MalPlainDefinition;

#define MAL_PLAIN_DEFINITIONS 32

/**
 * Reads what to define when that can't run code of the program, so that nothing can collect or
 * change in between. Returns how many there are, or -1 with nothing done.
 */
static i32 mal_builtin_object_plain_definitions(
    MalVm *vm, MalValue properties, MalPlainDefinition *definitions
) {
    if (!mal_value_is_heap_type(properties, MAL_HEAP_OBJECT)) return -1;
    MalPropertyIter iter;
    mal_property_iter_init(&iter, mal_value_to_object(properties), MAL_PROPERTY_ITER_OWN_PROPERTY_ORDER);
    MalPropertyDesc desc;
    i32 count = 0;
    for (MalKey key; mal_property_iter_next(&iter, &key, &desc);) {
        if (!(desc.flags & MAL_PROPERTY_ENUMERABLE)) continue;
        if (count == MAL_PLAIN_DEFINITIONS || (desc.flags & MAL_PROPERTY_ACCESSOR) ||
            !mal_builtin_object_parse_shaped_descriptor(vm, desc.value, &definitions[count].parsed)) return -1;
        definitions[count++].key = key;
    }
    return count;
}

/** ObjectDefineProperties: collect and validate every descriptor before defining. */
static bool mal_builtin_object_define_properties_impl(
    MalVm *vm, MalValue target, MalValue properties
) {
    if (mal_value_is_heap_type(target, MAL_HEAP_OBJECT)) {
        MalPlainDefinition definitions[MAL_PLAIN_DEFINITIONS];
        i32 count = mal_builtin_object_plain_definitions(vm, properties, definitions);
        for (i32 index = 0; index < count; index++) {
            const MalPlainDefinition *definition = &definitions[index];
            if (mal_builtin_object_define_own_property_parsed(
                    vm, target, definition->key, &definition->parsed)) continue;
            mal_error_throw_refused(vm, target, definition->key, MAL_REFUSED_DEFINE);
            return false;
        }
        if (count >= 0) return true;
    }
    MalValue object_roots[2] = {target, properties};
    MalRootSpan object_span;
    mal_gc_root(&object_span, object_roots, 2);

    MalRootedKeySnapshot own_keys;
    MalRootedValueList descriptor_roots;
    mal_rooted_key_snapshot_init(&own_keys);
    mal_rooted_value_list_init(&descriptor_roots);

    bool ok = mal_rooted_key_snapshot_own_keys(vm, object_roots[1], &own_keys);
    struct {
        usize key_index;
        MalPropertyDescriptorParse parsed;
    } *descriptors = nullptr;
    if (ok && own_keys.count != 0) {
        usize bytes;
        if (mal_checked_size_multiply(own_keys.count, sizeof(*descriptors), SIZE_MAX, &bytes)) {
            descriptors = malloc(bytes);
        }
        if (descriptors == nullptr) {
            mal_vm_throw_allocation_error(vm);
            ok = false;
        }
    }
    usize descriptor_count = 0;
    for (usize i = 0; ok && i < own_keys.count; i++) {
        bool present;
        MalPropertyDesc property_desc;
        if (!mal_vm_get_own_property(
                vm, object_roots[1], own_keys.keys[i], &present, &property_desc)) {
            ok = false;
            break;
        }
        if (!present || !(property_desc.flags & MAL_PROPERTY_ENUMERABLE)) {
            continue;
        }

        MalValue descriptor_value;
        if (!mal_vm_get_property(
                vm, object_roots[1], own_keys.keys[i], &descriptor_value)) {
            ok = false;
            break;
        }
        MalPropertyDescriptorParse parsed;
        if (!mal_builtin_object_to_property_descriptor(vm, descriptor_value, &parsed)) {
            ok = false;
            break;
        }
        // Later descriptor getters and proxy traps can collect.
        if (!mal_rooted_value_list_try_append(&descriptor_roots, parsed.desc.value) ||
            !mal_rooted_value_list_try_append(&descriptor_roots, parsed.desc.getter) ||
            !mal_rooted_value_list_try_append(&descriptor_roots, parsed.desc.setter)) {
            mal_vm_throw_allocation_error(vm);
            ok = false;
            break;
        }
        descriptors[descriptor_count].key_index = i;
        descriptors[descriptor_count].parsed = parsed;
        descriptor_count++;
    }

    for (usize i = 0; ok && i < descriptor_count; i++) {
        MalKey key = own_keys.keys[descriptors[i].key_index];
        ok = mal_builtin_object_define_own_property_parsed(
            vm, object_roots[0], key, &descriptors[i].parsed);
        if (!ok) mal_error_throw_refused(vm, object_roots[0], key, MAL_REFUSED_DEFINE);
    }

    free(descriptors);
    mal_rooted_value_list_dispose(&descriptor_roots);
    mal_rooted_key_snapshot_dispose(&own_keys);
    mal_gc_unroot(&object_span);
    return ok;
}

/**
 * ToObject for the primitive types: box into the matching primitive wrapper
 * with the proper .prototype intrinsic. Returns undefined for non-primitives
 * (caller handles object pass-through and null/undefined separately).
 */
MalValue mal_builtin_object_box_primitive(MalVm *vm, MalValue value) {
    MalPrimitiveWrapperKind kind;
    MalIntrinsic prototype_slot;
    if (mal_value_is_string(value)) {
        kind = MAL_PRIMITIVE_WRAPPER_STRING;
        prototype_slot = MAL_INTRINSIC_STRING_PROTOTYPE;
    } else if (mal_value_is_boolean(value)) {
        kind = MAL_PRIMITIVE_WRAPPER_BOOLEAN;
        prototype_slot = MAL_INTRINSIC_BOOLEAN_PROTOTYPE;
    } else if (mal_value_is_symbol(value)) {
        kind = MAL_PRIMITIVE_WRAPPER_SYMBOL;
        prototype_slot = MAL_INTRINSIC_SYMBOL_PROTOTYPE;
    } else if (mal_value_is_bigint(value)) {
        kind = MAL_PRIMITIVE_WRAPPER_BIGINT;
        prototype_slot = MAL_INTRINSIC_BIGINT_PROTOTYPE;
    } else if (mal_ops_is_number(value)) {
        kind = MAL_PRIMITIVE_WRAPPER_NUMBER;
        prototype_slot = MAL_INTRINSIC_NUMBER_PROTOTYPE;
    } else {
        return mal_value_new_undefined();
    }

    return mal_value_from_primitive_wrapper(mal_primitive_wrapper_object_new(
        &vm->heap,
        mal_value_to_object(vm->intrinsics[prototype_slot]),
        kind,
        value
    ));
}

static MalValue mal_builtin_object_constructor(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;
    // Object(value) and new Object(value) perform ToObject/pass-through, but a
    // derived construction ignores value and starts from a fresh ordinary object.
    // The generic native-construct seam applies the custom new.target prototype to
    // this intrinsic-prototype result exactly once.
    if (!mal_value_is_undefined(new_target) && new_target != callee) {
        return mal_value_from_object(mal_intrinsic_new_object(vm));
    }
    if (arg_count > 0 && mal_value_is_object(args[0])) {
        return args[0];
    }

    // ToObject of a primitive produces the matching wrapper; null/undefined and
    // a missing argument produce a fresh ordinary object.
    if (arg_count > 0 && !mal_value_is_nil(args[0])) {
        MalValue boxed = mal_builtin_object_box_primitive(vm, args[0]);
        if (!mal_value_is_undefined(boxed)) {
            return boxed;
        }
    }

    return mal_value_from_object(mal_intrinsic_new_object(vm));
}

static MalValue mal_builtin_object_define_property(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;
    if (arg_count < 1 || !mal_value_is_object(args[0])) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Object.defineProperty called on non-object");
        return mal_value_new_undefined();
    }

    MalKey key;
    if (!mal_vm_to_property_key(vm, mal_builtin_object_arg(args, arg_count, 1), &key)) {
        return args[0];
    }

    mal_builtin_object_define_value(vm, args[0], key, mal_builtin_object_arg(args, arg_count, 2));
    return args[0];
}

enum { DESCRIPTOR_ENUMERABLE, DESCRIPTOR_CONFIGURABLE, DESCRIPTOR_VALUE,
    DESCRIPTOR_WRITABLE, DESCRIPTOR_GET, DESCRIPTOR_SET, DESCRIPTOR_FIELDS };
static const byte *const mal_descriptor_field_names[DESCRIPTOR_FIELDS] = {
    "enumerable", "configurable", "value", "writable", "get", "set",
};

/* The compiler passes plain fields in insertion order. Each three-bit recipe digit
 * identifies one field by its position in ToPropertyDescriptor. Above those it says of a data
 * descriptor with constant flags what these are, and the argument with the value, if any. */
enum {
    RECIPE_FIELDS = (1 << 3 * DESCRIPTOR_FIELDS) - 1,
    RECIPE_PLAIN_DATA = 1 << 18,
    RECIPE_FLAGS_SHIFT = 19,
    RECIPE_VALUE_SHIFT = 22,
};
static_assert(RECIPE_PLAIN_DATA == RECIPE_FIELDS + 1);
static_assert(MAL_PROPERTY_WRITABLE == 1 && MAL_PROPERTY_ENUMERABLE == 2 && MAL_PROPERTY_CONFIGURABLE == 4,
    "the compiler writes these flags in a recipe");

MalValue mal_builtin_object_materialize_descriptor(MalVm *vm, u32 recipe, const MalValue *values, i32 count) {
    MalValue descriptor = mal_value_from_object(mal_intrinsic_new_object(vm));
    MalRootSpan span;
    mal_gc_root(&span, &descriptor, 1);
    for (i32 i = 0; i < count; i++) {
        u32 field = ((recipe >> (3 * (count - i - 1))) & 7) - 1;
        if (field >= DESCRIPTOR_FIELDS) abort();
        mal_intrinsic_define_data(vm, mal_value_to_object(descriptor), mal_descriptor_field_names[field], values[i],
            MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE);
    }
    mal_gc_unroot(&span);
    return descriptor;
}

bool mal_builtin_object_define_property_matches(MalVm *vm, MalValue callee) {
    if (!mal_value_is_native_function_object(callee) ||
        mal_native_function_object_callback(mal_value_to_native_function_object(callee)) != mal_builtin_object_define_property)
        return false;
#if MAL_REALMS
    return mal_vm_callee_realm(vm, callee) == vm->current_realm;
#else
    (void) vm;
    return true;
#endif
}

MalValue mal_builtin_object_define_property_fields(MalVm *vm, const MalValue *args, i32 count, u32 recipe) {
    MalValue target = args[0];
    if (!mal_value_is_object(target)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Object.defineProperty called on non-object");
        return MAL_VALUE_UNDEFINED;
    }

    MalKey key;
    if (!mal_vm_to_property_key(vm, args[1], &key)) return target;
    if (recipe & RECIPE_PLAIN_DATA) {
        // An object of this layout most likely got the property before. The watched objects have
        // no field that the descriptor could inherit.
        const u32 value = recipe >> RECIPE_VALUE_SHIFT;
        if (mal_vm_watched_objects_intact(vm) && mal_object_define_cached(mal_value_to_object(target), key,
                value == 0 ? MAL_VALUE_UNDEFINED : args[2 + value],
                (MalPropertyFlags) (recipe >> RECIPE_FLAGS_SHIFT & 7))) return target;
    }
    recipe &= RECIPE_FIELDS;
    const u32 order = recipe;
    MalValue fields[DESCRIPTOR_FIELDS] = {
        MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED,
        MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED,
    };
    u32 presence = 0;
    for (i32 i = count - 1; i >= 3; i--, recipe >>= 3) {
        u32 field = (recipe & 7) - 1;
        if (field >= DESCRIPTOR_FIELDS || (presence & (1u << field))) abort();
        fields[field] = args[i];
        presence |= 1u << field;
    }
    if (recipe != 0) abort();

    const u32 accessors = 1u << DESCRIPTOR_GET | 1u << DESCRIPTOR_SET;
    // The watched objects have no field that the literal could inherit.
    const bool data = (presence & accessors) == 0 && mal_vm_watched_objects_intact(vm);
    MalPropertyFlags flags = MAL_PROPERTY_NONE;
    if (mal_value_is_truthy(fields[DESCRIPTOR_ENUMERABLE])) flags |= MAL_PROPERTY_ENUMERABLE;
    if (mal_value_is_truthy(fields[DESCRIPTOR_CONFIGURABLE])) flags |= MAL_PROPERTY_CONFIGURABLE;
    if (mal_value_is_truthy(fields[DESCRIPTOR_WRITABLE])) flags |= MAL_PROPERTY_WRITABLE;
    if (data && mal_object_define_cached(mal_value_to_object(target), key, fields[DESCRIPTOR_VALUE], flags)) return target;
    const MalShape *before = data ? mal_object_shape(mal_value_to_object(target)) : nullptr;

    MalValue roots[] = {target, key.value, MAL_VALUE_UNDEFINED};
    MalRootSpan span;
    mal_gc_root(&span, roots, countof(roots));
    // Key coercion may have added an inherited getter. It must see the actual
    // descriptor as its receiver, with the original own keys and their order.
    if (!mal_vm_watched_objects_intact(vm)) {
        MalObject *prototype = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]);
        for (u32 field = 0; field < DESCRIPTOR_FIELDS; field++) {
            if ((presence & (1u << field)) || !mal_object_get_own_static(vm, prototype, mal_descriptor_field_names[field]).present)
                continue;
            roots[2] = mal_builtin_object_materialize_descriptor(vm, order, args + 3, count - 3);
            mal_builtin_object_define_value(vm, roots[0], key, roots[2]);
            goto done;
        }
    }

    MalPropertyDescriptorParse parsed = {
        .has_enumerable = (presence & (1u << DESCRIPTOR_ENUMERABLE)) != 0,
        .has_configurable = (presence & (1u << DESCRIPTOR_CONFIGURABLE)) != 0,
        .has_value = (presence & (1u << DESCRIPTOR_VALUE)) != 0,
        .has_writable = (presence & (1u << DESCRIPTOR_WRITABLE)) != 0,
        .has_get = (presence & (1u << DESCRIPTOR_GET)) != 0,
        .has_set = (presence & (1u << DESCRIPTOR_SET)) != 0,
        .desc = mal_intrinsic_data_desc(fields[DESCRIPTOR_VALUE], flags),
    };
    if (!mal_value_is_undefined(fields[DESCRIPTOR_GET]) && !mal_value_is_callable(fields[DESCRIPTOR_GET])) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Getter must be a function");
        goto done;
    }
    if (!mal_value_is_undefined(fields[DESCRIPTOR_SET]) && !mal_value_is_callable(fields[DESCRIPTOR_SET])) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Setter must be a function");
        goto done;
    }
    if ((parsed.has_value || parsed.has_writable) && (parsed.has_get || parsed.has_set)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Property descriptors must not mix data and accessor fields");
        goto done;
    }
    parsed.desc.getter = fields[DESCRIPTOR_GET];
    parsed.desc.setter = fields[DESCRIPTOR_SET];
    if (parsed.has_get || parsed.has_set) parsed.desc.flags |= MAL_PROPERTY_ACCESSOR;
    bool accepted;
    if (mal_value_is_proxy_object(roots[0]) || mal_value_is_module_namespace_object(roots[0])) {
        accepted = mal_builtin_object_define_own_property_parsed(vm, roots[0], key, &parsed);
    } else {
        accepted = mal_builtin_object_try_define_parsed(vm, mal_value_to_object(roots[0]), key, &parsed)
            == MAL_DEFINE_OWN_APPLIED;
    }
    if (!accepted && vm->completion.kind != MAL_COMPLETION_THROW) {
        mal_error_throw_refused(vm, roots[0], key, MAL_REFUSED_DEFINE);
    }
    if (accepted && before != nullptr)
        mal_object_note_defined_property(mal_value_to_object(roots[0]), before, key, flags);

done:
    mal_gc_unroot(&span);
    return target;
}

static MalValue mal_builtin_object_define_properties(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;
    if (arg_count < 1 || !mal_value_is_object(args[0])) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Object.defineProperties called on non-object");
        return mal_value_new_undefined();
    }
    // props = ToObject(Properties): null/undefined throw, other primitives box
    // (a Boolean/Number/etc. box simply has no enumerable own properties).
    MalValue props = mal_builtin_object_arg(args, arg_count, 1);
    if (!mal_value_is_object(props)) {
        if (mal_value_is_nil(props)) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot convert undefined or null to object");
            return mal_value_new_undefined();
        }
        props = mal_builtin_object_box_primitive(vm, props);
    }

    if (!mal_builtin_object_define_properties_impl(vm, args[0], props)) {
        return mal_value_new_undefined();
    }
    return args[0];
}

/**
 * FromPropertyDescriptor: build the plain descriptor object for a property.
 *
 * Both complete descriptor kinds have one fixed key order, so the result is a single
 * shaped allocation instead of four defines that each walk a shape transition and
 * regrow the slots. Allocation only requests a safepoint, so the descriptor's values
 * need no roots between reading `desc` and initializing the cell.
 */
MalValue mal_builtin_object_descriptor_object(MalVm *vm, MalPropertyDesc desc) {
    desc.flags = mal_property_flags_shown(desc.flags);
    bool accessor = (desc.flags & MAL_PROPERTY_ACCESSOR) != 0;
    MalShape **shape = accessor ? &vm->accessor_descriptor_shape : &vm->data_descriptor_shape;
    if (*shape == nullptr) {
        MalString *keys[4] = {
            mal_intrinsic_ascii(vm, (const byte *) (accessor ? "get" : "value")),
            mal_intrinsic_ascii(vm, (const byte *) (accessor ? "set" : "writable")),
            mal_intrinsic_ascii(vm, (const byte *) "enumerable"),
            mal_intrinsic_ascii(vm, (const byte *) "configurable"),
        };
        *shape = mal_shape_from_string_keys(&vm->heap, keys, countof(keys));
    }
    MalValue values[4] = {
        accessor ? desc.getter : desc.value,
        accessor ? desc.setter
                 : mal_value_new_boolean((desc.flags & MAL_PROPERTY_WRITABLE) != 0),
        mal_value_new_boolean((desc.flags & MAL_PROPERTY_ENUMERABLE) != 0),
        mal_value_new_boolean((desc.flags & MAL_PROPERTY_CONFIGURABLE) != 0),
    };
    MAL_PERF_COUNT(object_shaped_creations);
    MalObject *prototype =
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]);
    return mal_value_from_object(
        mal_object_new_shaped(&vm->heap, prototype, *shape, values, countof(values)));
}

MalValue mal_builtin_object_parsed_descriptor_object(
    MalVm *vm, const MalPropertyDescriptorParse *parsed
) {
    MalValue roots[4] = {
        mal_value_from_object(mal_intrinsic_new_object(vm)),
        parsed->desc.value,
        parsed->desc.getter,
        parsed->desc.setter,
    };
    MalRootSpan roots_span;
    mal_gc_root(&roots_span, roots, 4);
    MalObject *object = mal_value_to_object(roots[0]);
    MalPropertyFlags flags =
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE;
    // FromPropertyDescriptor's field order is observable through the keys.
    if (parsed->has_value) {
        mal_intrinsic_define_data(vm, object, "value", roots[1], flags);
    }
    if (parsed->has_writable) {
        mal_intrinsic_define_data(vm, object, "writable",
            mal_value_new_boolean(parsed->desc.flags & MAL_PROPERTY_WRITABLE), flags);
    }
    if (parsed->has_get) {
        mal_intrinsic_define_data(vm, object, "get", roots[2], flags);
    }
    if (parsed->has_set) {
        mal_intrinsic_define_data(vm, object, "set", roots[3], flags);
    }
    if (parsed->has_enumerable) {
        mal_intrinsic_define_data(vm, object, "enumerable",
            mal_value_new_boolean(parsed->desc.flags & MAL_PROPERTY_ENUMERABLE), flags);
    }
    if (parsed->has_configurable) {
        mal_intrinsic_define_data(vm, object, "configurable",
            mal_value_new_boolean(parsed->desc.flags & MAL_PROPERTY_CONFIGURABLE), flags);
    }
    MalValue result = roots[0];
    mal_gc_unroot(&roots_span);
    return result;
}

// FromPropertyDescriptor over the VM's single [[GetOwnProperty]] implementation.
// Keeping reflection on this shared path avoids duplicating exotic-object logic
// and lets predicate callers inspect the compact descriptor without allocating a
// temporary JavaScript descriptor object.
static bool mal_builtin_object_get_own(
    MalVm *vm, MalValue target, MalKey key,
    bool *present_out, MalPropertyDesc *desc_out
) {
    if (mal_value_heap_type(target) == MAL_HEAP_OBJECT) {
        MalPropertyLookup lookup =
            mal_object_get_own(mal_value_to_object(target), key);
        *present_out = lookup.present;
        if (lookup.present) *desc_out = lookup.desc;
        return true;
    }
    return mal_vm_get_own_property(
        vm, target, key, present_out, desc_out);
}

static MalValue mal_builtin_object_own_descriptor(MalVm *vm, MalValue target, MalKey key) {
    bool present;
    MalPropertyDesc desc;
    if (!mal_builtin_object_get_own(
            vm, target, key, &present, &desc) || !present) {
        return mal_value_new_undefined();
    }
    return mal_builtin_object_descriptor_object(vm, desc);
}

static MalValue mal_builtin_object_get_own_property_descriptor(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;
    (void) new_target;
    (void) callee;
    // ToObject(O) first: null/undefined throw, other primitives box.
    MalValue target = arg_count >= 1 ? args[0] : mal_value_new_undefined();
    if (!mal_value_is_object(target)) {
        if (mal_value_is_nil(target)) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot convert undefined or null to object");
            return mal_value_new_undefined();
        }
        target = mal_builtin_object_box_primitive(vm, target);
        if (mal_value_is_undefined(target)) {
            return mal_value_new_undefined();
        }
    }

    MalValue roots[] = {target, MAL_VALUE_UNDEFINED};
    MalRootSpan span;
    mal_gc_root(&span, roots, countof(roots));
    MalKey key;
    if (!mal_vm_to_property_query(vm, mal_builtin_object_arg(args, arg_count, 1), &key)) {
        mal_gc_unroot(&span);
        return MAL_VALUE_UNDEFINED;
    }
    roots[1] = key.value;

    MalValue result = mal_builtin_object_own_descriptor(vm, target, key);
    mal_gc_unroot(&span);
    return result;
}

// Compute target.[[GetOwnProperty]](key) and, when present, CreateDataProperty
// it onto the descriptors result. Returns false on an abrupt completion.
static bool mal_builtin_object_descriptors_put(
    MalVm *vm, MalValue result_value, MalValue target, MalKey key
) {
    MalValue descriptor = mal_builtin_object_own_descriptor(vm, target, key);
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        return false;
    }
    if (mal_value_is_undefined(descriptor)) {
        return true;
    }
    MalRootSpan descriptor_span;
    mal_gc_root(&descriptor_span, &descriptor, 1);
    MalPropertyDesc entry = mal_intrinsic_data_desc(
        descriptor,
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE
    );
    mal_object_define_own(mal_value_to_object(result_value), key, &entry);
    mal_gc_unroot(&descriptor_span);
    return true;
}

static MalValue mal_builtin_object_get_own_property_descriptors(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;
    (void) new_target;
    (void) callee;
    // ToObject(O): null/undefined throw, other primitives box.
    MalValue target = mal_builtin_object_arg(args, arg_count, 0);
    if (!mal_value_is_object(target)) {
        if (mal_value_is_nil(target)) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot convert undefined or null to object");
            return mal_value_new_undefined();
        }
        target = mal_builtin_object_box_primitive(vm, target);
    }

    // Plain ordinary objects have no observable own-key or descriptor hooks.
    // Walk their storage directly under the native frame's existing GC
    // suppression, avoiding a rooted key snapshot and per-descriptor root-list
    // traffic on this overwhelmingly common reflection path.
    if (mal_value_heap_type(target) == MAL_HEAP_OBJECT) {
        MalObject *result = mal_intrinsic_new_object(vm);
        MalPropertyIter iter;
        mal_property_iter_init(
            &iter, mal_value_to_object(target), MAL_PROPERTY_ITER_OWN_PROPERTY_ORDER);
        MalKey key;
        MalPropertyDesc desc;
        while (mal_property_iter_next(&iter, &key, &desc)) {
            MalPropertyDesc result_desc = mal_intrinsic_data_desc(
                mal_builtin_object_descriptor_object(vm, desc),
                MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE |
                    MAL_PROPERTY_CONFIGURABLE);
            mal_object_define_own(result, key, &result_desc);
        }
        return mal_value_from_object(result);
    }

    MalValue roots[2] = {
        target,
        mal_value_from_object(mal_intrinsic_new_object(vm)),
    };
    MalRootSpan roots_span;
    mal_gc_root(&roots_span, roots, countof(roots));
    MalRootedKeySnapshot keys;
    mal_rooted_key_snapshot_init(&keys);
    mal_gc_native_rooted_begin(vm);

    bool ok = mal_rooted_key_snapshot_own_keys(vm, roots[0], &keys);
    for (usize i = 0; ok && i < keys.count; i++) {
        ok = mal_builtin_object_descriptors_put(
            vm, roots[1], roots[0], keys.keys[i]);
    }

    MalValue result = ok ? roots[1] : mal_value_new_undefined();
    mal_gc_native_rooted_end(vm);
    mal_rooted_key_snapshot_dispose(&keys);
    mal_gc_unroot(&roots_span);
    return result;
}

typedef enum MalBuiltinObjectCollect {
    MAL_BUILTIN_OBJECT_COLLECT_KEYS,
    MAL_BUILTIN_OBJECT_COLLECT_VALUES,
    MAL_BUILTIN_OBJECT_COLLECT_ENTRIES,
} MalBuiltinObjectCollect;

static MalValue mal_builtin_object_key_to_string(MalVm *vm, MalKey key) {
    if (key.kind == MAL_KEY_INDEX) {
        return mal_value_from_string(mal_ops_to_string(&vm->heap, key.value));
    }

    return key.value;
}

static bool mal_builtin_object_plain_capacity(
    MalObject *object, u32 *capacity_out
) {
    usize capacity = mal_object_shape(object)->inline_count;
    if (mal_object_overflow(object) != nullptr &&
        !mal_checked_size_add(
            capacity, mal_table_size(mal_object_overflow(object)), UINT32_MAX,
            &capacity)) {
        return false;
    }
    *capacity_out = (u32) capacity;
    return true;
}

// Ordinary own keys and enumerable Array keys can be collected in one pass:
// reading their descriptors never invokes getters or re-enters user code.
static void mal_builtin_object_collect_plain_keys(
    MalVm *vm,
    MalValue target,
    MalPropertyIterKind iter_kind,
    MalArrayObject *result
) {
    MalObject *object = mal_value_to_object(target);
    u32 capacity;
    bool array = mal_value_is_array_object(target);
    u32 dense_count = array ? mal_value_to_array_object(target)->dense_count : 0;
    bool reserved = mal_builtin_object_plain_capacity(object, &capacity) &&
        dense_count <= UINT32_MAX - capacity &&
        mal_array_object_fresh_dense_reserve_exact(result, capacity + dense_count);

    bool enumerable_only =
        iter_kind == MAL_PROPERTY_ITER_ENUMERABLE_OWN_PROPERTY_ORDER;
    u32 count = 0;
    if (!array && !mal_object_has_public_overflow(object)) {
        MalShape *shape = mal_object_shape(object);
        for (u32 i = 0; i < shape->inline_count; i++) {
            const MalShapeProp *prop = &shape->props[i];
            if (!mal_value_is_string(prop->key) ||
                (enumerable_only && !(prop->attrs & MAL_PROPERTY_ENUMERABLE))) {
                continue;
            }
            if (reserved) {
                mal_array_object_fresh_dense_append_reserved(result, prop->key);
            } else {
                mal_array_object_store(result, mal_key_index(count), prop->key);
            }
            count++;
        }
        return;
    }

    MalPropertyIter iter;
    mal_property_iter_init(&iter, object, MAL_PROPERTY_ITER_OWN_PROPERTY_ORDER);
    MalKey key;
    MalPropertyDesc desc;
    while (mal_property_iter_next(&iter, &key, &desc)) {
        if (key.kind == MAL_KEY_SYMBOL ||
            (enumerable_only && !(desc.flags & MAL_PROPERTY_ENUMERABLE))) {
            continue;
        }
        MalValue key_string = mal_builtin_object_key_to_string(vm, key);
        if (reserved) {
            mal_array_object_fresh_dense_append_reserved(result, key_string);
        } else {
            mal_array_object_store(result, mal_key_index(count), key_string);
        }
        count++;
    }
}

static bool mal_builtin_object_enumeration_count_target(MalValue target, MalObjectEnumerationKind kind, u32 *count_out);

// Ordinary objects and Arrays expose symbol keys without observable ownKeys or descriptor calls.
static MalValue mal_builtin_object_collect_plain_symbols(
    MalVm *vm,
    MalObject *object
) {
    u32 capacity;
    if (!mal_builtin_object_enumeration_count_target(
            mal_value_from_object(object), MAL_OBJECT_ENUMERATION_SYMBOLS, &capacity)) {
        return mal_value_new_undefined();
    }
    MalArrayObject *result = mal_intrinsic_new_array(vm, 0);
    // No user-code boundary separates counting from filling this fresh result.
    bool reserved = mal_array_object_fresh_dense_reserve_exact(result, capacity);
    MalPropertyIter iter;
    mal_property_iter_init(&iter, object, MAL_PROPERTY_ITER_SYMBOL_OWN_PROPERTY_ORDER);
    MalKey key;
    MalPropertyDesc desc;
    u32 index = 0;
    while (mal_property_iter_next(&iter, &key, &desc)) {
        if (key.kind == MAL_KEY_SYMBOL) {
            if (reserved) mal_array_object_fresh_dense_append_reserved(result, key.value);
            else mal_array_object_store(result, mal_key_index(index), key.value);
            index++;
        }
    }
    return mal_value_from_array_object(result);
}

/** Object.values / entries can likewise bypass the observable generic path
 * when every enumerable string-key property is a plain data descriptor. Build
 * during that eligibility scan; a late accessor discards this private result
 * and lets the caller restart on the observable generic path. */
static bool mal_builtin_object_collect_plain_data(
    MalVm *vm,
    MalValue target,
    MalBuiltinObjectCollect collect,
    MalArrayObject *result
) {
    MalObject *object = mal_value_to_object(target);
    u32 capacity;
    if (!mal_builtin_object_plain_capacity(object, &capacity)) return false;
    if (!mal_array_object_fresh_dense_reserve_exact(result, capacity)) return false;
    MalPropertyIter iter;
    mal_property_iter_init(
        &iter, object,
        MAL_PROPERTY_ITER_OWN_PROPERTY_ORDER);
    MalKey key;
    MalPropertyDesc desc;
    while (mal_property_iter_next(&iter, &key, &desc)) {
        if (key.kind == MAL_KEY_SYMBOL ||
            !(desc.flags & MAL_PROPERTY_ENUMERABLE)) {
            continue;
        }
        if (desc.flags & MAL_PROPERTY_ACCESSOR) return false;
        MalValue value = desc.value;
        if (collect == MAL_BUILTIN_OBJECT_COLLECT_ENTRIES) {
            MalArrayObject *entry = mal_intrinsic_new_dense_pair(
                vm, mal_builtin_object_key_to_string(vm, key), value);
            value = mal_value_from_array_object(entry);
        }
        mal_array_object_fresh_dense_append_reserved(result, value);
    }
    return true;
}

// Fills `result` with the collected keys/values/entries; returns false with a
// pending throw on an abrupt step. `result` is rooted by the caller wrapper
// (mal_builtin_object_collect) across the getter/trap re-entry below.
static bool mal_builtin_object_collect_impl(MalVm *vm, MalValue target, MalPropertyIterKind iter_kind, MalBuiltinObjectCollect collect, MalArrayObject *result) {
    if (!mal_value_is_object(target)) {
        if (mal_value_is_nil(target)) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot convert undefined or null to object");
            return false;
        }
        MalValue boxed = mal_builtin_object_box_primitive(vm, target);
        if (mal_value_is_undefined(boxed)) {
            return true;
        }
        target = boxed;
    }

    MalValue live[3] = {
        mal_value_new_undefined(), // current key string
        mal_value_new_undefined(), // current property value
        mal_value_new_undefined(), // current output / entry array
    };
    MalRootSpan target_span, live_span;
    mal_gc_root(&target_span, &target, 1);
    mal_gc_root(&live_span, live, countof(live));
    MalRootedKeySnapshot keys;
    mal_rooted_key_snapshot_init(&keys);
    bool ok = mal_rooted_key_snapshot_own_keys(vm, target, &keys);
    if (ok && keys.count <= UINT32_MAX) {
        // Every result mode contributes at most one element per snapshotted key.
        // Exact reservation avoids geometric reallocations without changing the
        // required second-phase descriptor/getter observations.
        (void) mal_array_object_fresh_dense_reserve_exact(result, (u32) keys.count);
    }
    bool enumerable_only = iter_kind == MAL_PROPERTY_ITER_ENUMERABLE_OWN_PROPERTY_ORDER;
    i32 count = 0;
    for (usize i = 0; ok && i < keys.count; i++) {
        MalKey key = keys.keys[i];
        if (key.kind == MAL_KEY_SYMBOL) {
            continue;
        }
        if (enumerable_only) {
            bool present;
            MalPropertyDesc desc;
            if (!mal_vm_get_own_property(vm, target, key, &present, &desc)) {
                ok = false;
                break;
            }
            if (!present || !(desc.flags & MAL_PROPERTY_ENUMERABLE)) {
                continue;
            }
        }

        live[0] = mal_builtin_object_key_to_string(vm, key);
        live[2] = live[0];
        if (collect != MAL_BUILTIN_OBJECT_COLLECT_KEYS) {
            if (!mal_vm_get_property(vm, target, key, &live[1])) {
                ok = false;
                break;
            }
            live[2] = live[1];
            if (collect == MAL_BUILTIN_OBJECT_COLLECT_ENTRIES) {
                MalArrayObject *entry = mal_intrinsic_new_dense_pair(
                    vm, live[0], live[1]);
                live[2] = mal_value_from_array_object(entry);
            }
        }
        mal_array_object_store(result, mal_key_index(count++), live[2]);
    }

    mal_rooted_key_snapshot_dispose(&keys);
    mal_gc_unroot(&live_span);
    mal_gc_unroot(&target_span);
    return ok;
}

/* Dense indices precede shaped strings in [[OwnPropertyKeys]] order. With no
 * public overflow both fit in one literal-sized result without descriptor lookups. */
static bool mal_builtin_object_collect_small_shaped(
    MalVm *vm, MalValue target, MalPropertyIterKind iter_kind,
    MalBuiltinObjectCollect collect, u32 dense_key_count, MalValue *out
) {
    const MalObject *object = mal_value_to_object(target);
    const MalShape *shape = mal_object_shape(object);
    if (mal_object_has_public_overflow(object) ||
        shape->inline_count > MAL_ARRAY_INLINE_CAPACITY_MAX ||
        dense_key_count > MAL_ARRAY_INLINE_CAPACITY_MAX - shape->inline_count) {
        return false;
    }
    bool enumerable_only = iter_kind == MAL_PROPERTY_ITER_ENUMERABLE_OWN_PROPERTY_ORDER;
    MalValue items[MAL_ARRAY_INLINE_CAPACITY_MAX];
    u32 count = 0;
    for (u32 i = 0; i < dense_key_count; i++) {
        if (mal_array_object_dense_has(mal_value_to_array_object(target), i)) {
            items[count++] = mal_builtin_object_key_to_string(vm, mal_key_index(i));
        }
    }
    for (u32 i = 0; i < shape->inline_count; i++) {
        const MalShapeProp *prop = &shape->props[i];
        if (!mal_value_is_string(prop->key) ||
            (enumerable_only && !(prop->attrs & MAL_PROPERTY_ENUMERABLE))) {
            continue;
        }
        if (collect == MAL_BUILTIN_OBJECT_COLLECT_KEYS) {
            items[count++] = prop->key;
            continue;
        }
        if (prop->attrs & MAL_PROPERTY_ACCESSOR) return false;
        MalValue value = mal_object_field_read(object, prop->slot);
        items[count++] = collect == MAL_BUILTIN_OBJECT_COLLECT_ENTRIES
            ? mal_value_from_array_object(mal_intrinsic_new_dense_pair(vm, prop->key, value))
            : value;
    }
    MalObject *array_prototype =
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_PROTOTYPE]);
    if (collect == MAL_BUILTIN_OBJECT_COLLECT_ENTRIES && count == 0) {
        // Empty entry lists commonly go straight to iteration. Keep room for a small append.
        *out = mal_value_from_array_object(
            mal_array_object_new_compact_empty(&vm->heap, array_prototype));
        return true;
    }
    *out = mal_value_from_array_object(
        mal_array_object_new_from_values(&vm->heap, array_prototype, items, count));
    return true;
}

static MalValue mal_builtin_object_collect(MalVm *vm, MalValue target, MalPropertyIterKind iter_kind, MalBuiltinObjectCollect collect) {
    bool plain_object = mal_value_is_heap_type(target, MAL_HEAP_OBJECT);
    bool function_keys = !plain_object && collect == MAL_BUILTIN_OBJECT_COLLECT_KEYS &&
        iter_kind == MAL_PROPERTY_ITER_ENUMERABLE_OWN_PROPERTY_ORDER &&
        mal_value_is_function_object(target);
    if (function_keys) mal_vm_prepare_script_function_own_keys(vm, target);

    bool array_keys = collect == MAL_BUILTIN_OBJECT_COLLECT_KEYS &&
        iter_kind == MAL_PROPERTY_ITER_ENUMERABLE_OWN_PROPERTY_ORDER &&
        mal_value_is_array_object(target);
    MalValue small;
    if ((plain_object || function_keys || array_keys) &&
        mal_builtin_object_collect_small_shaped(vm, target, iter_kind, collect,
            array_keys ? mal_value_to_array_object(target)->dense_count : 0, &small)) {
        return small;
    }
    MalArrayObject *result = mal_intrinsic_new_array(vm, 0);
    MalValue result_box = mal_value_from_array_object(result);
    if ((plain_object || array_keys) && collect == MAL_BUILTIN_OBJECT_COLLECT_KEYS) {
        mal_builtin_object_collect_plain_keys(vm, target, iter_kind, result);
        return result_box;
    }
    if (plain_object && collect != MAL_BUILTIN_OBJECT_COLLECT_KEYS) {
        if (mal_builtin_object_collect_plain_data(
                vm, target, collect, result)) {
            return result_box;
        }
        result = mal_intrinsic_new_array(vm, 0);
        result_box = mal_value_from_array_object(result);
    }
    MalRootSpan result_span;
    mal_gc_root(&result_span, &result_box, 1);
    mal_gc_native_rooted_begin(vm);
    bool ok = mal_builtin_object_collect_impl(vm, target, iter_kind, collect, result);
    mal_gc_native_rooted_end(vm);
    mal_gc_unroot(&result_span);
    return ok ? result_box : mal_value_new_undefined();
}

static MalValue mal_builtin_object_keys(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;
    MalValue target = mal_builtin_object_arg(args, arg_count, 0);
    if (mal_value_is_heap_type(target, MAL_HEAP_OBJECT)) {
        const MalObject *object = mal_value_to_object(target);
        MalShape *shape = mal_object_shape(object);
        if (!mal_object_has_public_overflow(object)) {
            if (shape->inline_count == 0) return mal_value_from_array_object(mal_intrinsic_new_array(vm, 0));
            if (shape->for_in_keys != nullptr || mal_shape_lists_keys_again(shape)) {
                const MalArrayObject *keys = mal_vm_shape_key_list(vm, shape);
                return mal_value_from_array_object(mal_array_object_new_from_values(
                    &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_PROTOTYPE]),
                    keys->elements, keys->length));
            }
        }
    }
    return mal_builtin_object_collect(
        vm, target, MAL_PROPERTY_ITER_ENUMERABLE_OWN_PROPERTY_ORDER,
        MAL_BUILTIN_OBJECT_COLLECT_KEYS
    );
}

MalValue mal_builtin_object_keys_known(
    MalVm *vm, const MalValue *args, i32 arg_count
) {
    return mal_builtin_object_keys(
        vm, MAL_VALUE_UNDEFINED, args, arg_count, MAL_VALUE_UNDEFINED,
        MAL_VALUE_UNDEFINED);
}

static MalValue mal_builtin_object_values(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee);
static MalValue mal_builtin_object_entries(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee);
static MalValue mal_builtin_object_get_own_property_names(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee);
static MalValue mal_builtin_object_get_own_property_symbols(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee);

static bool mal_builtin_object_enumeration_callee_matches(MalValue callee, bool locked, MalObjectEnumerationKind kind) {
    MalNativeFunctionCallback expected;
    switch (kind) {
        case MAL_OBJECT_ENUMERATION_KEYS: expected = mal_builtin_object_keys; break;
        case MAL_OBJECT_ENUMERATION_VALUES: expected = mal_builtin_object_values; break;
        case MAL_OBJECT_ENUMERATION_ENTRIES: expected = mal_builtin_object_entries; break;
        case MAL_OBJECT_ENUMERATION_NAMES: expected = mal_builtin_object_get_own_property_names; break;
        case MAL_OBJECT_ENUMERATION_SYMBOLS: expected = mal_builtin_object_get_own_property_symbols; break;
        case MAL_OBJECT_ENUMERATION_OWN_KEYS: return locked || mal_builtin_reflect_own_keys_matches(callee);
        default: return false;
    }
    return locked || (mal_value_is_native_function_object(callee) &&
        mal_native_function_object_callback(mal_value_to_native_function_object(callee)) == expected);
}

bool mal_builtin_object_keys_array(MalVm *vm, MalValue callee, MalValue target, MalValue *out) {
    if (!mal_value_is_array_object(target) ||
        !mal_builtin_object_enumeration_callee_matches(callee, false, MAL_OBJECT_ENUMERATION_KEYS))
        return false;
#if MAL_REALMS
    if (mal_vm_callee_realm(vm, callee) != vm->current_realm) return false;
#endif
    // Key enumeration of an ordinary array has no traps or getters.
    *out = mal_builtin_object_keys_known(vm, &target, 1);
    return true;
}

MalArrayObject *mal_builtin_object_keys_shared(MalVm *vm, MalValue callee, MalValue target) {
    if (!mal_builtin_object_enumeration_callee_matches(callee, false, MAL_OBJECT_ENUMERATION_KEYS) ||
        !mal_value_is_heap_type(target, MAL_HEAP_OBJECT) ||
        !mal_vm_array_iteration_intact(vm)) return nullptr;
#if MAL_REALMS
    if (mal_vm_callee_realm(vm, callee) != vm->current_realm) return nullptr;
#endif
    const MalObject *object = mal_value_to_object(target);
    if (mal_object_has_public_overflow(object)) return nullptr;
    MalArrayObject *keys = mal_vm_shape_key_list(vm, mal_object_shape(object));
    // The list is of the realm that first asked for it, and is iterated by what that realm says.
    return mal_object_prototype(&keys->object) ==
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_PROTOTYPE])
        ? keys : nullptr;
}

static bool mal_builtin_object_enumeration_key_matches(MalObjectEnumerationKind kind, MalKey key, u32 attrs) {
    if (key.kind == MAL_KEY_SYMBOL)
        return (kind == MAL_OBJECT_ENUMERATION_SYMBOLS || kind == MAL_OBJECT_ENUMERATION_OWN_KEYS) &&
            !mal_symbol_is_private(mal_value_to_symbol(key.value));
    return kind != MAL_OBJECT_ENUMERATION_SYMBOLS &&
        (kind == MAL_OBJECT_ENUMERATION_NAMES || kind == MAL_OBJECT_ENUMERATION_OWN_KEYS ||
            (attrs & MAL_PROPERTY_ENUMERABLE));
}

static bool mal_builtin_object_enumeration_capture(
    MalVm *vm, MalValue target, MalObjectEnumerationKind kind,
    MalValue *elements, u32 capacity, u32 *count_out
) {
    MalObject *object = mal_value_to_object(target);
    u32 count = 0;
    u32 stride = kind == MAL_OBJECT_ENUMERATION_ENTRIES ? 2 : 1;
    bool reads_values = kind == MAL_OBJECT_ENUMERATION_VALUES || kind == MAL_OBJECT_ENUMERATION_ENTRIES;
    if (!mal_value_is_array_object(target) && !mal_object_has_public_overflow(object)) {
        const MalShape *shape = mal_object_shape(object);
        // A shape can interleave strings and symbols; own-keys order lists every
        // string first, so symbols take a second pass.
        bool symbol_pass_needed =
            kind == MAL_OBJECT_ENUMERATION_OWN_KEYS || kind == MAL_OBJECT_ENUMERATION_SYMBOLS;
        for (u32 pass = 0; pass < 2; pass++) {
            bool symbols = pass == 1;
            if (symbols ? !symbol_pass_needed : kind == MAL_OBJECT_ENUMERATION_SYMBOLS) continue;
            for (u32 i = 0; i < shape->inline_count; i++) {
                const MalShapeProp *prop = &shape->props[i];
                if (mal_value_is_symbol(prop->key) != symbols ||
                    !mal_builtin_object_enumeration_key_matches(
                        kind, mal_key_from_value(prop->key), prop->attrs)) continue;
                if (count == capacity / stride || (reads_values &&
                    (prop->attrs & MAL_PROPERTY_ACCESSOR))) return false;
                elements[count * stride] = kind == MAL_OBJECT_ENUMERATION_VALUES
                    ? mal_object_field_read(object, prop->slot) : prop->key;
                if (kind == MAL_OBJECT_ENUMERATION_ENTRIES)
                    elements[count * stride + 1] = mal_object_field_read(object, prop->slot);
                count++;
            }
        }
    } else {
        MalPropertyIter iter;
        mal_property_iter_init(&iter, object, kind == MAL_OBJECT_ENUMERATION_SYMBOLS
            ? MAL_PROPERTY_ITER_SYMBOL_OWN_PROPERTY_ORDER : MAL_PROPERTY_ITER_OWN_PROPERTY_ORDER);
        MalKey key;
        MalPropertyDesc desc;
        bool needs_length = (kind == MAL_OBJECT_ENUMERATION_NAMES || kind == MAL_OBJECT_ENUMERATION_OWN_KEYS) &&
            mal_value_is_array_object(target);
        u32 length_slot = UINT32_MAX;
        while (mal_property_iter_next(&iter, &key, &desc)) {
            // Array length precedes other strings but lives outside the property storage iterator.
            if (needs_length && key.kind != MAL_KEY_INDEX) {
                if (count == capacity) return false;
                length_slot = count++;
                elements[length_slot] = MAL_VALUE_UNDEFINED;
                needs_length = false;
            }
            if (!mal_builtin_object_enumeration_key_matches(kind, key, desc.flags)) continue;
            if (count == capacity / stride || (reads_values &&
                (desc.flags & MAL_PROPERTY_ACCESSOR))) return false;
            elements[count * stride] = kind == MAL_OBJECT_ENUMERATION_VALUES ? desc.value : key.value;
            if (kind == MAL_OBJECT_ENUMERATION_ENTRIES) elements[count * stride + 1] = desc.value;
            count++;
        }
        if (needs_length) {
            if (count == capacity) return false;
            length_slot = count++;
            elements[length_slot] = MAL_VALUE_UNDEFINED;
        }
        if (kind != MAL_OBJECT_ENUMERATION_VALUES && kind != MAL_OBJECT_ENUMERATION_SYMBOLS) {
            // Finish the non-observing capture before allocating index strings; all retained values are roots.
            MalRootSpan elements_span;
            mal_gc_root(&elements_span, elements, count * stride);
            if (length_slot != UINT32_MAX)
                elements[length_slot] = mal_value_from_string(mal_intrinsic_ascii(vm, "length"));
            for (u32 i = 0; i < count; i++) {
                MalValue *key_value = &elements[i * stride];
                if (!mal_value_is_string(*key_value) && !mal_value_is_symbol(*key_value))
                    *key_value = mal_value_from_string(mal_ops_to_string(&vm->heap, *key_value));
            }
            mal_gc_unroot(&elements_span);
        }
    }
    *count_out = count;
    return true;
}

static bool mal_builtin_object_enumeration_observe(
    MalVm *vm, MalValue target, MalObjectEnumerationKind kind,
    MalValue *elements, u32 capacity, u32 *count_out
) {
    if (kind != MAL_OBJECT_ENUMERATION_VALUES && kind != MAL_OBJECT_ENUMERATION_ENTRIES) return false;
    MalValue keys[16];
    for (u32 i = 0; i < countof(keys); i++) keys[i] = MAL_VALUE_UNDEFINED;
    u32 stride = kind == MAL_OBJECT_ENUMERATION_ENTRIES ? 2 : 1;
    u32 key_capacity = capacity / stride;
    if (key_capacity > countof(keys)) key_capacity = countof(keys);
    MalRootSpan target_span, keys_span, elements_span;
    mal_gc_root(&target_span, &target, 1);
    mal_gc_root(&keys_span, keys, countof(keys));
    mal_gc_root(&elements_span, elements, capacity);
    u32 key_count;
    bool admitted = mal_builtin_object_enumeration_capture(
        vm, target, MAL_OBJECT_ENUMERATION_NAMES, keys, key_capacity, &key_count);
    if (!admitted) goto done;
    for (u32 i = 0; i < capacity; i++) elements[i] = MAL_VALUE_UNDEFINED;
    *count_out = 0;
    // All original string keys survive; earlier getters may change a later key's enumerability.
    for (u32 i = 0; i < key_count; i++) {
        MalKey key;
        bool present;
        MalPropertyDesc desc;
        if (!mal_vm_to_property_key(vm, keys[i], &key) ||
            !mal_vm_get_own_property(vm, target, key, &present, &desc)) goto done;
        if (!present || !(desc.flags & MAL_PROPERTY_ENUMERABLE)) continue;
        u32 slot = *count_out * stride;
        MalValue *value = &elements[slot + (stride - 1)];
        if (!mal_vm_get_property(vm, target, key, value)) goto done;
        if (kind == MAL_OBJECT_ENUMERATION_ENTRIES) elements[slot] = keys[i];
        (*count_out)++;
    }
done:
    mal_gc_unroot(&elements_span);
    mal_gc_unroot(&keys_span);
    mal_gc_unroot(&target_span);
    // After admission, a pending getter throw belongs to this call and must never replay it.
    return admitted;
}

bool mal_builtin_object_enumeration_snapshot(MalVm *vm, MalValue callee, MalValue target, bool locked, MalObjectEnumerationKind kind, MalValue *elements, u32 capacity, u32 *count_out) {
    if (!mal_builtin_object_enumeration_callee_matches(callee, locked, kind) ||
        (!mal_value_is_heap_type(target, MAL_HEAP_OBJECT) && !mal_value_is_array_object(target))) return false;
#if MAL_REALMS
    // Delayed Array materialization uses the current realm's prototype.
    if (!locked && mal_vm_callee_realm(vm, callee) != vm->current_realm) return false;
#else
    (void) vm;
#endif
    if (!mal_builtin_object_enumeration_capture(vm, target, kind, elements, capacity, count_out) &&
        !mal_builtin_object_enumeration_observe(vm, target, kind, elements, capacity, count_out)) return false;
    return true;
}

static bool mal_builtin_object_enumeration_count_target(MalValue target, MalObjectEnumerationKind kind, u32 *count_out) {
    if (!mal_value_is_object(target)) {
        if (mal_value_is_nil(target) || kind == MAL_OBJECT_ENUMERATION_OWN_KEYS) return false;
        // Primitive wrappers have no own keys except a String's UTF-16 indices and length.
        usize count = mal_value_is_string(target) && kind != MAL_OBJECT_ENUMERATION_SYMBOLS
            ? mal_string_length(mal_value_to_string(target)) + (kind == MAL_OBJECT_ENUMERATION_NAMES ? 1 : 0) : 0;
        if (count > UINT32_MAX) return false;
        *count_out = (u32) count;
        return true;
    }
    if (!mal_value_is_heap_type(target, MAL_HEAP_OBJECT) && !mal_value_is_array_object(target)) return false;
    MalObject *object = mal_value_to_object(target);
    u32 capacity;
    if (!mal_builtin_object_plain_capacity(object, &capacity)) return false;
    bool array = mal_value_is_array_object(target);
    u32 count = array && (kind == MAL_OBJECT_ENUMERATION_NAMES || kind == MAL_OBJECT_ENUMERATION_OWN_KEYS) ? 1 : 0;
    if (capacity > UINT32_MAX - count) return false;
    if (array && kind != MAL_OBJECT_ENUMERATION_SYMBOLS &&
        mal_value_to_array_object(target)->dense_count > UINT32_MAX - count - capacity) return false;
    // Length erases data values, but any observable accessor still requires eager collection.
    bool reads_values = kind == MAL_OBJECT_ENUMERATION_VALUES || kind == MAL_OBJECT_ENUMERATION_ENTRIES;
    if (!array && !mal_object_has_public_overflow(object)) {
        MalShape *shape = mal_object_shape(object);
        for (u32 i = 0; i < shape->inline_count; i++) {
            const MalShapeProp *prop = &shape->props[i];
            if (!mal_builtin_object_enumeration_key_matches(kind, mal_key_from_value(prop->key), prop->attrs)) continue;
            if (reads_values && (prop->attrs & MAL_PROPERTY_ACCESSOR)) return false;
            count++;
        }
    } else {
        MalPropertyIter iter;
        mal_property_iter_init(&iter, object, kind == MAL_OBJECT_ENUMERATION_SYMBOLS
            ? MAL_PROPERTY_ITER_SYMBOL_OWN_PROPERTY_ORDER : MAL_PROPERTY_ITER_STORAGE_ORDER);
        MalKey key;
        MalPropertyDesc desc;
        while (mal_property_iter_next(&iter, &key, &desc)) {
            if (!mal_builtin_object_enumeration_key_matches(kind, key, desc.flags)) continue;
            if (reads_values && (desc.flags & MAL_PROPERTY_ACCESSOR)) return false;
            count++;
        }
    }
    *count_out = count;
    return true;
}

bool mal_builtin_object_enumeration_count(MalValue callee, MalValue target, bool locked, MalObjectEnumerationKind kind, u32 *count_out) {
    if (!mal_builtin_object_enumeration_callee_matches(callee, locked, kind) ||
        !mal_builtin_object_enumeration_count_target(target, kind, count_out)) return false;
    return true;
}

static MalValue mal_builtin_object_values(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;
    return mal_builtin_object_collect(
        vm,
        mal_builtin_object_arg(args, arg_count, 0),
        MAL_PROPERTY_ITER_ENUMERABLE_OWN_PROPERTY_ORDER,
        MAL_BUILTIN_OBJECT_COLLECT_VALUES
    );
}

static MalValue mal_builtin_object_entries(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;
    return mal_builtin_object_collect(
        vm,
        mal_builtin_object_arg(args, arg_count, 0),
        MAL_PROPERTY_ITER_ENUMERABLE_OWN_PROPERTY_ORDER,
        MAL_BUILTIN_OBJECT_COLLECT_ENTRIES
    );
}

MalValue mal_builtin_object_enumerable_entries(MalVm *vm, MalValue target) {
    return mal_builtin_object_collect(
        vm, target, MAL_PROPERTY_ITER_ENUMERABLE_OWN_PROPERTY_ORDER,
        MAL_BUILTIN_OBJECT_COLLECT_ENTRIES);
}

static MalValue mal_builtin_object_get_own_property_names(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;
    return mal_builtin_object_collect(
        vm,
        mal_builtin_object_arg(args, arg_count, 0),
        MAL_PROPERTY_ITER_OWN_PROPERTY_ORDER,
        MAL_BUILTIN_OBJECT_COLLECT_KEYS
    );
}

static bool mal_builtin_object_assign_set(MalVm *vm, MalValue target, MalKey key, MalValue value) {
    bool stored = mal_vm_set_property(vm, target, key, value, target);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return false;
    if (stored) return true;
    mal_error_throw_refused(vm, target, key, MAL_REFUSED_SET);
    return false;
}

// A value from a source getter may have no other root while the target's setter runs.
static bool mal_builtin_object_assign_store(MalVm *vm, MalValue target, MalKey key, MalValue value) {
    MalRootSpan span;
    mal_gc_root(&span, &value, 1);
    bool stored = mal_builtin_object_assign_set(vm, target, key, value);
    mal_gc_unroot(&span);
    return stored;
}

// Copy one own enumerable key from source to target: Get (invoking a getter /
// Proxy trap) then Set(to, key, value, true) (invoking a target setter and
// throwing on a failed write), per the Object.assign copy step.
static bool mal_builtin_object_assign_copy(
    MalVm *vm, MalValue target, MalKey key, MalValue source
) {
    MalValue value;
    if (!mal_vm_get_property(vm, source, key, &value)) {
        return false;
    }
    return mal_builtin_object_assign_store(vm, target, key, value);
}

// CopyDataProperties from one (already ToObject'd) source: enumerate own keys
// via the source's [[OwnPropertyKeys]] / [[GetOwnProperty]] so Proxy traps fire,
// a TypedArray's / String wrapper's exotic indices are seen, and both string and
// symbol keys are copied (Object.assign copies symbol-keyed properties too).
static bool mal_builtin_object_assign_from(MalVm *vm, MalValue target, MalValue source) {
    // [[OwnPropertyKeys]] is snapshotted before any descriptor/Get/Set effects.
    // Each key's current [[GetOwnProperty]] controls whether it is copied.
    MalRootedKeySnapshot keys;
    mal_rooted_key_snapshot_init(&keys);
    bool ok = mal_rooted_key_snapshot_own_keys(vm, source, &keys);
    bool ordinary_source = mal_value_heap_type(source) == MAL_HEAP_OBJECT;
    for (usize i = 0; ok && i < keys.count; i++) {
        bool present;
        MalPropertyDesc desc;
        if (ordinary_source) {
            MalPropertyLookup lookup =
                mal_object_get_own(mal_value_to_object(source), keys.keys[i]);
            present = lookup.present;
            if (present) desc = lookup.desc;
        } else {
            if (!mal_vm_get_own_property(
                    vm, source, keys.keys[i], &present, &desc)) {
                ok = false;
                break;
            }
        }
        if (!present || !(desc.flags & MAL_PROPERTY_ENUMERABLE)) {
            continue;
        }
        // An ordinary data property has no observable operation between the
        // descriptor query and Get, so its current descriptor value is exactly
        // what Get would return. Accessors retain the generic Get path so their
        // user code and receiver semantics stay intact.
        bool copied = ordinary_source &&
                !(desc.flags & MAL_PROPERTY_ACCESSOR)
            ? mal_builtin_object_assign_store(
                vm, target, keys.keys[i], desc.value)
            : mal_builtin_object_assign_copy(
                vm, target, keys.keys[i], source);
        if (!copied) {
            ok = false;
            break;
        }
    }
    mal_rooted_key_snapshot_dispose(&keys);
    return ok;
}

/**
 * Whether the own properties of `target` let [[Set]] of a data property define it exactly
 * as object spread does: an extensible ordinary object with nothing but default-attribute
 * data properties. A write then either replaces such a value or creates a property, unless
 * a prototype intercepts the key, which the caller excludes per source.
 */
static bool mal_builtin_object_assign_plain_target(MalValue target_value) {
    if (!mal_value_is_heap_type(target_value, MAL_HEAP_OBJECT)) return false;
    const MalObject *target = mal_value_to_object(target_value);
    if (!target->extensible || mal_object_is_observed(target) || mal_object_has_public_overflow(target) ||
        target->is_arguments || mal_object_is_process_environment(target)) {
        return false;
    }
    const u8 default_attrs =
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE;
    const MalShape *shape = mal_object_shape(target);
    for (u32 i = 0; i < shape->inline_count; i++) {
        // No source has a private name to write.
        if (shape->props[i].attrs != default_attrs && !(mal_value_is_symbol(shape->props[i].key) &&
                mal_symbol_is_private(mal_value_to_symbol(shape->props[i].key)))) return false;
    }
    return true;
}

/** Whether a prototype of a plain target has `key` as an accessor or as a value that is not writable. */
static bool mal_builtin_object_assign_intercepts(const MalObject *prototype, const MalObject *end, MalKey key) {
    for (; prototype != end && prototype != nullptr; prototype = mal_object_prototype(prototype)) {
        if (prototype->header.type != MAL_HEAP_OBJECT || prototype->is_arguments ||
            mal_object_is_process_environment(prototype)) return true;
        MalPropertyLookup inherited = mal_object_get_own(prototype, key);
        if (!inherited.present) continue;
        MalPropertyFlags shown = mal_property_flags_shown(inherited.desc.flags);
        return (shown & MAL_PROPERTY_ACCESSOR) || !(shown & MAL_PROPERTY_WRITABLE);
    }
    return false;
}

/**
 * Whether no own key of `source` reaches an intercepting property when stored on a plain
 * target with this prototype. The `__proto__` setter of %Object.prototype% is the only one
 * there in an unchanged realm, which the watched-objects protector proves, so no key is
 * looked up in it until a watched object has changed.
 */
static bool mal_builtin_object_assign_source_defines(
    MalVm *vm, const MalObject *prototype, const MalObject *source
) {
    const MalObject *end = mal_vm_watched_objects_intact(vm)
        ? mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]) : nullptr;
    MalValue proto = 0;
    const MalShape *shape = mal_object_shape(source);
    for (u32 i = 0; i < shape->inline_count; i++) {
        MalValue key = shape->props[i].key;
        if (mal_value_is_string(key) && mal_string_length(mal_value_to_string(key)) == 9) {
            if (proto == 0) proto = mal_intrinsic_string_key(vm, (const byte *) "__proto__").value;
            if (mal_string_equals(mal_value_to_string(key), mal_value_to_string(proto))) return false;
        }
        if (prototype != end &&
            mal_builtin_object_assign_intercepts(prototype, end, mal_key_from_value(key))) return false;
    }
    return true;
}

/* Preflight every write before doing one. Both ordinary objects have the
 * same own descriptors, so neither the read nor the overwrite may reenter. */
static bool mal_builtin_object_assign_same_shape(MalVm *vm, MalValue target_value, MalValue source_value) {
    if (!mal_value_is_heap_type(target_value, MAL_HEAP_OBJECT) ||
        !mal_value_is_heap_type(source_value, MAL_HEAP_OBJECT)) return false;
    MalObject *target = mal_value_to_object(target_value);
    const MalObject *source = mal_value_to_object(source_value);
    const MalShape *shape = mal_object_shape(source);
    if (shape->inline_count == 0 || mal_object_shape(target) != shape ||
        mal_object_is_observed(target) || source->is_arguments || target->is_arguments ||
        mal_object_has_public_overflow(source)) return false;
    for (u32 i = 0; i < shape->inline_count; i++) {
        const MalShapeProp *prop = &shape->props[i];
        if (!(prop->attrs & MAL_PROPERTY_ENUMERABLE)) continue;
        if (!mal_vm_can_overwrite_data(prop->attrs) ||
            mal_object_field_load_shaped(source, prop->slot) == MAL_VALUE_LAZY_ARRAY) return false;
    }
    if (target == source) return true;
    for (u32 i = 0; i < shape->inline_count; i++) {
        const MalShapeProp *prop = &shape->props[i];
        if (prop->attrs & MAL_PROPERTY_ENUMERABLE)
            mal_vm_object_store_shape_prop(vm, target, prop,
                mal_object_field_load_shaped(source, prop->slot));
    }
    return true;
}

static MAL_RARELY_RUN MalValue mal_builtin_object_assign_nonobject(MalVm *vm, MalValue target) {
    if (mal_value_is_nil(target)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot convert undefined or null to object");
        return MAL_VALUE_UNDEFINED;
    }
    return mal_builtin_object_box_primitive(vm, target);
}

static inline MalValue mal_builtin_object_assign_target(MalVm *vm, MalValue target) {
    return mal_value_is_object(target) ? target : mal_builtin_object_assign_nonobject(vm, target);
}

static MalValue mal_builtin_object_assign_prefix(MalVm *vm, const MalValue *args, i32 arg_count, bool native) {
    MalValue target_value = mal_builtin_object_assign_target(vm, mal_builtin_object_arg(args, arg_count, 0));
    if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;

    if (arg_count == 2 && mal_builtin_object_assign_same_shape(vm, target_value, args[1]))
        return target_value;

    // A plain data copy cannot reenter or collect; rooting is needed only after it declines.
    if (arg_count == 2 && mal_value_is_heap_type(args[1], MAL_HEAP_OBJECT) &&
        mal_builtin_object_assign_plain_target(target_value)) {
        const MalObject *source = mal_value_to_object(args[1]);
        MalObject *target = mal_value_to_object(target_value);
        if (!mal_object_has_public_overflow(source)) {
            if (mal_builtin_object_assign_source_defines(vm, mal_object_prototype(target), source) &&
                mal_vm_try_merge_data_properties(vm, target_value, args[1])) return target_value;
        } else if (mal_object_shape(target) == mal_shape_root(&vm->heap) && mal_vm_watched_objects_intact(vm) &&
                   mal_object_prototype(target) ==
                       mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE])) {
            // In an intact realm, only __proto__ can intercept these writes.
            MalKey prototype_key = mal_intrinsic_string_key(vm, "__proto__");
            if (!mal_object_get_own(source, prototype_key).present &&
                mal_object_try_copy_dictionary_into(target, source)) return target_value;
        }
    }

    // The target is held across every source's copy (getters/setters re-enter and
    // can collect); a boxed primitive source is a fresh object not on the value
    // stack. Root both and lift GC suppression for the loop.
    MalValue roots[2] = {target_value, mal_value_new_undefined()};
    MalRootSpan span;
    mal_gc_root(&span, roots, 2);
    if (native) mal_gc_native_rooted_begin(vm);
    MalValue ret = mal_value_new_undefined();
    bool ok = true;

    for (i32 i = 1; i < arg_count; i++) {
        // Only undefined and null sources are skipped; other primitives ToObject.
        if (mal_value_is_nil(args[i])) {
            continue;
        }
        MalValue source_value = args[i];
        if (!mal_value_is_object(source_value)) {
            source_value = mal_builtin_object_box_primitive(vm, source_value);
        }
        roots[1] = source_value;
        if (arg_count > 2 && mal_builtin_object_assign_same_shape(vm, target_value, source_value)) continue;
        if (mal_value_is_heap_type(source_value, MAL_HEAP_OBJECT) &&
            mal_builtin_object_assign_plain_target(target_value) &&
            mal_builtin_object_assign_source_defines(vm,
                mal_object_prototype(mal_value_to_object(target_value)), mal_value_to_object(source_value)) &&
            mal_vm_try_merge_data_properties(vm, target_value, source_value)) {
            continue;
        }
        if (!mal_builtin_object_assign_from(vm, target_value, source_value)) {
            ok = false;
            break;
        }
    }
    if (ok) {
        ret = target_value;
    }

    if (native) mal_gc_native_rooted_end(vm);
    mal_gc_unroot(&span);
    return ret;
}

static MalValue mal_builtin_object_assign(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;
    (void) new_target;
    (void) callee;
    return mal_builtin_object_assign_prefix(vm, args, arg_count, true);
}

/** Gives `target` all names at once if `learned` knows what that does to it, and nothing otherwise. */
static inline bool mal_builtin_object_assign_names_again(
    const MalVm *vm, MalObject *target, const MalAssignedNames *learned, const MalValue *values, i32 count
) {
    const MalShape *before = learned->before;
    if (before == nullptr || mal_object_shape(target) != before || target->header.type != learned->target_type ||
        learned->epoch != vm->isolate->prototype_chain_epoch ||
        mal_object_prototype(target) != learned->prototype || !target->extensible || target->is_arguments ||
        mal_object_is_observed(target) || mal_object_has_public_overflow(target) ||
        mal_object_is_process_environment(target) ||
        mal_value_from_object(target) == vm->intrinsics[MAL_INTRINSIC_GLOBAL_THIS]) return false;
    MalShape *after = learned->after;
    mal_object_grow_slots(target, before->slot_end, after->slot_end);
    MalValue *fields = (MalValue *) mal_object_fields_nonempty(target);
    const MalShapeProp *added = &after->props[before->inline_count];
    for (i32 i = 0; i < count; i++) fields[added[i].slot] = values[i];
    mal_object_set_shape(target, after);
    if (mal_heap_mark_is_old(mal_heap_mark_load(&target->header))) {
        for (i32 i = 0; i < count; i++) {
            mal_gc_card(&target->header, values[i]);
            mal_gc_card(&target->header, added[i].key);
        }
    }
    mal_object_check_types(target);
    return true;
}

/** A function gets these when something first asks for them, which its shape doesn't show. */
static bool mal_builtin_object_is_late_function_name(MalValue name) {
    const MalString *text = mal_value_to_string(name);
    return mal_string_equals_ascii(text, "prototype") || mal_string_equals_ascii(text, "caller") ||
        mal_string_equals_ascii(text, "arguments");
}

/** Remembers what the names did to `target`, which had the shape `before`, if they were only added to it. */
static MAL_RARELY_RUN void mal_builtin_object_learn_names(
    const MalVm *vm, const MalObject *target, MalShape *before, const MalValue *keys, i32 count,
    MalAssignedNames *learned
) {
    const u64 epoch = vm->isolate->prototype_chain_epoch;
    MalShapeAppendPlan plan;
    if (epoch == 0 || before->tree_root == nullptr ||
        (target->header.type != MAL_HEAP_OBJECT && target->header.type != MAL_HEAP_FUNCTION_OBJECT) ||
        !mal_object_append_plan_init(&plan, before, mal_object_shape(target), (u32) count)) return;
    for (i32 i = 0; i < count; i++) {
        if (plan.final->props[before->inline_count + i].key != keys[i] ||
            mal_builtin_object_is_late_function_name(keys[i])) return;
    }
    // A setter can have defined the name itself, and has to run the next time as well.
    for (const MalObject *link = mal_object_prototype(target); link != nullptr; link = mal_object_prototype(link)) {
        if ((link->header.type != MAL_HEAP_OBJECT && mal_tag_for_heap_type(link->header.type) != MAL_VALUE_CALLABLE) ||
            link->is_arguments || mal_object_is_process_environment(link)) return;
        for (i32 i = 0; i < count; i++) {
            const MalPropertyLookup inherited = mal_object_get_own(link, mal_key_from_value(keys[i]));
            if (!inherited.present) continue;
            const MalPropertyFlags shown = mal_property_flags_shown(inherited.desc.flags);
            if ((shown & MAL_PROPERTY_ACCESSOR) || !(shown & MAL_PROPERTY_WRITABLE)) return;
        }
    }
    *learned = (MalAssignedNames) {
        .before = before,
        .after = plan.final,
        .prototype = mal_object_prototype(target),
        .epoch = epoch,
        .target_type = target->header.type,
        .attempts = learned->attempts,
    };
}

/* How often a literal is learned from, after which targets that differ get one name after another. */
#define MAL_ASSIGNED_NAMES_ATTEMPTS 32

MalValue mal_builtin_object_assign_literal(
    MalVm *vm, const MalValue *args, i32 prefix,
    const MalValue *keys, const MalValue *values, i32 count, i32 stride, MalAssignedNames *learned
) {
    MalValue target = prefix == 1
        ? mal_builtin_object_assign_target(vm, args[0])
        : mal_builtin_object_assign_prefix(vm, args, prefix, false);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;
    if (learned != nullptr &&
        mal_builtin_object_assign_names_again(vm, mal_value_to_object(target), learned, values, count)) return target;
    MalShape *before = mal_object_shape(mal_value_to_object(target));

    MalValue roots[] = {target, MAL_VALUE_UNDEFINED};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    for (i32 i = 0; i < count; i++) {
        const i32 at = i * stride;
        const MalValue name = keys[at];
        const MalKey key = {
            .kind = mal_value_is_string(name) ? MAL_KEY_STRING : MAL_KEY_INDEX,
            .value = name,
        };
        roots[1] = values[at];
        if (!mal_builtin_object_assign_set(vm, roots[0], key, roots[1])) break;
    }
    mal_gc_unroot(&root);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;
    // Most of them run once, so the first time only counts.
    if (learned != nullptr && learned->attempts < MAL_ASSIGNED_NAMES_ATTEMPTS && learned->attempts++ != 0)
        mal_builtin_object_learn_names(vm, mal_value_to_object(target), before, keys, count, learned);
    return target;
}

MalValue mal_builtin_object_assign_fresh(MalVm *vm, MalValue source) {
    if (mal_value_is_heap_type(source, MAL_HEAP_OBJECT) &&
        !mal_object_has_public_overflow(mal_value_to_object(source)) &&
        mal_builtin_object_assign_source_defines(vm,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]), mal_value_to_object(source)))
        return mal_vm_op_clone_object(vm, source, 0);
    MalValue roots[] = {mal_vm_op_create_object(vm), source};
    if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;
    MalRootSpan span;
    mal_gc_root(&span, roots, countof(roots));
    // Opcode entries have no native-call suppression frame to release.
    bool ok = true;
    if (!mal_value_is_nil(source)) {
        if (!mal_value_is_object(source)) roots[1] = mal_builtin_object_box_primitive(vm, source);
        ok = vm->completion.kind != MAL_COMPLETION_THROW &&
            mal_builtin_object_assign_from(vm, roots[0], roots[1]);
    }
    mal_gc_unroot(&span);
    return ok ? roots[0] : MAL_VALUE_UNDEFINED;
}

static MalValue mal_builtin_object_create(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;
    MalValue prototype_value = mal_builtin_object_arg(args, arg_count, 0);
    if (!mal_value_is_object(prototype_value) && !mal_value_is_null(prototype_value)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Object prototype may only be an Object or null");
        return mal_value_new_undefined();
    }

    MalObject *prototype = mal_value_is_object(prototype_value) ? mal_value_to_object(prototype_value) : nullptr;

    // 3. If Properties is not undefined: ObjectDefineProperties(obj, Properties),
    // whose first step is ToObject(Properties). undefined is skipped, null still
    // throws, and any other primitive boxes (its wrapper has no enumerable own
    // properties). Coerce before allocating result so the fresh object is never
    // live across the wrapper allocation.
    MalValue properties = mal_builtin_object_arg(args, arg_count, 1);
    if (!mal_value_is_undefined(properties) && !mal_value_is_object(properties)) {
        if (mal_value_is_null(properties)) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot convert undefined or null to object");
            return mal_value_new_undefined();
        }
        properties = mal_builtin_object_box_primitive(vm, properties);
    }

    // Small records fit in their cells even when this call has no allocation site.
    MalValue result = mal_value_from_object(
        mal_object_new_reserved(&vm->heap, prototype, MAL_OBJECT_FIRST_GROWTH_SLOTS));
    if (!mal_value_is_undefined(properties)) {
        if (!mal_builtin_object_define_properties_impl(vm, result, properties)) {
            return mal_value_new_undefined();
        }
    }

    return result;
}

bool mal_builtin_object_create_matches(MalVm *vm, MalValue callee) {
    if (!mal_value_is_native_function_object(callee) ||
        mal_native_function_object_callback(mal_value_to_native_function_object(callee)) != mal_builtin_object_create)
        return false;
#if MAL_REALMS
    return mal_vm_callee_realm(vm, callee) == vm->current_realm;
#else
    (void) vm;
    return true;
#endif
}

static MAL_COMPILED_CALL MalValue mal_object_direct_create(MAL_NATIVE_DIRECT_PARAMETERS) {
    const bool inherits = mal_value_is_object(first);
    if (count > ~1 || !(inherits || mal_value_is_null(first)) ||
        (count != ~1 && !mal_value_is_undefined(second))) MAL_NATIVE_DECLINE();
    MalObject *prototype = inherits ? mal_value_to_object(first) : nullptr;
    MalObject *object = vm->heap.fail_next_cell_allocation ? nullptr : (MalObject *) mal_heap_cell_take(
        &vm->heap, sizeof(MalObject) + sizeof(void *) + sizeof(MalValue) * MAL_OBJECT_FIRST_GROWTH_SLOTS,
        MAL_HEAP_OBJECT);
    if (__builtin_expect(object == nullptr, 0)) {
        return mal_value_from_ordinary_object(
            mal_object_new_reserved(&vm->heap, prototype, MAL_OBJECT_FIRST_GROWTH_SLOTS));
    }
    mal_heap_copy_payload(object, &(MalObject) {
        .extensible = true,
        .storage_kind = MAL_OBJECT_COMPACT,
        .slot_capacity = MAL_OBJECT_FIRST_GROWTH_SLOTS,
        .shape_word = mal_object_shape_word(mal_shape_root(&vm->heap), MAL_OBJECT_COMPACT),
    }, sizeof(MalObject));
    memcpy(object + 1, &prototype, sizeof(prototype));
    if (inherits && __builtin_expect(!prototype->is_prototype, 0)) mal_object_mark_as_prototype(prototype);
    vm->isolate->object_slot_coallocations++;
    return mal_value_from_ordinary_object(object);
}

static MalValue mal_builtin_object_get_prototype_of(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;
    (void) new_target;
    (void) callee;
    // ToObject(O): null/undefined throw. A primitive's transient wrapper can be
    // elided because its [[Prototype]] is the corresponding intrinsic directly.
    MalValue target = mal_builtin_object_arg(args, arg_count, 0);
    if (!mal_value_is_object(target)) {
        if (mal_value_is_nil(target)) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot convert undefined or null to object");
            return mal_value_new_undefined();
        }
        MalObject *holder = mal_builtin_object_receiver_holder(vm, target);
        return holder != nullptr ? mal_value_from_object(holder) : mal_value_new_null();
    }

    if (mal_value_is_proxy_object(target)) {
        MalValue proto;
        if (!mal_proxy_traps.get_prototype_of(vm, mal_value_to_proxy_object(target), &proto)) {
            return mal_value_new_undefined();
        }
        return proto;
    }

    MalObject *prototype = mal_object_prototype(mal_value_to_object(target));
    return prototype != nullptr ? mal_value_from_object(prototype) : mal_value_new_null();
}

MAL_DEFINE_NATIVE_DIRECT(mal_object_direct_get_prototype_of, mal_builtin_object_get_prototype_of, 1,
    mal_value_is_object(first) && !mal_value_is_proxy_object(first))

static MalValue mal_builtin_object_set_prototype_of(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;
    (void) new_target;
    (void) callee;
    // 1. RequireObjectCoercible(O): null/undefined throw.
    MalValue target = mal_builtin_object_arg(args, arg_count, 0);
    if (mal_value_is_nil(target)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Object.setPrototypeOf called on null or undefined");
        return mal_value_new_undefined();
    }

    // 2. The proto argument must be an Object or null (checked even for a
    // primitive target).
    MalValue proto_value = mal_builtin_object_arg(args, arg_count, 1);
    if (!mal_value_is_object(proto_value) && !mal_value_is_null(proto_value)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Object prototype may only be an Object or null");
        return mal_value_new_undefined();
    }

    // 3. A non-object (already-coercible) target is returned unchanged.
    if (!mal_value_is_object(target)) {
        return target;
    }

    MalObject *prototype = mal_value_is_object(proto_value) ? mal_value_to_object(proto_value) : nullptr;

    if (mal_value_is_proxy_object(target)) {
        bool success;
        if (!mal_proxy_traps.set_prototype_of(vm, mal_value_to_proxy_object(target), proto_value, &success)) {
            return mal_value_new_undefined();
        }
        if (!success) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot set prototype of object");
        }
        return target;
    }

    // A failed [[SetPrototypeOf]] (non-extensible target or a cycle) throws.
    if (!mal_object_set_prototype(mal_value_to_object(target), prototype)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot set prototype of non-extensible object");
    }

    return target;
}

static MalValue mal_builtin_object_prevent_extensions(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;
    if (arg_count < 1 || !mal_value_is_object(args[0])) {
        return arg_count > 0 ? args[0] : mal_value_new_undefined();
    }

    bool success;
    if (!mal_vm_prevent_extensions(vm, args[0], &success)) {
        return mal_value_new_undefined();
    }
    if (!success) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Object.preventExtensions could not prevent extensions");
    }
    return args[0];
}

static MalValue mal_builtin_object_is_extensible(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;
    if (arg_count < 1 || !mal_value_is_object(args[0])) {
        return mal_value_new_boolean(false);
    }

    if (mal_value_is_proxy_object(args[0])) {
        bool extensible;
        if (!mal_proxy_traps.is_extensible(vm, mal_value_to_proxy_object(args[0]), &extensible)) {
            return mal_value_new_undefined();
        }
        return mal_value_new_boolean(extensible);
    }

    return mal_value_new_boolean(mal_object_is_extensible(mal_value_to_object(args[0])));
}

bool mal_builtin_object_set_integrity(
    MalVm *vm, MalValue target, bool clear_writable
) {
    if (mal_value_heap_type(target) == MAL_HEAP_OBJECT ||
        mal_value_heap_type(target) == MAL_HEAP_ARRAY_OBJECT) {
        mal_object_set_integrity_level(
            mal_value_to_object(target), clear_writable);
        return true;
    }

    bool prevented;
    if (!mal_vm_prevent_extensions(vm, target, &prevented)) {
        return false;
    }
    if (!prevented) {
        return false;
    }

    MalRootedKeySnapshot keys;
    mal_rooted_key_snapshot_init(&keys);
    bool ok = mal_rooted_key_snapshot_own_keys(vm, target, &keys);
    for (usize i = 0; ok && i < keys.count; i++) {
        MalPropertyDescriptorParse update = {
            .has_configurable = true,
            .desc = mal_intrinsic_data_desc(
                mal_value_new_undefined(), MAL_PROPERTY_NONE),
        };
        if (clear_writable) {
            bool present;
            MalPropertyDesc current;
            if (!mal_vm_get_own_property(
                    vm, target, keys.keys[i], &present, &current)) {
                ok = false;
                break;
            }
            if (!present) {
                continue;
            }
            if (!(current.flags & MAL_PROPERTY_ACCESSOR)) {
                update.has_writable = true;
            }
        }
        if (!mal_builtin_object_define_own_property_parsed(
                vm, target, keys.keys[i], &update)) {
            if (vm->completion.kind != MAL_COMPLETION_THROW) {
                mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                    "Cannot set object integrity level");
            }
            ok = false;
        }
    }
    mal_rooted_key_snapshot_dispose(&keys);
    return ok;
}

static bool mal_builtin_object_storage_has_integrity(const MalObject *object, bool check_writable) {
    MalPropertyFlags failing =
        MAL_PROPERTY_CONFIGURABLE | (check_writable ? MAL_PROPERTY_WRITABLE : MAL_PROPERTY_NONE);
    if (object->header.type == MAL_HEAP_ARRAY_OBJECT) {
        const MalArrayObject *array = (const MalArrayObject *) object;
        if (check_writable && (array->length_writable || array->length_shown_writable)) return false;
        if (array->dense_count != 0 && (mal_array_object_dense_element_flags(array) & failing)) {
            if (!array->dense_maybe_holey) return false;
            // Shared attributes apply only to present elements; a holey vector may be empty.
            for (u32 i = 0; i < array->dense_count; i++) {
                if (mal_array_object_dense_has(array, i)) return false;
            }
        }
    }
    for (u32 i = 0; i < mal_object_shape(object)->inline_count; i++) {
        const MalShapeProp *prop = &mal_object_shape(object)->props[i];
        if ((mal_property_flags_shown((MalPropertyFlags) prop->attrs) & failing) && !(mal_value_is_symbol(prop->key) &&
            mal_symbol_is_private(mal_value_to_symbol(prop->key)))) return false;
    }
    return !mal_object_has_public_overflow(object) ||
        mal_table_properties_have_integrity(mal_object_overflow(object), check_writable);
}

/**
 * TestIntegrityLevel: non-extensible with no configurable (and for frozen no
 * writable data) own properties.
 */
static bool mal_builtin_object_test_integrity(
    MalVm *vm, MalValue target, bool check_writable, bool *result
) {
    bool extensible;
    if (!mal_vm_is_extensible_object(vm, target, &extensible)) {
        return false;
    }
    if (extensible) {
        *result = false;
        return true;
    }

    MalHeapType type = mal_value_heap_type(target);
    if (type == MAL_HEAP_OBJECT || type == MAL_HEAP_ARRAY_OBJECT) {
        *result = mal_builtin_object_storage_has_integrity(mal_value_to_object(target), check_writable);
        return true;
    }

    MalRootedKeySnapshot keys;
    mal_rooted_key_snapshot_init(&keys);
    bool ok = mal_rooted_key_snapshot_own_keys(vm, target, &keys);
    *result = true;
    for (usize i = 0; ok && *result && i < keys.count; i++) {
        bool present;
        MalPropertyDesc desc;
        if (!mal_vm_get_own_property(
                vm, target, keys.keys[i], &present, &desc)) {
            ok = false;
            break;
        }
        if (!present) {
            continue;
        }
        if ((desc.flags & MAL_PROPERTY_CONFIGURABLE) ||
            (check_writable && !(desc.flags & MAL_PROPERTY_ACCESSOR) &&
             (desc.flags & MAL_PROPERTY_WRITABLE))) {
            *result = false;
        }
    }
    mal_rooted_key_snapshot_dispose(&keys);
    return ok;
}

static MalValue mal_builtin_object_freeze(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;
    if (arg_count < 1 || !mal_value_is_object(args[0])) {
        return arg_count > 0 ? args[0] : mal_value_new_undefined();
    }
    if (!mal_builtin_object_set_integrity(vm, args[0], true) &&
        vm->completion.kind != MAL_COMPLETION_THROW) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Object.freeze could not prevent extensions");
    }
    return args[0];
}

static MalValue mal_builtin_object_seal(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;
    if (arg_count < 1 || !mal_value_is_object(args[0])) {
        return arg_count > 0 ? args[0] : mal_value_new_undefined();
    }
    if (!mal_builtin_object_set_integrity(vm, args[0], false) &&
        vm->completion.kind != MAL_COMPLETION_THROW) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Object.seal could not prevent extensions");
    }
    return args[0];
}

static MalValue mal_builtin_object_is_frozen(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;
    if (arg_count < 1 || !mal_value_is_object(args[0])) {
        return mal_value_new_boolean(true);
    }
    bool result;
    if (!mal_builtin_object_test_integrity(vm, args[0], true, &result)) {
        return mal_value_new_undefined();
    }
    return mal_value_new_boolean(result);
}

static MalValue mal_builtin_object_is_sealed(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;
    if (arg_count < 1 || !mal_value_is_object(args[0])) {
        return mal_value_new_boolean(true);
    }
    bool result;
    if (!mal_builtin_object_test_integrity(vm, args[0], false, &result)) {
        return mal_value_new_undefined();
    }
    return mal_value_new_boolean(result);
}

static MalValue mal_builtin_object_is(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) vm;
    (void) this_value;
    MalValue left = mal_builtin_object_arg(args, arg_count, 0);
    MalValue right = mal_builtin_object_arg(args, arg_count, 1);
    return mal_value_new_boolean(mal_ops_same_value(left, right));
}

MAL_DEFINE_NATIVE_DIRECT(mal_object_direct_is, mal_builtin_object_is, 2, true)

const MalNativeFunctionCallback mal_builtin_object_is_callback = mal_builtin_object_is;

// HasOwnProperty(O, key): O.[[GetOwnProperty]](key) is not undefined. `object`
// must already be an object; routes through Proxy traps and TypedArray / String
// exotics via [[GetOwnProperty]].
static MalValue mal_builtin_object_has_own_resolved(MalVm *vm, MalValue object, MalKey key) {
    bool present;
    MalPropertyDesc desc;
    if (!mal_builtin_object_get_own(
            vm, object, key, &present, &desc)) {
        return mal_value_new_undefined();
    }
    return mal_value_new_boolean(present);
}

static __attribute__((noinline)) MalValue mal_builtin_object_has_own_string(MalVm *vm, const MalObject *object, MalValue name) {
    MalKey key = {.kind = MAL_KEY_STRING, .value = name};
    // The stub knows a name by its atom, and an atom can still be an index.
    if (!mal_value_to_string(name)->property_atom && !mal_vm_to_property_query(vm, name, &key))
        return MAL_VALUE_UNDEFINED;
    if (key.kind == MAL_KEY_STRING) {
        MalStubAnswer known = mal_vm_stub_find(vm, mal_value_from_object((MalObject *) object), key.value);
        if (known != MAL_STUB_UNKNOWN) return mal_value_new_boolean(known == MAL_STUB_OWN);
        mal_vm_stub_note(vm, object, key.value);
        // Shapes never store array indices.
        if (mal_shape_find(mal_object_shape(object), key, MAL_SHAPE_FIND_GET_OWN) >= 0) return MAL_VALUE_TRUE;
    }
    const MalTable *overflow = mal_object_overflow(object);
    if (overflow == nullptr || (!overflow->string_keys && !overflow->index_keys)) return MAL_VALUE_FALSE;
    if (key.kind == MAL_KEY_STRING && !mal_value_to_string(key.value)->array_index_impossible &&
        !mal_vm_to_property_query(vm, key.value, &key)) return MAL_VALUE_UNDEFINED;
    return mal_value_new_boolean(mal_table_lookup(overflow, key).present);
}

/** As `mal_builtin_object_has_own_string`, for a symbol and any object whose own names are all in its storage. */
static __attribute__((noinline)) MalValue mal_builtin_object_has_own_symbol(
    MalVm *vm, const MalObject *object, MalValue symbol
) {
    if (vm->property_stub != nullptr) {
        const MalStubAnswer known = mal_vm_stub_answer(
            vm, object, symbol, &vm->property_stub[mal_stub_hash(mal_object_shape(object), symbol)]);
        if (known != MAL_STUB_UNKNOWN) return mal_value_new_boolean(known == MAL_STUB_OWN);
    }
    mal_vm_stub_note(vm, object, symbol);
    return mal_value_new_boolean(mal_object_get_own(object, mal_key_from_value(symbol)).present);
}

static inline bool mal_object_string_ownership_operands(MalValue object, MalValue key) {
    return mal_value_is_heap_type(object, MAL_HEAP_OBJECT) && mal_value_is_string(key);
}

static inline bool mal_object_symbol_ownership_operands(MalValue object, MalValue key) {
    return mal_value_is_symbol(key) && mal_value_is_object(object) && mal_vm_has_own_slots(object);
}

static MalValue mal_builtin_object_has_own(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;
    (void) new_target;
    (void) callee;
    // Object.hasOwn(O, P): ToObject(O) before ToPropertyKey(P).
    MalValue target = mal_builtin_object_arg(args, arg_count, 0);
    MalValue name = mal_builtin_object_arg(args, arg_count, 1);
    if (mal_object_string_ownership_operands(target, name))
        return mal_builtin_object_has_own_string(vm, mal_value_to_object(target), name);
    if (mal_object_symbol_ownership_operands(target, name))
        return mal_builtin_object_has_own_symbol(vm, mal_value_to_object(target), name);
    if (!mal_value_is_object(target)) {
        if (mal_value_is_nil(target)) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot convert undefined or null to object");
            return mal_value_new_undefined();
        }
        target = mal_builtin_object_box_primitive(vm, target);
    }
    MalValue roots[] = {target, MAL_VALUE_UNDEFINED};
    MalRootSpan span;
    mal_gc_root(&span, roots, countof(roots));
    MalKey key;
    if (!mal_vm_to_property_query(vm, name, &key)) {
        mal_gc_unroot(&span);
        return MAL_VALUE_UNDEFINED;
    }
    roots[1] = key.value;
    MalValue result = mal_builtin_object_has_own_resolved(vm, target, key);
    mal_gc_unroot(&span);
    return result;
}

static MalValue mal_builtin_object_prototype_has_own_property(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    // Object.prototype.hasOwnProperty(V): ToPropertyKey(V) before ToObject(this).
    MalValue name = mal_builtin_object_arg(args, arg_count, 0);
    if (mal_object_string_ownership_operands(this_value, name))
        return mal_builtin_object_has_own_string(vm, mal_value_to_object(this_value), name);
    if (mal_object_symbol_ownership_operands(this_value, name))
        return mal_builtin_object_has_own_symbol(vm, mal_value_to_object(this_value), name);
    MalKey key;
    if (!mal_vm_to_property_query(vm, name, &key)) {
        return mal_value_new_undefined();
    }
    MalRootSpan span;
    mal_gc_root(&span, &key.value, 1);
    MalValue target = this_value;
    if (!mal_value_is_object(target)) {
        if (mal_value_is_nil(target)) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot convert undefined or null to object");
            mal_gc_unroot(&span);
            return MAL_VALUE_UNDEFINED;
        }
        target = mal_builtin_object_box_primitive(vm, target);
    }
    MalValue result = mal_builtin_object_has_own_resolved(vm, target, key);
    mal_gc_unroot(&span);
    return result;
}

MAL_DEFINE_NATIVE_DIRECT(mal_object_direct_has_own, mal_builtin_object_has_own, 2,
    mal_object_string_ownership_operands(first, second) || mal_object_symbol_ownership_operands(first, second))

MAL_DEFINE_NATIVE_DIRECT(mal_object_direct_has_own_property, mal_builtin_object_prototype_has_own_property, 1,
    mal_object_string_ownership_operands(receiver, first) || mal_object_symbol_ownership_operands(receiver, first))

MalValue mal_builtin_object_has_own_property_known(MalVm *vm, MalValue receiver, MalValue key) {
    if (mal_object_string_ownership_operands(receiver, key))
        return mal_builtin_object_has_own_string(vm, mal_value_to_object(receiver), key);
    if (mal_object_symbol_ownership_operands(receiver, key))
        return mal_builtin_object_has_own_symbol(vm, mal_value_to_object(receiver), key);
    if (!mal_value_is_string(key) || (receiver & MAL_VALUE_CLASS_MASK) != MAL_VALUE_CALLABLE)
        return mal_vm_call_known_native(vm, mal_builtin_object_prototype_has_own_property, receiver, &key, 1);
    MalValue roots[] = {receiver, key};
    MalRootSpan span;
    mal_gc_root(&span, roots, countof(roots));
    const MalValue present =
        mal_vm_call_known_native(vm, mal_builtin_object_prototype_has_own_property, receiver, &key, 1);
    // What a function gets when something asks for it is there after the question, so a row may say so.
    if (vm->completion.kind != MAL_COMPLETION_THROW) mal_vm_stub_note(vm, mal_value_to_object(receiver), key);
    mal_gc_unroot(&span);
    return present;
}

static MalValue mal_builtin_object_prototype_is_prototype_of(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    // 1. If V is not an Object, return false (before any this coercion).
    MalValue v = arg_count >= 1 ? args[0] : mal_value_new_undefined();
    if (!mal_value_is_object(v)) {
        return mal_value_new_boolean(false);
    }
    // 2. Let O be ? ToObject(this value): null/undefined throw, a primitive boxes.
    if (mal_value_is_nil(this_value)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Object.prototype.isPrototypeOf called on null or undefined");
        return mal_value_new_undefined();
    }
    MalValue o = mal_value_is_object(this_value) ? this_value : mal_builtin_object_box_primitive(vm, this_value);

    // 3. Walk V's prototype chain via [[GetPrototypeOf]] (proxy-aware).
    while (true) {
        MalValue prototype;
        if (mal_value_is_proxy_object(v)) {
            if (!mal_proxy_traps.get_prototype_of(vm, mal_value_to_proxy_object(v), &prototype)) {
                return mal_value_new_undefined();
            }
        } else {
            MalObject *p = mal_object_get_prototype(mal_value_to_object(v));
            prototype = p == nullptr ? mal_value_new_null() : mal_value_from_object(p);
        }
        if (mal_value_is_null(prototype)) {
            return mal_value_new_boolean(false);
        }
        if (mal_ops_same_value(prototype, o)) {
            return mal_value_new_boolean(true);
        }
        v = prototype;
    }
}

static MalValue mal_builtin_object_prototype_property_is_enumerable(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    // propertyIsEnumerable(V): ToPropertyKey(V), then ToObject(this); the result
    // is desc.[[Enumerable]] of O.[[GetOwnProperty]](P) (false when absent).
    MalKey key;
    if (!mal_vm_to_property_query(vm, mal_builtin_object_arg(args, arg_count, 0), &key)) {
        return mal_value_new_undefined();
    }
    MalRootSpan span;
    mal_gc_root(&span, &key.value, 1);
    MalValue target = this_value;
    if (!mal_value_is_object(target)) {
        if (mal_value_is_nil(target)) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot convert undefined or null to object");
            mal_gc_unroot(&span);
            return MAL_VALUE_UNDEFINED;
        }
        target = mal_builtin_object_box_primitive(vm, target);
    }

    bool present;
    MalPropertyDesc desc;
    bool ok = mal_builtin_object_get_own(vm, target, key, &present, &desc);
    mal_gc_unroot(&span);
    if (!ok) return MAL_VALUE_UNDEFINED;
    return mal_value_new_boolean(present && (desc.flags & MAL_PROPERTY_ENUMERABLE));
}

static MalValue mal_builtin_object_prototype_value_of(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) args;
    (void) arg_count;
    (void) new_target;
    (void) callee;
    // Returns ? ToObject(this value): null/undefined throw, a primitive boxes
    // into its wrapper, an object passes through.
    if (mal_value_is_nil(this_value)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Object.prototype.valueOf called on null or undefined");
        return mal_value_new_undefined();
    }
    if (mal_value_is_object(this_value)) {
        return this_value;
    }
    return mal_builtin_object_box_primitive(vm, this_value);
}

/** "[object Tag]" for a string tag; the caller keeps `tag` rooted. */
static bool mal_builtin_object_format_tag(MalVm *vm, MalString *tag, MalString **out) {
    MalString *parts[] = {
        mal_intrinsic_static_ascii(vm, "[object "),
        tag,
        mal_intrinsic_static_ascii(vm, "]"),
    };
    return mal_string_new_parts_checked(&vm->heap, parts, countof(parts), out);
}

/** Steps 15-16: a string tag replaces the built-in tag, which names a static result. */
static MalValue mal_builtin_object_to_string_result(
    MalVm *vm, MalValue tag, const byte *builtin_result
) {
    if (!mal_value_is_string(tag)) {
        return mal_value_from_string(mal_intrinsic_static_ascii(vm, builtin_result));
    }
    MalRootSpan span;
    mal_gc_root(&span, &tag, 1);
    MalString *text;
    bool ok = mal_builtin_object_format_tag(vm, mal_value_to_string(tag), &text);
    mal_gc_unroot(&span);
    if (!ok) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Invalid string length");
        return mal_value_new_undefined();
    }
    return mal_value_from_string(text);
}

// Out of line: a miss builds the tag from a local array of parts, whose frame and stack
// guard would otherwise land on every cached lookup.
static __attribute__((noinline)) MalValue mal_builtin_object_watched_tag_fill(
    MalVm *vm, const MalObject *prototype, MalToStringTagEntry *entry
) {
    MalKey key = mal_intrinsic_symbol_key(vm, MAL_INTRINSIC_SYMBOL_TO_STRING_TAG);
    MalValue result = mal_value_new_undefined();
    for (const MalObject *cursor = prototype; cursor != nullptr;
         cursor = mal_object_prototype(cursor)) {
        if (!cursor->watched_method_proto) {
            result = MAL_VALUE_EMPTY;
            break;
        }
        MalPropertyLookup own = mal_object_get_own(cursor, key);
        if (!own.present) continue;
        if (own.desc.flags & MAL_PROPERTY_ACCESSOR) {
            result = MAL_VALUE_EMPTY;
        } else if (mal_value_is_string(own.desc.value)) {
            // The watched holder keeps the tag alive while the result is built.
            MalString *text;
            result = mal_builtin_object_format_tag(vm, mal_value_to_string(own.desc.value), &text)
                ? mal_value_from_string(mal_property_atomize_string(vm, text))
                : MAL_VALUE_EMPTY;
        }
        break;
    }
    *entry = (MalToStringTagEntry) {.prototype = prototype, .result = result};
    return result;
}

/**
 * The result every receiver gets once its @@toStringTag lookup reaches the watched
 * `prototype`: the interned "[object Tag]" for a string-valued data tag, undefined
 * when the chain has no string tag, or empty when the tag is an accessor or the
 * chain leaves the watched objects. While watched methods are intact, no watched
 * object is reparented or gains, loses or redefines a well-known symbol, so the
 * answer holds for the rest of the run and the cache needs no invalidation.
 */
static inline MalValue mal_builtin_object_watched_tag_result(MalVm *vm, const MalObject *prototype) {
    // Entries are overwritten but never emptied, so an empty slot ends the search.
    // The short probe window keeps hot prototypes that hash to one slot from
    // evicting each other; a full window refills its home slot.
    u32 home = (u32) (((uptr) prototype * 0x9E3779B97F4A7C15ull) >> 32);
    MalToStringTagEntry *entry = nullptr;
    for (u32 probe = 0; probe < MAL_TO_STRING_TAG_CACHE_PROBES; probe++) {
        MalToStringTagEntry *candidate = &vm->to_string_tag_cache[
            (home + probe) & (MAL_TO_STRING_TAG_CACHE_CAPACITY - 1)];
        if (candidate->prototype == prototype) return candidate->result;
        if (candidate->prototype == nullptr) {
            entry = candidate;
            break;
        }
    }
    if (entry == nullptr) {
        entry = &vm->to_string_tag_cache[home & (MAL_TO_STRING_TAG_CACHE_CAPACITY - 1)];
    }
    return mal_builtin_object_watched_tag_fill(vm, prototype, entry);
}

/**
 * Steps 14-16 when Get(O, @@toStringTag) runs no code: O's own storage and its
 * unwatched ordinary prototypes are searched directly, and the first watched
 * prototype answers from the cache. Returns empty when the caller must perform
 * the Get. ToObject of a primitive is a fresh wrapper whose only own keys are a
 * String's indices and `length`, so its lookup starts at the intrinsic prototype.
 */
static MalValue mal_builtin_object_to_string_known(
    MalVm *vm, MalValue value, const byte *builtin_result
) {
    if (!mal_vm_watched_methods_intact(vm)) return MAL_VALUE_EMPTY;
    const MalObject *prototype;
    u8 primitive_kind = mal_vm_primitive_method_kind(value);
    if (primitive_kind != 0) {
        prototype = mal_value_to_object(
            vm->intrinsics[mal_vm_primitive_method_proto_slot(primitive_kind)]);
    } else {
        // These receivers keep every symbol-keyed own property in ordinary storage.
        if (!mal_value_is_heap_type(value, MAL_HEAP_OBJECT) &&
            !mal_value_is_heap_type(value, MAL_HEAP_ARRAY_OBJECT) &&
            !mal_value_is_heap_type(value, MAL_HEAP_PRIMITIVE_WRAPPER_OBJECT) &&
            !(mal_value_is_object(value) && mal_object_is_builtin_storage(mal_value_heap_type(value)))) {
            return MAL_VALUE_EMPTY;
        }
        MalKey key = mal_intrinsic_symbol_key(vm, MAL_INTRINSIC_SYMBOL_TO_STRING_TAG);
        const MalObject *cursor = mal_value_to_object(value);
        while (!cursor->watched_method_proto) {
            if (mal_object_shape(cursor)->inline_count != 0 || mal_object_overflow(cursor) != nullptr) {
                MalPropertyLookup own = mal_object_get_own(cursor, key);
                if (own.present) {
                    return own.desc.flags & MAL_PROPERTY_ACCESSOR
                        ? MAL_VALUE_EMPTY
                        : mal_builtin_object_to_string_result(vm, own.desc.value, builtin_result);
                }
            }
            cursor = mal_object_prototype(cursor);
            if (cursor == nullptr) {
                return mal_value_from_string(mal_intrinsic_static_ascii(vm, builtin_result));
            }
            // OrdinaryGet hands an exotic prototype the rest of the lookup.
            if (cursor->header.type != MAL_HEAP_OBJECT && !cursor->watched_method_proto) {
                return MAL_VALUE_EMPTY;
            }
        }
        prototype = cursor;
    }
    MalValue result = mal_builtin_object_watched_tag_result(vm, prototype);
    return mal_value_is_undefined(result)
        ? mal_value_from_string(mal_intrinsic_static_ascii(vm, builtin_result))
        : result;
}

static const byte *mal_builtin_object_wrapper_tag(MalPrimitiveWrapperKind kind) {
    // Symbol and BigInt wrappers get their customary names from @@toStringTag.
    switch (kind) {
        case MAL_PRIMITIVE_WRAPPER_STRING: return "[object String]";
        case MAL_PRIMITIVE_WRAPPER_NUMBER: return "[object Number]";
        case MAL_PRIMITIVE_WRAPPER_BOOLEAN: return "[object Boolean]";
        default: return "[object Object]";
    }
}

/**
 * When own symbol keys use ordinary storage and the lookup reaches a watched
 * prototype, its cached tag decides the result. Other receivers and observable
 * lookups take the full algorithm out of line.
 */
static inline MalValue mal_builtin_object_to_string_common(MalVm *vm, MalValue value) {
    if (!mal_vm_watched_methods_intact(vm)) return MAL_VALUE_EMPTY;
    const byte *tag;
    const MalObject *prototype;
    if (mal_value_is_heap_type(value, MAL_HEAP_OBJECT) ||
        mal_value_is_heap_type(value, MAL_HEAP_ARRAY_OBJECT) ||
        mal_value_is_heap_type(value, MAL_HEAP_PRIMITIVE_WRAPPER_OBJECT)) {
        const MalObject *object = mal_value_to_object(value);
        if (object->is_arguments || object->has_error_data || object->watched_method_proto) {
            return MAL_VALUE_EMPTY;
        }
        if ((mal_object_shape(object)->inline_count != 0 || mal_object_overflow(object) != nullptr) &&
            mal_object_get_own(
                object, mal_intrinsic_symbol_key(vm, MAL_INTRINSIC_SYMBOL_TO_STRING_TAG)).present) {
            return MAL_VALUE_EMPTY;
        }
        prototype = mal_object_prototype(object);
        if (prototype == nullptr || !prototype->watched_method_proto) return MAL_VALUE_EMPTY;
        if (object->header.type == MAL_HEAP_PRIMITIVE_WRAPPER_OBJECT) {
            tag = mal_builtin_object_wrapper_tag(((const MalPrimitiveWrapperObject *) object)->kind);
        } else {
            tag = object->header.type == MAL_HEAP_ARRAY_OBJECT ? "[object Array]" : "[object Object]";
        }
    } else {
        u8 primitive_kind = mal_vm_primitive_method_kind(value);
        if (primitive_kind == MAL_PRIM_KIND_STRING) {
            tag = "[object String]";
        } else if (primitive_kind == MAL_PRIM_KIND_NUMBER) {
            tag = "[object Number]";
        } else if (primitive_kind == MAL_PRIM_KIND_BOOLEAN) {
            tag = "[object Boolean]";
        } else {
            return MAL_VALUE_EMPTY;
        }
        prototype = mal_value_to_object(
            vm->intrinsics[mal_vm_primitive_method_proto_slot(primitive_kind)]);
    }
    MalValue result = mal_builtin_object_watched_tag_result(vm, prototype);
    if (mal_value_is_empty(result)) return MAL_VALUE_EMPTY;
    return mal_value_is_undefined(result)
        ? mal_value_from_string(mal_intrinsic_static_ascii(vm, tag))
        : result;
}

static __attribute__((noinline)) MalValue mal_builtin_object_to_string_full(
    MalVm *vm, MalValue this_value
) {
    const byte *tag = "[object Object]";
    // IsArray (step 4) is proxy-aware and runs before the @@toStringTag Get; a
    // revoked Proxy throws a TypeError here.
    bool is_array;
    if (!mal_vm_is_array(vm, this_value, &is_array)) {
        return mal_value_new_undefined();
    }

    if (mal_value_is_undefined(this_value)) {
        return mal_value_from_string(mal_intrinsic_static_ascii(vm, "[object Undefined]"));
    } else if (mal_value_is_null(this_value)) {
        return mal_value_from_string(mal_intrinsic_static_ascii(vm, "[object Null]"));
    } else if (is_array) {
        tag = "[object Array]";
    } else if (mal_value_is_object(this_value) && mal_value_to_object(this_value)->is_arguments) {
        tag = "[object Arguments]";
    } else if (mal_value_is_callable(this_value)) {
        tag = "[object Function]";
    } else if (mal_value_is_date_object(this_value)) {
        // The spec's builtin tag tracks the [[DateValue]] internal slot.
        tag = "[object Date]";
    } else if (mal_value_is_regexp_object(this_value)) {
        // The builtin tag tracks the [[RegExpMatcher]] internal slot.
        tag = "[object RegExp]";
    } else if (mal_builtin_value_has_error_data(vm, this_value)) {
        // The builtin tag tracks the [[ErrorData]] internal slot.
        tag = "[object Error]";
    } else if (mal_value_is_primitive_wrapper(this_value)) {
        tag = mal_builtin_object_wrapper_tag(mal_value_to_primitive_wrapper(this_value)->kind);
    } else if (mal_value_is_string(this_value)) {
        tag = "[object String]";
    } else if (mal_value_is_boolean(this_value)) {
        tag = "[object Boolean]";
    } else if (mal_value_is_int32(this_value) || mal_value_is_f64(this_value)) {
        tag = "[object Number]";
    }

    MalValue known = mal_builtin_object_to_string_known(vm, this_value, tag);
    if (!mal_value_is_empty(known)) return known;
    MalValue tag_value;
    if (!mal_vm_get_property(vm, this_value, mal_intrinsic_symbol_key(vm, MAL_INTRINSIC_SYMBOL_TO_STRING_TAG), &tag_value)) {
        return mal_value_new_undefined();
    }
    return mal_builtin_object_to_string_result(vm, tag_value, tag);
}

MalValue mal_builtin_object_prototype_to_string(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) args;
    (void) arg_count;
    (void) new_target;
    (void) callee;
    MalValue common = mal_builtin_object_to_string_common(vm, this_value);
    return mal_value_is_empty(common) ? mal_builtin_object_to_string_full(vm, this_value) : common;
}

/** The same for an object with internal state, or empty. Such an object is no Array and can't be called. */
static __attribute__((noinline)) MalValue mal_builtin_object_to_string_stateful(MalVm *vm, MalValue value) {
    if (!mal_value_is_object(value)) return MAL_VALUE_EMPTY;
    const MalHeapType type = mal_value_heap_type(value);
    if (!mal_object_is_builtin_storage(type)) return MAL_VALUE_EMPTY;
    return mal_builtin_object_to_string_known(vm, value, type == MAL_HEAP_DATE_OBJECT ? "[object Date]" :
        type == MAL_HEAP_REGEXP_OBJECT ? "[object RegExp]" : "[object Object]");
}

static MAL_COMPILED_CALL MalValue mal_object_direct_to_string(MAL_NATIVE_DIRECT_PARAMETERS) {
    MalValue known = mal_builtin_object_to_string_common(vm, receiver);
    if (!mal_value_is_empty(known)) return known;
    known = mal_builtin_object_to_string_stateful(vm, receiver);
    if (mal_value_is_empty(known)) MAL_NATIVE_DECLINE();
    MAL_COMPILED_RETURN(vm, known);
}

static MalValue mal_builtin_object_get_own_property_symbols(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;
    MalValue target = mal_builtin_object_arg(args, arg_count, 0);
    if (mal_value_is_nil(target)) {
        // ToObject rejects null and undefined.
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot convert undefined or null to object");
        return mal_value_new_undefined();
    }

    if (!mal_value_is_object(target)) {
        return mal_value_from_array_object(mal_intrinsic_new_array(vm, 0));
    }
    if (mal_value_heap_type(target) == MAL_HEAP_OBJECT || mal_value_is_array_object(target)) {
        return mal_builtin_object_collect_plain_symbols(
            vm, mal_value_to_object(target));
    }

    MalValue roots[2] = {
        target,
        mal_value_from_array_object(mal_intrinsic_new_array(vm, 0)),
    };

    MalRootSpan roots_span;
    mal_gc_root(&roots_span, roots, countof(roots));
    MalRootedKeySnapshot keys;
    mal_rooted_key_snapshot_init(&keys);
    mal_gc_native_rooted_begin(vm);
    bool ok = mal_rooted_key_snapshot_own_keys(vm, roots[0], &keys);
    MalArrayObject *result = mal_value_to_array_object(roots[1]);
    if (ok && keys.count <= UINT32_MAX) {
        (void) mal_array_object_fresh_dense_reserve_exact(
            result, (u32) keys.count);
    }
    u32 count = 0;
    for (usize i = 0; ok && i < keys.count; i++) {
        if (keys.keys[i].kind == MAL_KEY_SYMBOL) {
            mal_array_object_store(
                result, mal_key_index(count++), keys.keys[i].value);
        }
    }

    MalValue value = ok ? roots[1] : mal_value_new_undefined();
    mal_gc_native_rooted_end(vm);
    mal_rooted_key_snapshot_dispose(&keys);
    mal_gc_unroot(&roots_span);
    return value;
}

static MalValue mal_builtin_object_from_entries(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;
    (void) new_target;
    (void) callee;

    // A missing argument throws through GetIterator on undefined.
    MalIteratorRecord record;
    if (!mal_vm_get_iterator(vm, arg_count >= 1 ? args[0] : mal_value_new_undefined(), &record)) {
        return mal_value_new_undefined();
    }
    MalIteratorObject *dense_array_cursor =
        mal_vm_iterator_dense_array_cursor(&record);

    MalValue roots[5] = {
        mal_value_from_object(mal_intrinsic_new_object(vm)),
        mal_value_new_undefined(), // current entry
        mal_value_new_undefined(), // entry key
        mal_value_new_undefined(), // entry value
        mal_value_new_undefined(), // canonical property-key value
    };
    MalRootSpan record_span, roots_span;
    mal_gc_root(&record_span, &record.iterator, 2);
    mal_gc_root(&roots_span, roots, countof(roots));
    mal_gc_native_rooted_begin(vm);
    MalValue ret = mal_value_new_undefined();

    while (true) {
        bool done;
        bool borrowed_pair = mal_vm_iterator_step_collection_entry_pair(
            vm, &record, &roots[2], &roots[3], &done);
        if (!borrowed_pair) {
            // An Array entries getter can throw after advancing; never replay that step.
            if (vm->completion.kind != MAL_COMPLETION_NORMAL) goto done;
            bool stepped = dense_array_cursor != nullptr
                ? mal_vm_iterator_step_dense_array_cursor(
                    vm, dense_array_cursor, &record, &roots[1], &done)
                : mal_vm_iterator_step(vm, &record, &roots[1], &done);
            if (!stepped) goto done;
        }

        if (done) {
            ret = roots[0];
            goto done;
        }

        if (!borrowed_pair) {
            if (!mal_value_is_object(roots[1])) {
                mal_error_throw_type_words(vm, "Iterator value %1 is not an entry object", roots[1], roots[1]);
                mal_vm_iterator_close(vm, &record);
                goto done;
            }

            bool dense_pair = mal_value_is_array_object(roots[1]) &&
                mal_array_object_dense_pair(
                    mal_value_to_array_object(roots[1]), &roots[2], &roots[3]);
            if (!dense_pair) {
                if (!mal_vm_get_property(
                        vm, roots[1], mal_key_index(0), &roots[2]) ||
                    !mal_vm_get_property(
                        vm, roots[1], mal_key_index(1), &roots[3])) {
                    mal_vm_iterator_close(vm, &record);
                    goto done;
                }
            }
        }

        MalKey key;
        if (!mal_vm_to_property_key(vm, roots[2], &key)) {
            mal_vm_iterator_close(vm, &record);
            goto done;
        }
        roots[4] = key.value;

        // CreateDataPropertyOrThrow: in particular, "__proto__" is an own data
        // property and must not invoke Object.prototype's legacy setter.
        MalPropertyDesc desc = mal_intrinsic_data_desc(
            roots[3],
            MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE |
                MAL_PROPERTY_CONFIGURABLE);
        if (mal_object_define_own(mal_value_to_object(roots[0]), key, &desc) !=
            MAL_DEFINE_OWN_APPLIED) {
            mal_vm_throw_error(
                vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                "Cannot create property on result object");
            mal_vm_iterator_close(vm, &record);
            goto done;
        }
    }

done:
    mal_gc_native_rooted_end(vm);
    mal_gc_unroot(&roots_span);
    mal_gc_unroot(&record_span);
    return ret;
}

static MalValue mal_builtin_object_group_by(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;

    if (arg_count < 2 || !mal_value_is_callable(args[1])) {
        mal_error_throw_callback(vm, args, arg_count, 1);
        return mal_value_new_undefined();
    }

    // An Array whose iteration nothing can observe skips its %ArrayIterator%; the
    // record's iterator slot then roots the Array the cursor reads.
    MalDeferredValuesCursor cursor;
    MalIteratorRecord record;
    if (mal_vm_deferred_array_values_begin(vm, args[0], &cursor)) {
        record = (MalIteratorRecord) {.iterator = args[0], .next_method = mal_value_new_undefined()};
    } else if (!mal_vm_get_iterator(vm, args[0], &record)) {
        return mal_value_new_undefined();
    }

    // Groups live on a null-prototype object. The iterator, callback, result,
    // current value/key, and new group are all live across user re-entry.
    MalValue roots[5] = {
        mal_value_from_object(mal_object_new(&vm->heap, nullptr)),
        args[1],
        mal_value_new_undefined(), // current element
        mal_value_new_undefined(), // callback result / property key
        mal_value_new_undefined(), // current group
    };
    MalRootSpan record_span, roots_span;
    mal_gc_root(&record_span, &record.iterator, 2);
    mal_gc_root(&roots_span, roots, countof(roots));
    mal_gc_native_rooted_begin(vm);
    MalExactScriptCall runtime_callback;
    bool nominated = (vm->exact_script_call == nullptr ||
        vm->exact_script_call->callee != roots[1]) &&
        mal_vm_prepare_builtin_callback(vm, roots[1], &runtime_callback);
    if (nominated) {
        vm->exact_script_call = &runtime_callback;
    }
    MalValue ret = mal_value_new_undefined();
    f64 index = 0.0;
    while (true) {
        if (index >= MAL_NUMBER_MAX_SAFE_INTEGER) {
            mal_vm_throw_error(
                vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                "Object.groupBy exceeded the maximum safe index");
            if (cursor.active) mal_vm_deferred_values_close(vm, record.iterator, &cursor, false);
            else mal_vm_iterator_close(vm, &record);
            goto done;
        }

        bool done;
        if (!(cursor.active
                ? mal_vm_deferred_values_step(vm, record.iterator, &cursor, &roots[2], &done)
                : mal_vm_iterator_step(vm, &record, &roots[2], &done))) {
            goto done;
        }

        if (done) {
            ret = roots[0];
            goto done;
        }

        MalValue callback_args[] = {roots[2], mal_ops_number_value(index)};
        MalCompletion completion = mal_vm_call_builtin_callback(
            vm, roots[1], mal_value_new_undefined(), callback_args, 2);
        if (completion.kind != MAL_COMPLETION_NORMAL) {
            vm->completion = completion;
            if (cursor.active) mal_vm_deferred_values_close(vm, record.iterator, &cursor, false);
            else mal_vm_iterator_close(vm, &record);
            goto done;
        }
        roots[3] = completion.value;

        MalKey key;
        if (!mal_vm_to_property_key(vm, roots[3], &key)) {
            if (cursor.active) mal_vm_deferred_values_close(vm, record.iterator, &cursor, false);
            else mal_vm_iterator_close(vm, &record);
            goto done;
        }
        roots[3] = key.value;

        MalObject *result = mal_value_to_object(roots[0]);
        MalPropertyLookup existing = mal_object_get_own(result, key);
        MalArrayObject *group;
        if (existing.present) {
            group = mal_value_to_array_object(existing.desc.value);
            roots[4] = existing.desc.value;
        } else {
            group = mal_intrinsic_new_array(vm, 0);
            roots[4] = mal_value_from_array_object(group);
            MalPropertyDesc desc = mal_intrinsic_data_desc(
                roots[4],
                MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE |
                    MAL_PROPERTY_CONFIGURABLE);
            if (mal_object_define_own(result, key, &desc) != MAL_DEFINE_OWN_APPLIED) {
                mal_vm_throw_error(
                    vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                    "Cannot create Object.groupBy result property");
                if (cursor.active) mal_vm_deferred_values_close(vm, record.iterator, &cursor, false);
                else mal_vm_iterator_close(vm, &record);
                goto done;
            }
        }

        if (!mal_array_object_fresh_dense_append(group, roots[2])) {
            mal_array_object_store(
                group,
                mal_key_index(mal_array_object_length(group)),
                roots[2]);
        }
        index += 1.0;
    }

done:
    if (nominated) vm->exact_script_call = runtime_callback.previous;
    mal_gc_native_rooted_end(vm);
    mal_gc_unroot(&roots_span);
    mal_gc_unroot(&record_span);
    return ret;
}

/**
 * Resolve the object whose chain serves property lookups for this receiver:
 * the object itself, or the wrapper prototype for primitives.
 */
static MalObject *mal_builtin_object_receiver_holder(MalVm *vm, MalValue this_value) {
    if (mal_value_is_object(this_value)) {
        return mal_value_to_object(this_value);
    }
    if (mal_value_is_string(this_value)) {
        return mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_STRING_PROTOTYPE]);
    }
    if (mal_value_is_boolean(this_value)) {
        return mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_BOOLEAN_PROTOTYPE]);
    }
    if (mal_value_is_int32(this_value) || mal_value_is_f64(this_value)) {
        return mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_NUMBER_PROTOTYPE]);
    }
    if (mal_value_is_symbol(this_value)) {
        return mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_SYMBOL_PROTOTYPE]);
    }
    if (mal_value_is_bigint(this_value)) {
        return mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_BIGINT_PROTOTYPE]);
    }

    return nullptr;
}

static MalValue mal_builtin_object_prototype_to_locale_string(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) args;
    (void) arg_count;
    if (mal_value_is_nil(this_value)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Object.prototype.toLocaleString called on null or undefined");
        return mal_value_new_undefined();
    }

    MalValue to_string = mal_value_new_undefined();
    if (!mal_vm_get_property(
            vm, this_value, mal_intrinsic_string_key(vm, "toString"), &to_string)) {
        return mal_value_new_undefined();
    }

    if (!mal_value_is_callable(to_string)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "this.toString is not a function");
        return mal_value_new_undefined();
    }

    MalCompletion completion = mal_vm_call_value(vm, to_string, this_value, nullptr, 0);
    if (completion.kind != MAL_COMPLETION_NORMAL) {
        vm->completion = completion;
        return mal_value_new_undefined();
    }

    return completion.value;
}

static MalValue mal_builtin_object_proto_getter(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) args;
    (void) arg_count;
    if (mal_value_is_nil(this_value)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot convert undefined or null to object");
        return mal_value_new_undefined();
    }

    if (mal_value_is_object(this_value)) {
        // get __proto__ is O.[[GetPrototypeOf]](): a proxy runs its trap (which
        // may throw — propagate it).
        if (mal_value_is_proxy_object(this_value)) {
            MalValue prototype;
            if (!mal_proxy_traps.get_prototype_of(vm, mal_value_to_proxy_object(this_value), &prototype)) {
                return mal_value_new_undefined();
            }
            return prototype;
        }
        MalObject *prototype = mal_object_get_prototype(mal_value_to_object(this_value));
        return prototype != nullptr ? mal_value_from_object(prototype) : mal_value_new_null();
    }

    // Primitive receivers answer with their wrapper prototype.
    MalObject *holder = mal_builtin_object_receiver_holder(vm, this_value);
    return holder != nullptr ? mal_value_from_object(holder) : mal_value_new_null();
}

static MalValue mal_builtin_object_proto_setter(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    if (mal_value_is_nil(this_value)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot convert undefined or null to object");
        return mal_value_new_undefined();
    }

    if (!mal_value_is_object(this_value) || arg_count < 1) {
        return mal_value_new_undefined();
    }

    if (!mal_value_is_object(args[0]) && !mal_value_is_null(args[0])) {
        return mal_value_new_undefined();
    }

    // B.2.2.1.2: O.[[SetPrototypeOf]](V). A proxy runs its trap (which may throw,
    // and reports success/failure); a failed set (non-extensible target, a cycle,
    // or a refusing trap) throws.
    if (mal_value_is_proxy_object(this_value)) {
        bool success;
        if (!mal_proxy_traps.set_prototype_of(vm, mal_value_to_proxy_object(this_value), args[0], &success)) {
            return mal_value_new_undefined();
        }
        if (!success) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot set prototype of object");
        }
        return mal_value_new_undefined();
    }

    MalObject *prototype = mal_value_is_object(args[0]) ? mal_value_to_object(args[0]) : nullptr;
    if (!mal_object_set_prototype(mal_value_to_object(this_value), prototype)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot set prototype of non-extensible object");
    }

    return mal_value_new_undefined();
}

/**
 * Annex B __defineGetter__/__defineSetter__: define one accessor slot,
 * keeping the other slot when redefining over an existing accessor.
 */
static MalValue mal_builtin_object_prototype_define_accessor(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, bool is_setter) {
    // 1. Let O be ? ToObject(this value): null/undefined throw, primitives box.
    if (mal_value_is_nil(this_value)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Object.prototype.__defineGetter__/__defineSetter__ called on null or undefined");
        return mal_value_new_undefined();
    }
    MalValue object_value = mal_value_is_object(this_value) ? this_value : mal_builtin_object_box_primitive(vm, this_value);

    // 2. If the getter/setter is not callable, throw.
    if (arg_count < 2 || !mal_value_is_callable(args[1])) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, is_setter ? "Setter must be a function" : "Getter must be a function");
        return mal_value_new_undefined();
    }

    // 3. key = ? ToPropertyKey(P).
    MalKey key;
    if (!mal_vm_to_property_key(vm, args[0], &key)) {
        return mal_value_new_undefined();
    }

    // 4. DefinePropertyOrThrow on a Proxy routes through its defineProperty trap.
    if (mal_value_is_proxy_object(object_value)) {
        MalObject *descriptor = mal_intrinsic_new_object(vm);
        MalPropertyFlags flags = MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE;
        mal_intrinsic_define_data(vm, descriptor, is_setter ? "set" : "get", args[1], flags);
        mal_intrinsic_define_data(vm, descriptor, "enumerable", mal_value_new_boolean(true), flags);
        mal_intrinsic_define_data(vm, descriptor, "configurable", mal_value_new_boolean(true), flags);
        mal_proxy_traps.define_own_property(vm, mal_value_to_proxy_object(object_value), key, mal_value_from_object(descriptor));
        return mal_value_new_undefined();
    }

    MalObject *object = mal_value_to_object(object_value);
    MalPropertyDesc desc = {
        .flags = MAL_PROPERTY_ACCESSOR | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE,
        .value = mal_value_new_undefined(),
        .getter = mal_value_new_undefined(),
        .setter = mal_value_new_undefined(),
    };

    MalPropertyLookup existing = mal_object_get_own(object, key);
    if (existing.present && (existing.desc.flags & MAL_PROPERTY_ACCESSOR)) {
        desc.getter = existing.desc.getter;
        desc.setter = existing.desc.setter;
    }

    if (is_setter) {
        desc.setter = args[1];
    } else {
        desc.getter = args[1];
    }

    if (mal_object_define_own_script(object, key, &desc) == MAL_DEFINE_OWN_REJECTED) {
        mal_error_throw_refused(vm, mal_value_from_object(object), key, MAL_REFUSED_DEFINE);
    }

    return mal_value_new_undefined();
}

static MalValue mal_builtin_object_prototype_define_getter(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    return mal_builtin_object_prototype_define_accessor(vm, this_value, args, arg_count, false);
}

static MalValue mal_builtin_object_prototype_define_setter(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    return mal_builtin_object_prototype_define_accessor(vm, this_value, args, arg_count, true);
}

/**
 * Annex B __lookupGetter__/__lookupSetter__: walk the prototype chain for an
 * accessor property and answer with the requested slot.
 */
static MalValue mal_builtin_object_prototype_lookup_accessor(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, bool is_setter) {
    if (mal_value_is_nil(this_value)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot convert undefined or null to object");
        return mal_value_new_undefined();
    }

    MalValue object = mal_value_is_object(this_value) ? this_value : mal_builtin_object_box_primitive(vm, this_value);
    MalValue roots[] = {object, MAL_VALUE_UNDEFINED};
    MalRootSpan span;
    mal_gc_root(&span, roots, countof(roots));
    MalKey key;
    if (!mal_vm_to_property_query(vm, mal_builtin_object_arg(args, arg_count, 0), &key)) {
        mal_gc_unroot(&span);
        return mal_value_new_undefined();
    }

    roots[1] = key.value;
    // Walk the prototype chain via [[GetOwnProperty]]/[[GetPrototypeOf]]
    // (proxy-aware): an abrupt completion from a trap propagates.
    while (true) {
        bool present;
        MalPropertyDesc desc;
        if (!mal_vm_get_own_property(vm, object, key, &present, &desc)) {
            mal_gc_unroot(&span);
            return mal_value_new_undefined();
        }
        if (present) {
            if (!(desc.flags & MAL_PROPERTY_ACCESSOR)) {
                mal_gc_unroot(&span);
                return mal_value_new_undefined();
            }
            mal_gc_unroot(&span);
            return is_setter ? desc.setter : desc.getter;
        }

        MalValue prototype;
        if (mal_value_is_proxy_object(object)) {
            if (!mal_proxy_traps.get_prototype_of(vm, mal_value_to_proxy_object(object), &prototype)) {
                mal_gc_unroot(&span);
                return mal_value_new_undefined();
            }
        } else {
            MalObject *p = mal_object_get_prototype(mal_value_to_object(object));
            prototype = p == nullptr ? mal_value_new_null() : mal_value_from_object(p);
        }
        if (mal_value_is_null(prototype)) {
            mal_gc_unroot(&span);
            return mal_value_new_undefined();
        }
        object = prototype;
        roots[0] = prototype;
    }
}

static MalValue mal_builtin_object_prototype_lookup_getter(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    return mal_builtin_object_prototype_lookup_accessor(vm, this_value, args, arg_count, false);
}

static MalValue mal_builtin_object_prototype_lookup_setter(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    return mal_builtin_object_prototype_lookup_accessor(vm, this_value, args, arg_count, true);
}

// An ordinary object and an Array have integrity that is read and set in place.
static bool mal_object_integrity_in_place(MalValue value) {
    return mal_value_is_heap_type(value, MAL_HEAP_OBJECT) || mal_value_is_array_object(value);
}

static MAL_COMPILED_CALL MalValue mal_object_direct_freeze(MAL_NATIVE_DIRECT_PARAMETERS) {
    if (count > ~1) MAL_NATIVE_DECLINE();
    if (mal_value_is_object(first)) {
        if (!mal_object_integrity_in_place(first)) MAL_NATIVE_DECLINE();
        mal_object_set_integrity_level(mal_value_to_object(first), true);
    }
    return first;
}

static MAL_COMPILED_CALL MalValue mal_object_direct_is_frozen(MAL_NATIVE_DIRECT_PARAMETERS) {
    if (count > ~1) MAL_NATIVE_DECLINE();
    if (!mal_value_is_object(first)) return MAL_VALUE_TRUE;
    if (!mal_object_integrity_in_place(first)) MAL_NATIVE_DECLINE();
    const MalObject *object = mal_value_to_object(first);
    return mal_value_new_boolean(!object->extensible && mal_builtin_object_storage_has_integrity(object, true));
}

// No names at all, or those that a layout has listed before, without one that only the object has.
static bool mal_object_keys_listed(MalValue value) {
    if (!mal_value_is_heap_type(value, MAL_HEAP_OBJECT)) return false;
    const MalObject *object = mal_value_to_object(value);
    const MalShape *shape = mal_object_shape(object);
    return (shape->inline_count == 0 || shape->for_in_keys != nullptr) && !mal_object_has_public_overflow(object);
}

MAL_DEFINE_NATIVE_LEAF(mal_object_direct_keys, 1, mal_object_keys_listed(first))

static MAL_COMPILED_CALL MalValue mal_object_direct_constructor(MAL_NATIVE_DIRECT_PARAMETERS) {
    if (count > ~1 || !mal_value_is_object(first)) MAL_NATIVE_DECLINE();
    return first;
}

#define MAL_OBJECT_MEMBERS_1(X) \
    X(object_members_1_defineProperties, "defineProperties", 2, mal_builtin_object_define_properties) \
    X(object_members_1_getOwnPropertyDescriptor, "getOwnPropertyDescriptor", 2, mal_builtin_object_get_own_property_descriptor) \
    X(object_members_1_getOwnPropertyDescriptors, "getOwnPropertyDescriptors", 1, mal_builtin_object_get_own_property_descriptors) \
    X(object_members_1_getOwnPropertyNames, "getOwnPropertyNames", 1, mal_builtin_object_get_own_property_names) \
    X(object_members_1_getOwnPropertySymbols, "getOwnPropertySymbols", 1, mal_builtin_object_get_own_property_symbols) \
    X(object_members_1_keys, "keys", 1, mal_builtin_object_keys, mal_object_direct_keys) \
    X(object_members_1_values, "values", 1, mal_builtin_object_values) \
    X(object_members_1_entries, "entries", 1, mal_builtin_object_entries) \
    X(object_members_1_assign, "assign", 2, mal_builtin_object_assign) \
    X(object_members_1_create, "create", 2, mal_builtin_object_create, mal_object_direct_create) \
    X(object_members_1_getPrototypeOf, "getPrototypeOf", 1, mal_builtin_object_get_prototype_of, \
        mal_object_direct_get_prototype_of) \
    X(object_members_1_setPrototypeOf, "setPrototypeOf", 2, mal_builtin_object_set_prototype_of) \
    X(object_members_1_preventExtensions, "preventExtensions", 1, mal_builtin_object_prevent_extensions) \
    X(object_members_1_isExtensible, "isExtensible", 1, mal_builtin_object_is_extensible) \
    X(object_members_1_freeze, "freeze", 1, mal_builtin_object_freeze, mal_object_direct_freeze) \
    X(object_members_1_isFrozen, "isFrozen", 1, mal_builtin_object_is_frozen, mal_object_direct_is_frozen) \
    X(object_members_1_seal, "seal", 1, mal_builtin_object_seal) \
    X(object_members_1_isSealed, "isSealed", 1, mal_builtin_object_is_sealed) \
    X(object_members_1_is, "is", 2, mal_builtin_object_is, mal_object_direct_is) \
    X(object_members_1_hasOwn, "hasOwn", 2, mal_builtin_object_has_own, mal_object_direct_has_own) \
    X(object_members_1_fromEntries, "fromEntries", 1, mal_builtin_object_from_entries) \
    X(object_members_1_groupBy, "groupBy", 2, mal_builtin_object_group_by)
MAL_DEFINE_BUILTIN_MEMBER_GROUP(object_members_1, MAL_OBJECT_MEMBERS_1)
#undef MAL_OBJECT_MEMBERS_1

#define MAL_OBJECT_MEMBERS_2(X) \
    X(object_members_2_hasOwnProperty, "hasOwnProperty", 1, mal_builtin_object_prototype_has_own_property, \
        mal_object_direct_has_own_property) \
    X(object_members_2_isPrototypeOf, "isPrototypeOf", 1, mal_builtin_object_prototype_is_prototype_of) \
    X(object_members_2_propertyIsEnumerable, "propertyIsEnumerable", 1, mal_builtin_object_prototype_property_is_enumerable) \
    X(object_members_2_valueOf, "valueOf", 0, mal_builtin_object_prototype_value_of) \
    X(object_members_2_toString, "toString", 0, mal_builtin_object_prototype_to_string, \
        mal_object_direct_to_string) \
    X(object_members_2_toLocaleString, "toLocaleString", 0, mal_builtin_object_prototype_to_locale_string) \
    X(object_members_2___defineGetter__, "__defineGetter__", 2, mal_builtin_object_prototype_define_getter) \
    X(object_members_2___defineSetter__, "__defineSetter__", 2, mal_builtin_object_prototype_define_setter) \
    X(object_members_2___lookupGetter__, "__lookupGetter__", 1, mal_builtin_object_prototype_lookup_getter) \
    X(object_members_2___lookupSetter__, "__lookupSetter__", 1, mal_builtin_object_prototype_lookup_setter)
MAL_DEFINE_BUILTIN_MEMBER_GROUP(object_members_2, MAL_OBJECT_MEMBERS_2)
#undef MAL_OBJECT_MEMBERS_2

MAL_RARELY_RUN void mal_builtin_object_install(MalVm *vm) {
    MalObject *prototype = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]);
    // %Object.prototype% is an immutable-prototype exotic object: its [[Prototype]]
    // (null) can never be reassigned.
    prototype->immutable_prototype = true;
    MalNativeFunctionObject *constructor = mal_intrinsic_direct_function(
        vm, mal_intrinsic_ascii(vm, "Object"), 1,
        mal_builtin_object_constructor, mal_object_direct_constructor);
    MalObject *constructor_object = (MalObject *) constructor;
    vm->intrinsics[MAL_INTRINSIC_OBJECT_CONSTRUCTOR] = mal_value_from_native_function_object(constructor);

    mal_intrinsic_define_data(vm, constructor_object, "prototype", vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE], MAL_PROPERTY_NONE);
    mal_intrinsic_define_data(vm, prototype, "constructor", vm->intrinsics[MAL_INTRINSIC_OBJECT_CONSTRUCTOR], MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);

    mal_intrinsic_define_method_n(vm, constructor_object, "defineProperty", 3, mal_builtin_object_define_property);
    mal_builtin_members_define(vm, constructor_object, MAL_BUILTIN_MEMBER_object_members_1);

    mal_builtin_members_define(vm, prototype, MAL_BUILTIN_MEMBER_object_members_2);

    // Annex B __proto__ is an accessor pair on Object.prototype.
    mal_intrinsic_define_accessor_n(
        vm, prototype, mal_intrinsic_string_key(vm, "__proto__"),
        "get __proto__", 0, mal_builtin_object_proto_getter,
        "set __proto__", 1, mal_builtin_object_proto_setter,
        MAL_PROPERTY_CONFIGURABLE);
}

#include "generated/known_native_builtin_object_c.inc"

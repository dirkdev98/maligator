#include "pack_installers.h"
#include "pack_state.h"

#include "gc.h"
#include "gc_process.h"
#include "utf8.h"
#include "vm_ops.h"

#include <stdio.h>
#include <stdlib.h>

typedef struct MalPocFunctionSource {
    void *binding;
    void (*release_binding)(void *);
    MalValue text;
    MalValue importer;
    i32 function;
    MalVm *vm;
    /* What the registration counts toward the VM's budget until it is reclaimed. */
    usize charged;
    MalValue *strings;
    i32 string_count;
#if MAL_REALMS
    /* A module registration's namespace objects by module identity; see mal_poc_registered_namespace. */
    MalValue namespaces;
#endif
} MalPocFunctionSource;

static void mal_poc_mark_portable(MalDynamicCode *code) {
    MalPocIsolateState *state = code->state;
    mal_gc_mark_values(state->function_values, code->image.function_count);
    mal_gc_mark_values(state->evaluations, 2 * code->image.function_count);
    mal_gc_mark_values(state->cells, state->cell_count);
    MalPocFunctionSource *source = state->owner;
    mal_gc_mark_values(&source->text, 1);
    mal_gc_mark_values(&source->importer, 1);
    mal_gc_mark_values(source->strings, source->string_count);
#if MAL_REALMS
    mal_gc_mark_values(&source->namespaces, 1);
#endif
}

static void release_portable_owner(void *owner) {
    MalPocFunctionSource *source = owner;
    mal_poc_release_code(source->vm, source->charged);
    source->release_binding(source->binding);
    free(source);
}

void mal_poc_charge_code(MalVm *vm, size_t bytes) {
    mal_heap_charge_external(&vm->heap, bytes);
    mal_heap_code_acquire(&vm->heap, bytes);
}

void mal_poc_release_code(MalVm *vm, size_t bytes) {
    mal_heap_code_release(&vm->heap, bytes);
    mal_gc_process_release(bytes);
}

void mal_poc_set_function_source(MalVm *vm, i32 function, MalValue text) {
    MalDynamicCode *code = mal_vm_dynamic_code(vm, function);
    if (code == nullptr || code->mark_state != mal_poc_mark_portable) abort();
    MalPocIsolateState *state = code->state;
    MalPocFunctionSource *source = state->owner;
    source->function = function;
    source->text = text;
    mal_gc_card(&code->header, text);
}

MalValue mal_poc_function_source(MalVm *vm, i32 function) {
    MalDynamicCode *code = mal_vm_dynamic_code(vm, function);
    if (code == nullptr || code->mark_state != mal_poc_mark_portable) return MAL_VALUE_UNDEFINED;
    MalPocIsolateState *state = code->state;
    const MalPocFunctionSource *source = state->owner;
    return source->function == function ? source->text : MAL_VALUE_UNDEFINED;
}

MalValue mal_poc_portable_importer(MalVm *vm, i32 function) {
    MalDynamicCode *code = mal_vm_dynamic_code(vm, function);
    if (code == nullptr || code->mark_state != mal_poc_mark_portable) return MAL_VALUE_UNDEFINED;
    MalPocIsolateState *state = code->state;
    return ((MalPocFunctionSource *) state->owner)->importer;
}

void mal_poc_set_portable_importer(MalValue registration, MalValue importer) {
    MalDynamicCode *code = (MalDynamicCode *) mal_value_to_heap(registration);
    MalPocIsolateState *state = code->state;
    ((MalPocFunctionSource *) state->owner)->importer = importer;
    mal_gc_card(&code->header, importer);
}

#if MAL_REALMS
MalValue mal_poc_registered_namespace(MalVm *vm, MalValue registration, MalValue id, bool create) {
    MalDynamicCode *code = (MalDynamicCode *) mal_value_to_heap(registration);
    MalPocFunctionSource *source = ((MalPocIsolateState *) code->state)->owner;
    MalKey key;
    if (!mal_value_is_string(id) || !mal_vm_value_to_property_key(vm, id, &key)) {
        if (vm->completion.kind != MAL_COMPLETION_THROW)
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Invalid module namespace identity");
        return MAL_VALUE_UNDEFINED;
    }
    if (mal_value_is_object(source->namespaces)) {
        MalPropertyLookup found = mal_object_get_own(mal_value_to_object(source->namespaces), key);
        if (found.present) return found.desc.value;
    }
    if (!create) return MAL_VALUE_UNDEFINED;
    if (!mal_value_is_object(source->namespaces)) {
        source->namespaces = mal_value_from_object(mal_object_new(&vm->heap, nullptr));
        mal_gc_card(&code->header, source->namespaces);
    }
    MalValue value = mal_vm_op_create_module_namespace(vm, -1, 0, nullptr, nullptr);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;
    MalRootSpan root;
    mal_gc_root(&root, &value, 1);
    bool stored = mal_object_set(mal_value_to_object(source->namespaces), key, value);
    mal_gc_unroot(&root);
    if (stored) return value;
    mal_vm_throw_allocation_error(vm);
    return MAL_VALUE_UNDEFINED;
}
#endif

static void mal_poc_release_portable(MalDynamicCode *code) {
    MalPocIsolateState *state = code->state;
    for (i32 i = 0; i < code->image.function_count; i++) {
        const MalPocDefinition *row = code->definitions[i];
        MalPocSite *sites = state->blocks[i];
        for (i32 site = 0; site < row->site_count; site++)
            mal_object_unregister_prototype_cache(sites[site].cache);
        free((void *) code->image.files[i]);
        MalClosureMetadata *metadata = &code->metadata[i];
        if (metadata->named != metadata) free(metadata->named);
    }
    free(state->positions);
    free(state->evaluations);
    free(state->module_cells);
    free(state->cells);
    free(state->function_values);
    free(state->storage);
    state->release_owner(state->owner);
    free(state);
    free(code->metadata);
    free((void *) code->image.functions);
    free((void *) code->image.files);
    free((void *) code->image.source_positions);
}

bool mal_poc_portable_installer_available(const char *name) {
    for (i32 i = 0; i < mal_poc_installer_count; i++) {
        if (strcmp(mal_poc_installer_rows[i]->name, name) == 0) return true;
    }
    return false;
}

void mal_poc_eval_declarations(MalVm *vm, MalValue flags, const MalValue *entries, int32_t count) {
    for (i32 index = 0; index < count; index++) {
        const MalValue *entry = &entries[index * 3];
        if (!mal_value_is_int32(entry[0]) || !mal_value_is_string(entry[1])) abort();
        i32 kind = mal_value_to_i32(entry[0]);
        if (kind == MAL_POC_SCRIPT_BLOCK_FUNCTION) {
            if (!mal_value_is_object(flags)) abort();
        } else if (kind != MAL_POC_SCRIPT_FUNCTION && kind != MAL_POC_SCRIPT_VAR) abort();
    }
#define MAL_POC_ENTRY_KIND(index) mal_value_to_i32(entries[(index) * 3])
#define MAL_POC_ENTRY_NAME(index) mal_value_to_string(entries[(index) * 3 + 1])
#define MAL_POC_FAILED() (vm->completion.kind == MAL_COMPLETION_THROW)
    for (i32 index = 0; index < count; index++) {
        if (MAL_POC_ENTRY_KIND(index) != MAL_POC_SCRIPT_BLOCK_FUNCTION)
            mal_vm_check_global_var_name(vm, MAL_POC_ENTRY_NAME(index));
        if (MAL_POC_FAILED()) return;
    }
    for (i32 index = count - 1; index >= 0; index--) {
        if (MAL_POC_ENTRY_KIND(index) == MAL_POC_SCRIPT_FUNCTION)
            mal_vm_declare_global(vm, MAL_GLOBAL_DECLARATION_FUNCTION_CHECK,
                MAL_POC_ENTRY_NAME(index), MAL_VALUE_UNDEFINED, true);
        if (MAL_POC_FAILED()) return;
    }
    for (i32 index = 0; index < count; index++) {
        if (MAL_POC_ENTRY_KIND(index) == MAL_POC_SCRIPT_VAR)
            mal_vm_declare_global(vm, MAL_GLOBAL_DECLARATION_VAR_CHECK,
                MAL_POC_ENTRY_NAME(index), MAL_VALUE_UNDEFINED, true);
        if (MAL_POC_FAILED()) return;
    }
    for (i32 index = 0; index < count; index++) {
        if (MAL_POC_ENTRY_KIND(index) != MAL_POC_SCRIPT_BLOCK_FUNCTION) continue;
        MalString *name = MAL_POC_ENTRY_NAME(index);
        if (!mal_vm_global_var_definable(vm, name)) continue;
        mal_vm_declare_global(vm, MAL_GLOBAL_DECLARATION_VAR, name, MAL_VALUE_UNDEFINED, true);
        if (MAL_POC_FAILED()) return;
        MalKey key;
        if (!mal_vm_value_to_property_key(vm, mal_value_from_string(name), &key)) return;
        if (!mal_vm_set_property(vm, flags, key, MAL_VALUE_TRUE, flags)) return;
    }
    // Unlike a script's, the bindings eval code creates stay configurable.
    for (i32 index = 0; index < count; index++) {
        if (MAL_POC_ENTRY_KIND(index) == MAL_POC_SCRIPT_FUNCTION)
            mal_vm_declare_global(vm, MAL_GLOBAL_DECLARATION_FUNCTION,
                MAL_POC_ENTRY_NAME(index), entries[index * 3 + 2], true);
        if (MAL_POC_FAILED()) return;
    }
    for (i32 index = 0; index < count; index++) {
        if (MAL_POC_ENTRY_KIND(index) == MAL_POC_SCRIPT_VAR)
            mal_vm_declare_global(vm, MAL_GLOBAL_DECLARATION_VAR,
                MAL_POC_ENTRY_NAME(index), MAL_VALUE_UNDEFINED, true);
        if (MAL_POC_FAILED()) return;
    }
#undef MAL_POC_ENTRY_KIND
#undef MAL_POC_ENTRY_NAME
#undef MAL_POC_FAILED
}

const void *mal_poc_current_realm(const MalVm *vm) {
#if MAL_REALMS
    return vm->current_realm;
#else
    (void) vm;
    return nullptr;
#endif
}

bool mal_poc_portable_roots_compatible(const MalVm *vm, bool precise) {
    return precise || vm->runtime_image->conservative_stack_roots;
}

bool mal_poc_register_portable(
    MalVm *vm, MalPocDefinition **rows, i32 count, const char *source_root,
    bool precise, void *owner, void (*release)(void *), usize owner_bytes,
    MalValue *strings, i32 string_count, MalValue *registration, void ***blocks
) {
    if (!mal_poc_portable_roots_compatible(vm, precise)) return false;
    i32 positions = 0;
    for (i32 i = 0; i < count; i++) positions += rows[i]->position_count;
    MalFunction *functions = calloc((usize) count, sizeof *functions);
    const char **files = calloc((usize) count, sizeof *files);
    MalLineEntry *entries = calloc((usize) positions + 1, sizeof *entries);
    MalSourcePos *source = calloc((usize) positions + 1, sizeof *source);
    MalClosureMetadata *metadata = calloc((usize) count, sizeof *metadata);
    MalPocIsolateState *state = mal_poc_allocate_state(rows, 0, count);
    state->positions = entries;
    state->evaluations = calloc(2 * (usize) count, sizeof(MalValue));
    if (functions == nullptr || files == nullptr || entries == nullptr || source == nullptr ||
        metadata == nullptr || state->evaluations == nullptr) abort();
    MalPocFunctionSource *function_source = malloc(sizeof *function_source);
    if (function_source == nullptr) abort();
    *function_source = (MalPocFunctionSource) {
        .binding = owner, .release_binding = release, .text = MAL_VALUE_UNDEFINED,
        .importer = MAL_VALUE_UNDEFINED, .function = -1, .vm = vm,
        .strings = strings, .string_count = string_count,
#if MAL_REALMS
        .namespaces = MAL_VALUE_UNDEFINED,
#endif
    };
    state->owner = function_source;
    state->release_owner = release_portable_owner;
    MalDynamicCode *code = mal_heap_alloc(&vm->heap, sizeof *code, MAL_HEAP_DYNAMIC_CODE);
    code->image = (MalRuntimeImage) {
        .functions = functions, .function_count = count, .files = files, .file_count = count,
        .source_positions = source, .source_position_count = positions,
    };
    code->metadata = metadata;
    code->definitions = (const void *const *) rows;
    code->state = state;
    code->mark_state = mal_poc_mark_portable;
    code->release = mal_poc_release_portable;
    MalValue root = mal_value_from_heap(&code->header);
    MalRootSpan span;
    mal_gc_root(&span, &root, 1);
    if (!mal_vm_publish_dynamic_code(vm, code)) {
        mal_gc_unroot(&span);
        return false;
    }
    // A cached plan registers without compiling, so only these charges pace collection then.
    usize charged = owner_bytes + state->bytes + sizeof *function_source +
        (usize) count * (sizeof *functions + sizeof *files + sizeof *metadata + 2 * sizeof(MalValue)) +
        ((usize) positions + 1) * (sizeof *entries + sizeof *source);
    // Copied positions name functions of later rows.
    for (i32 i = 0; i < count; i++) rows[i]->function = code->first + i;
    i32 position = 0;
    for (i32 i = 0; i < count; i++) {
        MalPocDefinition *row = rows[i];
        const i32 first = position;
        const i32 own = row->position_count - row->copied_count;
        const MalPocCopiedPosition *copied = mal_poc_copied_positions(row);
        files[i] = mal_poc_file_url(source_root, mal_poc_row_file(row), (usize) row->file_length);
        charged += strlen(files[i]) + 1;
        MalPocPositionReader table = mal_poc_row_positions(row, true);
        MalLineEntry *line_entries = &entries[position];
        for (i32 j = 0; j < row->position_count; j++, position++) {
            const MalPocPosition at = mal_poc_read_position(&table);
            const MalPocCopiedPosition *from = j >= own ? &copied[j - own] : nullptr;
            const MalPocDefinition *function = from != nullptr ? from->function : row;
            source[position] = (MalSourcePos) {
                .line = function->line + at.line,
                .column = (at.line == 0 ? function->column : 0) + (at.column & MAL_POC_POSITION_COLUMN_MASK) - 1,
                .initializer = (MalStackInitializer) ((u32) at.column >> MAL_POC_POSITION_INITIALIZER_SHIFT),
                .inlined_function_index = from != nullptr ? function->function : -1,
                .caller_pos_id = from != nullptr && from->caller > 0 ? first + from->caller - 1 : -1,
                .constructs = from != nullptr && from->constructs != 0,
            };
            entries[position] = (MalLineEntry) {.pos_id = position};
        }
        functions[i] = (MalFunction) {
            .compiled = (MalCompiledFunction) row->entry,
            .positions = line_entries,
            .name_string_index = -1,
            .kind = row->flags & MAL_POC_DEFINITION_GENERATOR
                ? (row->flags & MAL_POC_DEFINITION_ASYNC
                    ? MAL_FUNCTION_KIND_ASYNC_GENERATOR : MAL_FUNCTION_KIND_GENERATOR)
                : (row->flags & MAL_POC_DEFINITION_ASYNC
                    ? MAL_FUNCTION_KIND_ASYNC : MAL_FUNCTION_KIND_NORMAL),
            .parameter_count = row->parameter_count,
            .length = row->length,
            .closure_capture_owner_count = -1,
            .argument_retention_limit = -1,
            .file_index = i,
            .position_count = row->position_count,
            .strict = true,
            .binds_sloppy_this = (row->flags & MAL_POC_DEFINITION_SLOPPY) != 0,
            .has_prototype = (row->flags & (MAL_POC_DEFINITION_CONSTRUCTOR | MAL_POC_DEFINITION_GENERATOR)) != 0,
            .is_class_constructor = (row->flags & MAL_POC_DEFINITION_CLASS) != 0,
            .is_derived_constructor = (row->flags & MAL_POC_DEFINITION_DERIVED) != 0,
        };
        MalString *name = row->flags & MAL_POC_DEFINITION_WIDE_NAME
            ? mal_string_new_copy(&vm->heap, (const c16 *) (row + 1), (usize) row->name_length)
            : mal_string_new_latin1_copy(&vm->heap, (const u8 *) (row + 1), (usize) row->name_length);
        MalValue value = mal_value_from_string(name);
        metadata[i].values[MAL_FUNCTION_NAME_SLOT] = value;
        mal_gc_card(&code->header, value);
    }
    function_source->charged = charged;
    mal_poc_charge_code(vm, charged);
    *blocks = state->blocks;
    *registration = root;
    mal_gc_unroot(&span);
    return true;
}

/* The atom of `name` when the isolate has one, else a fresh string; 0 with a pending throw. */
static MalValue query_name(MalVm *vm, const MalPocName *name) {
    MalString *string = mal_string_from_utf8(
        &vm->heap, (const byte *) name + name->offset, (usize) name->length);
    if (string == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return 0;
    }
    return mal_value_from_string(mal_property_query_string(vm, string));
}

static bool is_atom(MalValue key) {
    return mal_value_to_string(key)->property_atom;
}

MalValue mal_poc_dynamic_string(MalVm *vm, MalValue registration, const MalPocName *name, MalValue *slot) {
    if (*slot != 0) return *slot;
    if (vm->gc_stress_enabled) mal_gc_safepoint(vm);
    MalValue value = query_name(vm, name);
    if (value == 0) {
        fprintf(stderr, "mal_poc: out of memory creating a string\n");
        abort();
    }
    *slot = value;
    mal_gc_card(mal_value_to_heap(registration), value);
    return value;
}

MalValue mal_poc_dynamic_global(MalVm *vm, const MalPocName *name, MalPocSite *site, bool typeof_read) {
    if (site->key == 0) {
        MalValue key = query_name(vm, name);
        if (key == 0) return MAL_VALUE_UNDEFINED;
        if (!is_atom(key)) {
            // Declarations intern their names, so only an exotic object on the global
            // object's prototype chain can answer for a name without an atom.
            MalValue global = vm->intrinsics[MAL_INTRINSIC_GLOBAL_THIS];
            MalRootSpan span;
            mal_gc_root(&span, &key, 1);
            MalValue value = MAL_VALUE_UNDEFINED;
            MalKey property;
            if (mal_vm_to_property_query(vm, key, &property)) {
#if MAL_REALMS
                if (vm->current_realm->context)
                    value = mal_poc_load_context_global(vm, global, property, name, typeof_read);
                else
#endif
                if (mal_vm_has_property(vm, global, property))
                    mal_vm_get_property(vm, global, property, &value);
                else if (!typeof_read && vm->completion.kind != MAL_COMPLETION_THROW) {
                    char message[256];
                    snprintf(message, sizeof message, "%.*s is not defined", (int) name->length,
                        (const char *) name + name->offset);
                    mal_vm_throw_error(vm, MAL_INTRINSIC_REFERENCE_ERROR_PROTOTYPE, (const byte *) message);
                }
            }
            mal_gc_unroot(&span);
            return value;
        }
        site->key = key;
    }
    return typeof_read ? mal_poc_global_typeof(vm, name, site) : mal_poc_global(vm, name, site);
}

MalValue mal_poc_dynamic_get(MalVm *vm, MalValue object, const MalPocName *name, MalPocSite *site) {
    if (site->key == 0) {
        MalRootSpan span;
        mal_gc_root(&span, &object, 1);
        MalValue key = query_name(vm, name);
        mal_gc_unroot(&span);
        if (key == 0) return MAL_VALUE_UNDEFINED;
        // An uncached read: a site's caches hold their key untraced.
        if (!is_atom(key)) return mal_vm_op_load_property(vm, object, key);
        site->key = key;
    }
    return mal_poc_get(vm, object, name, site);
}

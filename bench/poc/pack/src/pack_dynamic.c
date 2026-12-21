#include "pack_installers.h"
#include "pack_state.h"

#include "gc.h"
#include "vm_ops.h"

#include <stdlib.h>

typedef struct MalPocFunctionSource {
    void *binding;
    void (*release_binding)(void *);
    MalValue text;
    MalValue importer;
    i32 function;
} MalPocFunctionSource;

static void mal_poc_mark_portable(MalDynamicCode *code) {
    MalPocIsolateState *state = code->state;
    mal_gc_mark_values(state->function_values, code->image.function_count);
    mal_gc_mark_values(state->evaluations, 2 * code->image.function_count);
    mal_gc_mark_values(state->cells, state->cell_count);
    MalPocFunctionSource *source = state->owner;
    mal_gc_mark_values(&source->text, 1);
    mal_gc_mark_values(&source->importer, 1);
}

static void release_portable_owner(void *owner) {
    MalPocFunctionSource *source = owner;
    source->release_binding(source->binding);
    free(source);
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
    bool precise, void *owner, void (*release)(void *), MalValue *registration, void ***blocks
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
        .importer = MAL_VALUE_UNDEFINED, .function = -1,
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
    i32 position = 0;
    for (i32 i = 0; i < count; i++) {
        MalPocDefinition *row = rows[i];
        row->function = code->first + i;
        files[i] = mal_poc_file_url(source_root, mal_poc_row_file(row), (usize) row->file_length);
        const MalPocPosition *table = mal_poc_row_positions(row, true);
        MalLineEntry *line_entries = &entries[position];
        for (i32 j = 0; j < row->position_count; j++, position++) {
            source[position] = (MalSourcePos) {
                .line = row->line + table[j].line,
                .column = (table[j].line == 0 ? row->column : 0) + table[j].column - 1,
                .inlined_function_index = -1,
                .caller_pos_id = -1,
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
    *blocks = state->blocks;
    *registration = root;
    mal_gc_unroot(&span);
    return true;
}

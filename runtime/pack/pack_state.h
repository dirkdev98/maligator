#pragma once

#include "mal_poc.h"
#include "vm.h"

typedef struct MalPocIsolateState {
    void *owner;
    void (*release_owner)(void *);
    MalPocDirectEval direct_eval;
#if MAL_REALMS
    const struct MalPocPreparedBuiltins *prepared_builtins;
    /* Each prepared built-in's namespace, error and registration once it was loaded; a root. */
    MalValue prepared_instances;
#endif
    MalValue *evaluations;
    /* What mal_poc_function_value created, by function index. */
    MalValue *function_values;
    /* Module cells, addressed through the owner's definition index. */
    MalValue **module_cells;
    MalValue *cells;
    i32 cell_count;
    /* Every definition's state block, in one allocation. */
    byte *storage;
    /* What this struct and the arrays it owns allocated. */
    usize bytes;
    void *blocks[];
} MalPocIsolateState;

MalPocIsolateState *mal_poc_allocate_state(MalPocDefinition **rows, i32 first, i32 end);
#if MAL_REALMS
/** The global variable `key` in a node:vm context, or undefined with a ReferenceError unless `typeof` reads it. */
MalValue mal_poc_load_context_global(
    MalVm *vm, MalValue global, MalKey key, const MalPocName *name, bool typeof_read);
#endif
const char *mal_poc_row_file(const MalPocDefinition *row);
char *mal_poc_file_url(const char *root, const char *file, usize file_length);
MalPocPositionReader mal_poc_row_positions(const MalPocDefinition *row, bool launched);
/* Reads the positions of `row` into `out`; `first` is the id of the first one. */
void mal_poc_read_positions(const MalPocDefinition *row, bool launched, i32 first, MalSourcePos *out);
/* What the last `copied_count` of a row's positions stand for. */
const MalPocCopiedPosition *mal_poc_copied_positions(const MalPocDefinition *row);

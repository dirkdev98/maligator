#pragma once

#include "mal_poc.h"
#include "vm.h"

/* What a range of definitions owns in one isolate. */
typedef struct MalPocDefinitionState {
    /* What an allocation has of the two below, or null where they are in front of the VM. */
    byte *allocated;
    /* The module cells of every definition that has some, before all state blocks. */
    MalValue *cells;
    i32 cell_count;
} MalPocDefinitionState;

#define MAL_POC_BIGINT_LITERALS 128

typedef struct MalPocIsolateState {
    void *owner;
    void (*release_owner)(void *);
    MalPocDirectEval direct_eval;
#if MAL_REALMS
    const struct MalPocPreparedBuiltins *prepared_builtins;
    /* Each prepared built-in's namespace, error and registration once it was loaded; a root. */
    MalValue prepared_instances;
#endif
    /*
     * Two values for each function that came after the program started: the state and the
     * error of a module body, or the module of a CommonJS wrapper. Null without any.
     */
    MalValue *evaluations;
    /*
     * The BigInts of literals behind their texts, which it keeps too: a text that nothing
     * keeps could leave its address to another. Null until the first literal.
     */
    MalValue *bigint_literals;
    /*
     * The literals that mal_poc_table_element looks in, each behind the text of its constants.
     * Null until the first one.
     */
    MalValue *tables;
    u32 table_capacity;
    u32 table_count;
    /* What mal_poc_function_value created, by function index. */
    MalValue *function_values;
    /* What traces found at the addresses that calls return to. Null until the first one. */
    struct MalPocKnownReturns *known_returns;
    /* The plans of literals that copy sources of many shapes. Null until the first one. */
    struct MalPocCopyRow *copy_rows;
#if MAL_REALMS
    /* What the component's definitions own, once this isolate added it. */
    MalPocDefinitionState component;
#endif
    /* Module cells, addressed through the owner's definition index. */
    MalValue **module_cells;
    MalPocDefinitionState own;
    /* What this struct and the arrays it owns allocated. */
    usize bytes;
    void *blocks[];
} MalPocIsolateState;

/* The state of the definitions `first` to `end`, with room for those up to `capacity`. */
MalPocIsolateState *mal_poc_allocate_state(MalPocDefinition **rows, i32 first, i32 end, i32 capacity);
#if MAL_REALMS
/*
 * A second program in the executable, whose definition rows lie in a section of their own.
 * Its functions have the indexes after the program's, which every VM reserves, and get
 * their definitions and state when an isolate first adds the component. A program that
 * never does pays for the reserved room alone.
 */
typedef struct MalPocComponent {
    byte *definitions_start;
    byte *definitions_end;
    /* The functions it was compiled to. The linker leaves out those nothing refers to. */
    i32 function_capacity;
    /* The bytes that their state blocks and module cells take. */
    i32 state_capacity;
} MalPocComponent;

/* Empty unless the link has a component, whose own definition replaces it. */
extern __attribute__((visibility("hidden"))) const MalPocComponent mal_poc_component;

/* Makes the component's functions callable in the isolate of `vm`, once. */
void mal_poc_add_component(MalVm *vm);
/** The global variable `key` in a node:vm context, or undefined with a ReferenceError unless `typeof` reads it. */
MalValue mal_poc_load_context_global(
    MalVm *vm, MalValue global, MalKey key, const MalPocName *name, bool typeof_read);
#endif
const char *mal_poc_launch_file(const MalPocDefinition *row);
char *mal_poc_file_url(const char *root, const char *file, usize file_length);
MalPocPositionReader mal_poc_row_positions(const MalPocDefinition *row, bool launched);
/* Reads the positions of `row` into `out`; `first` is the id of the first one. */
void mal_poc_read_positions(const MalPocDefinition *row, bool launched, i32 first, MalSourcePos *out);
/* What the last `copied_count` of a row's positions stand for. */

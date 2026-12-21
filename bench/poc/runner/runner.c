/*
 * The portable image runner: a prebuilt application of the runtime pack that
 * executes a portable image (src/compiler/portable.ts) instead of machine code. It
 * interprets each family's verified plan through the same pack helpers native code
 * calls, so a portable product and a native executable share the handwritten
 * runtime's semantics and differ only in how operations are dispatched.
 *
 * Preparation compiles this file with `portable_ops.h`, which
 * bench/poc/runner/prepare.ts generates from the compiler's own tables, and links it
 * with the pack; an application build only writes the image.
 *
 *     <runner> <app.image> [arguments...]
 *
 * A runner can defer installers to its full companion. The image's installer table
 * then determines whether to replace the process before any VM state is initialized.
 *
 * The runner loads the image in the pack's launch hook, before the VM starts, and
 * consumes its path there, so `process.argv` holds only the program's arguments.
 * Loading that early is also what lets the image's closures exist: the pack numbers
 * a definition row per family with the linked ones, and every row's entry is the
 * runner's one closure entry, which asks the pack for the row of the closure it was
 * called through to find the family it runs. The rows also name the families'
 * frames: each run of a family keeps a frame record naming its row's function and
 * the position of the operation in progress, as compiled code does.
 *
 * Like compiled code, the runner keeps nothing an isolate changes in the image: an
 * operation holds its immutable name or literal and an offset into its family's
 * state block, which the pack allocates per isolate from the counts the runner
 * writes into the family's row and which `run` finds through the VM.
 *
 * The whole image is validated before any of it runs: every index a plan holds
 * stays inside its family, every call and closure resolves to a family of the right
 * kind, every capture slot a closure reads exists in the vectors it is created over,
 * and every operation is one this runner executes. A precise image also describes
 * each operation's live SSA values and implicit frame inputs.
 */

// glibc declares realpath under -std=c2x only for an X/Open feature level.
#if defined(__linux__) && !defined(_XOPEN_SOURCE)
#define _XOPEN_SOURCE 700
#endif

#include "mal_poc.h"
#include "gc_root_frame.h"
#include "portable_ops.h"

#include <math.h>
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#ifdef MAL_RUNNER_COMPANION
#include <errno.h>
#include <unistd.h>
#if defined(__APPLE__)
#include <mach-o/dyld.h>
#endif
#endif

/* The pack's table points to the runner's rows for the life of the process.
 * Once the image has loaded, rows it did not select have no callbacks or members. */
static MalPocInstaller installer_slots[MAL_RUNNER_INSTALLER_COUNT + 1];
const MalPocInstaller *const mal_poc_installer_rows[] = MAL_RUNNER_IMAGE_INSTALLERS;
const int32_t mal_poc_installer_count = MAL_RUNNER_LINKED_INSTALLER_COUNT;
static const MalPocInstaller *const available_installers[] = MAL_RUNNER_INSTALLER_ROWS;
static const char *const installer_names[] = MAL_RUNNER_INSTALLER_NAMES;
#if MAL_RUNNER_ASSETS
const uint8_t *mal_poc_asset_bytes;
#endif

static const int8_t runtime_arities[] = MAL_RUNNER_RUNTIME_ARITIES;
static_assert(sizeof runtime_arities == MAL_POC_RUNTIME_FUNCTION_COUNT, "portable runtime arities");

typedef struct Family Family;

/* A family's definition row, which the pack numbers, and the family it runs. */
typedef struct Definition {
    const Family *family;
    /* Followed by its name, file and position table, as the image holds the row. */
    MalPocDefinition row;
} Definition;

/* What an operation needs besides its columns, resolved when the image loads. */
typedef struct Operation {
    /* Global, GetNamed and SetNamed; the member of Math for MathCall; String's name. */
    MalPocName *name;
    /* MathCall: the global `Math`. */
    MalPocName *math;
    MalPocLiteral *literal;
    /*
     * The byte offset of the operation's state in its family's block: a site for a
     * named access, followed by the member's site for MathCall; the key words of a
     * literal's entries or a string's name.
     */
    int32_t state;
    /* Call: resolved once every family of the image is read. */
    const Family *callee;
    /* Closure and FunctionValue: the family's row, resolved like a callee. */
    const MalPocDefinition *definition;
    /* Destructure and Resume: the first of its elements in the frame's element area. */
    int32_t element;
    const uint32_t *roots;
    uint32_t root_count;
} Operation;

typedef enum FamilyKind { FAMILY_MODULE, FAMILY_FUNCTION, FAMILY_CLOSURE } FamilyKind;

struct Family {
    const uint8_t *symbol;
    uint32_t symbol_length;
    FamilyKind kind;
    /* The slots of every capture vector the family creates; none when zero. */
    uint32_t capture_slots;
    /* In a closure: one past the highest capture slot it reads. */
    uint32_t capture_reads;
    /* One more than the position table row the entry check reports, zero for none. */
    uint32_t entry;
    Definition *definition;
    uint32_t length;
    uint32_t blocks;
    uint8_t *op;
    int32_t *a;
    int32_t *b;
    int32_t *c;
    /* One more than the position table row each operation reports, or zero. */
    int32_t *position;
    int32_t *block_start;
    int32_t *operands;
    MalValue *numbers;
    Operation *data;
    /*
     * The family's object literal records. Object operations point into them, but the
     * family owns them: optimization can leave a record no operation refers to.
     */
    MalPocLiteral **literals;
    /* Elements all its Destructure and Resume operations produce. */
    int32_t elements;
    /* The longest operand list one operation passes on. */
    int32_t widest;
    /* A resumable family's Resume operation, which every Restore reads; -1 otherwise. */
    int32_t resume;
    uint32_t max_roots;
};

typedef struct Image {
    Family *families;
    uint32_t count;
    /* Families sorted by symbol, for resolving calls. */
    Family **by_symbol;
    /* The families' rows, in image order, for the pack to number. */
    MalPocDefinition **rows;
    /* MalPocLaunch.source_root, NUL-terminated. */
    char *source_root;
    bool needs_companion;
    bool selects_assets;
} Image;

/* Images are little-endian, as every target of the pack is. */
typedef struct Reader {
    const uint8_t *at;
    const uint8_t *end;
    const char *error;
} Reader;

static void fail(Reader *reader, const char *error) {
    if (reader->error == nullptr) reader->error = error;
    reader->at = reader->end;
}

static uint32_t read_u32(Reader *reader) {
    uint32_t value = 0;
    if (reader->end - reader->at < 4) {
        fail(reader, "truncated");
        return 0;
    }
    memcpy(&value, reader->at, 4);
    reader->at += 4;
    return value;
}

static const uint8_t *read_bytes(Reader *reader, uint64_t length) {
    if ((uint64_t) (reader->end - reader->at) < length) {
        fail(reader, "truncated");
        return nullptr;
    }
    const uint8_t *bytes = reader->at;
    reader->at += length;
    return bytes;
}

static const uint8_t *read_string(Reader *reader, uint32_t *length) {
    *length = read_u32(reader);
    return read_bytes(reader, *length);
}

/* A copy of `count` elements of `size` bytes, so columns are aligned whatever the image's layout. */
static void *read_column(Reader *reader, uint32_t count, size_t size) {
    const uint8_t *bytes = read_bytes(reader, (uint64_t) count * size);
    if (bytes == nullptr) return nullptr;
    void *column = calloc(count > 0 ? count : 1, size);
    if (column == nullptr) {
        fail(reader, "out of memory");
        return nullptr;
    }
    memcpy(column, bytes, (size_t) count * size);
    return column;
}

/* The runtime's canonical boxing, as src/compiler/abi.ts `boxNumber` embeds constants. */
static MalValue box_number(double value) {
    if (value >= -2147483648.0 && value < 2147483648.0) {
        int32_t integer = (int32_t) value;
        if ((double) integer == value && !(integer == 0 && signbit(value))) return mal_poc_int32(integer);
    }
    if (value != value) return MAL_RUNNER_CANONICAL_NAN;
    MalValue bits;
    memcpy(&bits, &value, sizeof bits);
    return bits;
}

/*
 * A name or literal row's name: its UTF-8 bytes follow the rows in the same
 * allocation, `offset` bytes from the name row, as the pack requires.
 */
static void place_name(MalPocName *row, const uint8_t *bytes, uint32_t length, uint8_t *at) {
    memcpy(at, bytes, length);
    row->offset = (int32_t) (at - (uint8_t *) row);
    row->length = (int32_t) length;
}

static MalPocName *new_name(const uint8_t *bytes, uint32_t length) {
    MalPocName *name = calloc(1, sizeof(MalPocName) + length);
    if (name != nullptr) place_name(name, bytes, length, (uint8_t *) (name + 1));
    return name;
}

typedef struct Text {
    const uint8_t *bytes;
    uint32_t length;
} Text;

static bool in_range(int32_t value, uint32_t count) {
    return value >= 0 && (uint32_t) value < count;
}

static bool list_in_range(const Family *family, int32_t start, int32_t count, uint32_t operands) {
    if (start < 0 || count < 0 || (uint64_t) start + (uint64_t) count > operands) return false;
    for (int32_t entry = start; entry < start + count; entry++) {
        if (!in_range(family->operands[entry], family->length)) return false;
    }
    return true;
}

static uint32_t phi_count(const Family *family, int32_t block) {
    uint32_t count = 0;
    for (int32_t index = family->block_start[block];
         index < family->block_start[block + 1] && family->op[index] == MAL_OP_PHI; index++)
        count++;
    return count;
}

/* A capture vector operand: a `Captures`, or a loop's per-iteration vector through its phi. */
static bool is_vector(const Family *family, int32_t value) {
    return in_range(value, family->length) &&
           (family->op[value] == MAL_OP_CAPTURES || family->op[value] == MAL_OP_PHI);
}

static bool is_terminator(uint8_t op) {
    return op == MAL_OP_RETURN || op == MAL_OP_JUMP || op == MAL_OP_BRANCH || op == MAL_OP_CHECK ||
           op == MAL_OP_THROW || op == MAL_OP_SUSPEND;
}

/* Checks one operation's operands and resolves what it needs; returns an error or nullptr. */
static const char *prepare_operation(
    Family *family, int32_t index, uint32_t operands, uint32_t numbers, const Text *names,
    uint32_t name_count, MalPocLiteral **literals, uint32_t literal_count, uint32_t callee_count,
    uint32_t closure_count, const Text *math) {
    int32_t a = family->a[index];
    int32_t b = family->b[index];
    int32_t c = family->c[index];
    uint32_t length = family->length;
    Operation *data = &family->data[index];
    switch (family->op[index]) {
    case MAL_OP_PARAM:
        return a >= 0 ? nullptr : "a parameter index is negative";
    case MAL_OP_PHI:
    case MAL_OP_UNDEFINED:
    case MAL_OP_NULL:
    case MAL_OP_EXCEPTION:
    case MAL_OP_CAPTURES:
    case MAL_OP_THIS:
        return nullptr;
    case MAL_OP_NUMBER:
        return in_range(a, numbers) ? nullptr : "a number is out of range";
    case MAL_OP_BOOLEAN:
        return a == 0 || a == 1 ? nullptr : "a boolean is neither 0 nor 1";
    case MAL_OP_ADD:
    case MAL_OP_SUB:
    case MAL_OP_MUL:
    case MAL_OP_DIV:
    case MAL_OP_MOD:
    case MAL_OP_POW:
    case MAL_OP_BIT_AND:
    case MAL_OP_BIT_OR:
    case MAL_OP_BIT_XOR:
    case MAL_OP_SHIFT_LEFT:
    case MAL_OP_SHIFT_RIGHT:
    case MAL_OP_SHIFT_RIGHT_UNSIGNED:
    case MAL_OP_LT:
    case MAL_OP_LE:
    case MAL_OP_GT:
    case MAL_OP_GE:
    case MAL_OP_EQ:
    case MAL_OP_NE:
    case MAL_OP_STRICT_EQ:
    case MAL_OP_STRICT_NE:
    case MAL_OP_GET_ELEMENT:
    case MAL_OP_PROPERTY_KEY:
    case MAL_OP_CODE_UNIT:
        return in_range(a, length) && in_range(b, length) ? nullptr : "an operand is out of range";
    case MAL_OP_UNIT_ELEMENT:
        return in_range(a, length) && in_range(b, length) && in_range(c, length) &&
                       family->op[c] == MAL_OP_CODE_UNIT
                   ? nullptr
                   : "an element reads no code unit";
    case MAL_OP_UNIT_EQ:
    case MAL_OP_UNIT_NE:
        return in_range(a, length) && family->op[a] == MAL_OP_CODE_UNIT && in_range(b, length) &&
                       c >= 0 && c <= 0xFFFF
                   ? nullptr
                   : "a code unit comparison is out of range";
    case MAL_OP_SET_ELEMENT:
    case MAL_OP_SET_ELEMENT_SLOPPY:
        return in_range(a, length) && in_range(b, length) && in_range(c, length)
                   ? nullptr
                   : "an operand is out of range";
    case MAL_OP_TO_NUMBER:
        return in_range(a, length) && (b == 0 || b == 1) ? nullptr : "invalid numeric conversion";
    case MAL_OP_NEG:
    case MAL_OP_NOT:
    case MAL_OP_BIT_NOT:
    case MAL_OP_TYPE_OF:
    case MAL_OP_RETURN:
    case MAL_OP_THROW:
    case MAL_OP_TO_STRING:
    case MAL_OP_IS_EMPTY:
    case MAL_OP_IS_NULLISH:
        return in_range(a, length) ? nullptr : "an operand is out of range";
    case MAL_OP_STRING:
        if (!in_range(a, name_count)) return "a string is out of range";
        data->name = new_name(names[a].bytes, names[a].length);
        return data->name != nullptr ? nullptr : "out of memory";
    case MAL_OP_INVOCATION:
        return family->kind != FAMILY_MODULE && (a == 0 || a == 1) ? nullptr : "invalid invocation binding";
    case MAL_OP_REST:
        return a >= 0 && family->kind != FAMILY_MODULE ? nullptr : "a rest parameter is out of range";
    case MAL_OP_FUNCTION_VALUE:
        return in_range(a, callee_count) ? nullptr : "a function value is out of range";
    case MAL_OP_DESTRUCTURE:
        if (!in_range(a, length) || c < 0) return "a destructuring is out of range";
        data->element = family->elements;
        family->elements += c;
        return nullptr;
    case MAL_OP_ELEMENT:
        return in_range(a, length) && family->op[a] == MAL_OP_DESTRUCTURE && a < index &&
                       in_range(b, (uint32_t) family->c[a])
                   ? nullptr
                   : "an element reads no earlier destructuring";
    case MAL_OP_GLOBAL:
    case MAL_OP_SET_GLOBAL:
        if (!in_range(a, name_count)) return "a name is out of range";
        if ((b != 0 && b != 1) || (family->op[index] == MAL_OP_SET_GLOBAL && !in_range(c, length)))
            return "a global access is out of range";
        data->name = new_name(names[a].bytes, names[a].length);
        return data->name != nullptr ? nullptr : "out of memory";
    case MAL_OP_GET_NAMED:
    case MAL_OP_SET_NAMED:
    case MAL_OP_SET_NAMED_SLOPPY:
        if (!in_range(a, length) || !in_range(b, name_count) ||
            (family->op[index] != MAL_OP_GET_NAMED && !in_range(c, length)))
            return "a property access is out of range";
        data->name = new_name(names[b].bytes, names[b].length);
        return data->name != nullptr ? nullptr : "out of memory";
    case MAL_OP_CALL:
    case MAL_OP_ARRAY:
    case MAL_OP_OBJECT:
    case MAL_OP_MATH_CALL:
    case MAL_OP_CALL_VALUE:
    case MAL_OP_CALL_METHOD:
    case MAL_OP_JUMP:
    case MAL_OP_MODULE_READ:
    case MAL_OP_MODULE_INITIALIZE:
    case MAL_OP_MODULE_ASSIGN:
    case MAL_OP_RUNTIME:
        if (!list_in_range(family, b, c, operands)) return "an operand list is out of range";
        if (c > family->widest) family->widest = c;
        break;
    case MAL_OP_BRANCH:
        if (!in_range(a, length)) return "a branch condition is out of range";
        [[fallthrough]];
    case MAL_OP_CHECK:
        return in_range(b, family->blocks) && in_range(c, family->blocks) &&
                       phi_count(family, b) == 0 && phi_count(family, c) == 0
                   ? nullptr
                   : "a branch targets no block without parameters";
    case MAL_OP_CLOSURE:
        return in_range(a, closure_count) && is_vector(family, b) ? nullptr : "a closure is out of range";
    case MAL_OP_CAPTURE_READ:
        if (family->kind != FAMILY_CLOSURE || a < 0) return "a capture read is outside a closure";
        if ((uint32_t) a >= family->capture_reads) family->capture_reads = (uint32_t) a + 1;
        return nullptr;
    case MAL_OP_CAPTURE_STORE:
        return a >= -1 && (a < 0 || (uint32_t) a < family->capture_slots) && in_range(b, length) &&
                       is_vector(family, c)
                   ? nullptr
                   : "a capture store is out of range";
    case MAL_OP_RESUMING:
        return index == 0 ? nullptr : "a resumption test is not the entry";
    case MAL_OP_RESUME:
        if (index != family->resume || a < 0) return "a resume is not its family's dispatch";
        data->element = family->elements;
        family->elements += a;
        return nullptr;
    case MAL_OP_RESTORE:
        return family->resume >= 0 && a == family->resume && in_range(b, (uint32_t) family->a[a]) && c >= 0
                   ? nullptr
                   : "a restore reads no saved slot";
    case MAL_OP_RESUME_MODE:
        return family->resume >= 0 && (family->definition->row.flags & MAL_POC_DEFINITION_GENERATOR)
            ? nullptr : "a resume mode is outside a generator";
    case MAL_OP_RESUMED:
        return family->resume >= 0 && (a == 0 || a == 1) ? nullptr : "invalid resumed value";
    case MAL_OP_SUSPEND:
        if (family->resume < 0 || a < 0 || c < 2 || c - 2 > family->a[family->resume])
            return "a suspension does not fit its family's slots";
        if (!list_in_range(family, b, c, operands)) return "an operand list is out of range";
        if (c + MAL_POC_AWAIT_OPERANDS > family->widest) family->widest = c + MAL_POC_AWAIT_OPERANDS;
        return nullptr;
    default:
        return "an operation is unknown to this runner";
    }
    switch (family->op[index]) {
    case MAL_OP_CALL:
        return in_range(a, callee_count) ? nullptr : "a callee is out of range";
    case MAL_OP_OBJECT:
        if (!in_range(a, literal_count) || literals[a]->count != c)
            return "an object literal is out of range";
        data->literal = literals[a];
        return nullptr;
    case MAL_OP_MATH_CALL:
        if (!in_range(a, name_count)) return "a Math member is out of range";
        data->name = new_name(names[a].bytes, names[a].length);
        data->math = new_name(math->bytes, math->length);
        return data->name != nullptr && data->math != nullptr ? nullptr : "out of memory";
    case MAL_OP_CALL_VALUE:
        return in_range(a, length) ? nullptr : "a callee is out of range";
    case MAL_OP_CALL_METHOD:
        return in_range(a, length) && c >= 1 ? nullptr : "a method call has no receiver";
    case MAL_OP_MODULE_READ:
    case MAL_OP_MODULE_INITIALIZE:
    case MAL_OP_MODULE_ASSIGN:
        return in_range(a, callee_count) && c == (family->op[index] == MAL_OP_MODULE_ASSIGN ? 3 : 2)
                   ? nullptr : "a module binding is out of range";
    case MAL_OP_RUNTIME: {
        if (a < 0 || a >= MAL_POC_RUNTIME_FUNCTION_COUNT) return "a runtime operation is unknown";
        if (a == MAL_POC_RUNTIME_TEMPLATE_CONCAT && c > MAL_RUNNER_TEMPLATE_CONCAT_MAX_INPUTS)
            return "a template concatenation has too many operands";
        int8_t expected = runtime_arities[a];
        return (expected < 0 ? c >= -expected : c == expected)
                   ? nullptr : "a runtime operation has the wrong number of operands";
    }
    case MAL_OP_JUMP:
        return in_range(a, family->blocks) && phi_count(family, a) == (uint32_t) c
                   ? nullptr
                   : "a jump does not match its target's parameters";
    default:
        return nullptr;
    }
}

/* The sites and key words an operation keeps in its family's state block. */
static void state_of(const Family *family, int32_t index, int32_t *sites, int32_t *keys) {
    *sites = 0;
    *keys = 0;
    switch (family->op[index]) {
    case MAL_OP_GLOBAL:
    case MAL_OP_SET_GLOBAL:
    case MAL_OP_GET_NAMED:
    case MAL_OP_GET_ELEMENT:
    case MAL_OP_UNIT_ELEMENT:
    case MAL_OP_SET_NAMED:
    case MAL_OP_SET_NAMED_SLOPPY:
        *sites = 1;
        break;
    case MAL_OP_MATH_CALL:
        *sites = 2;
        break;
    case MAL_OP_OBJECT: {
        int32_t count = family->data[index].literal->count;
        *keys = count == 0 ? 0 : count + (int32_t) (sizeof(MalPocLiteralState) / sizeof(MalValue));
        break;
    }
    case MAL_OP_STRING:
        *keys = 1;
        break;
    default:
        break;
    }
}

/*
 * Gives every operation its state offset, sites first and key words after them as
 * the pack lays out a block, and records the block's counts in the family's row.
 */
static const char *lay_out_state(Family *family) {
    int64_t site_count = 0;
    int64_t key_count = 0;
    for (uint32_t index = 0; index < family->length; index++) {
        int32_t sites;
        int32_t keys;
        state_of(family, (int32_t) index, &sites, &keys);
        site_count += sites;
        key_count += keys;
    }
    if ((site_count * (int64_t) sizeof(MalPocSite) + key_count * (int64_t) sizeof(MalValue)) > INT32_MAX)
        return "a family keeps more state than a row describes";
    int32_t site = 0;
    int32_t key = 0;
    for (uint32_t index = 0; index < family->length; index++) {
        int32_t sites;
        int32_t keys;
        state_of(family, (int32_t) index, &sites, &keys);
        if (sites > 0) family->data[index].state = site * (int32_t) sizeof(MalPocSite);
        if (keys > 0)
            family->data[index].state =
                (int32_t) site_count * (int32_t) sizeof(MalPocSite) + key * (int32_t) sizeof(MalValue);
        site += sites;
        key += keys;
    }
    family->definition->row.site_count = (int32_t) site_count;
    family->definition->row.key_count = (int32_t) key_count;
    return nullptr;
}

static uint64_t padded(uint64_t bytes) {
    return (bytes + _Alignof(MalPocDefinition) - 1) / _Alignof(MalPocDefinition) * _Alignof(MalPocDefinition);
}

/*
 * A family's definition row and position table as the image holds them, checked
 * and owned by the runner. The pack checks each table row when it numbers the rows.
 */
static const char *read_definition(Family *family, const uint8_t *bytes, uint32_t size, uint32_t parameters) {
    if (size < sizeof(MalPocDefinition)) return "a definition row is truncated";
    Definition *definition = calloc(1, offsetof(Definition, row) + size);
    if (definition == nullptr) return "out of memory";
    memcpy(&definition->row, bytes, size);
    const MalPocDefinition *row = &definition->row;
    uint64_t name = row->flags & MAL_POC_DEFINITION_WIDE_NAME ? (uint64_t) row->name_length * 2
                                                              : (uint64_t) row->name_length;
    uint64_t aliases = sizeof(MalPocDefinition) + padded(name) + padded((uint64_t) (uint32_t) row->file_length);
    uint64_t row_size = aliases + padded((uint64_t) (uint32_t) row->worker_alias_bytes);
    if (row->name_length < 0 || row->flags < 0 ||
        row->file_length < 0 || row->worker_alias_bytes < 0 || row->position_count < 0 ||
        (!(row->flags & MAL_POC_DEFINITION_WORKER_ENTRY) &&
            (row->worker_alias_bytes > 0 || (row->flags & MAL_POC_DEFINITION_POOL_ENTRY))) ||
        (uint64_t) row->positions != row_size ||
        row_size + (uint64_t) row->position_count * sizeof(MalPocPosition) != size || row->entry != nullptr ||
        row->function != 0 || row->site_count != 0 || row->key_count != 0 ||
        row->parameter_count != (int32_t) parameters || row->line < 1 || row->column < 0)
        return "a definition row is malformed";
    if (row->worker_alias_bytes > 0 && bytes[aliases + (uint32_t) row->worker_alias_bytes - 1] != '\0')
        return "a worker entry alias is unterminated";
    definition->family = family;
    family->definition = definition;
    return nullptr;
}

/* Reads one family record; its callees and closures stay symbols until every family is read. */
static const char *read_family(Reader *image, Family *family, Text **callees_out, Text **closures_out) {
    const uint8_t *start = image->at;
    uint32_t record_length = read_u32(image);
    if (image->error != nullptr || record_length < 4 ||
        record_length - 4 > (uint64_t) (image->end - image->at))
        return "a family record is truncated";
    Reader reader = {.at = image->at, .end = start + record_length, .error = nullptr};
    image->at = start + record_length;
    uint32_t kind = read_u32(&reader);
    // Param reads what the caller passed; the count is what the row declares.
    uint32_t parameters = read_u32(&reader);
    family->capture_slots = read_u32(&reader);
    family->length = read_u32(&reader);
    family->blocks = read_u32(&reader);
    uint32_t operands = read_u32(&reader);
    uint32_t numbers = read_u32(&reader);
    uint32_t callee_count = read_u32(&reader);
    uint32_t closure_count = read_u32(&reader);
    uint32_t name_count = read_u32(&reader);
    uint32_t literal_count = read_u32(&reader);
    family->entry = read_u32(&reader);
    family->symbol = read_string(&reader, &family->symbol_length);
    uint32_t definition_size;
    const uint8_t *definition = read_string(&reader, &definition_size);
    if (reader.error != nullptr) return reader.error;
    if (kind > FAMILY_CLOSURE) return "a family is neither a module body, a function nor a closure";
    family->kind = (FamilyKind) kind;
    const char *error = read_definition(family, definition, definition_size, parameters);
    if (error != nullptr) return error;
    if (family->length == 0 || family->blocks == 0 || family->blocks > family->length)
        return "a family has no operations or blocks";
    family->op = read_column(&reader, family->length, 1);
    family->a = read_column(&reader, family->length, 4);
    family->b = read_column(&reader, family->length, 4);
    family->c = read_column(&reader, family->length, 4);
    family->position = read_column(&reader, family->length, 4);
    family->block_start = read_column(&reader, family->blocks + 1, 4);
    family->operands = read_column(&reader, operands, 4);
    double *values = read_column(&reader, numbers, 8);
    Text *callees = calloc(callee_count > 0 ? callee_count : 1, sizeof(Text));
    Text *closures = calloc(closure_count > 0 ? closure_count : 1, sizeof(Text));
    Text *names = calloc(name_count > 0 ? name_count : 1, sizeof(Text));
    MalPocLiteral **literals = calloc(literal_count > 0 ? literal_count : 1, sizeof *literals);
    family->data = calloc(family->length, sizeof(Operation));
    family->numbers = calloc(numbers > 0 ? numbers : 1, sizeof(MalValue));
    if (reader.error != nullptr) return reader.error;
    if (callees == nullptr || closures == nullptr || names == nullptr || literals == nullptr ||
        family->data == nullptr || family->numbers == nullptr)
        return "out of memory";
    for (uint32_t index = 0; index < numbers; index++) family->numbers[index] = box_number(values[index]);
    free(values);
    for (uint32_t index = 0; index < callee_count; index++)
        callees[index].bytes = read_string(&reader, &callees[index].length);
    for (uint32_t index = 0; index < closure_count; index++)
        closures[index].bytes = read_string(&reader, &closures[index].length);
    for (uint32_t index = 0; index < name_count; index++)
        names[index].bytes = read_string(&reader, &names[index].length);
    for (uint32_t index = 0; index < literal_count && reader.error == nullptr; index++) {
        uint32_t count = read_u32(&reader);
        const uint8_t *entries = reader.at;
        uint64_t bytes = 0;
        for (uint32_t entry = 0; entry < count && reader.error == nullptr; entry++) {
            uint32_t literal_kind = read_u32(&reader);
            uint32_t name_length;
            read_string(&reader, &name_length);
            if (literal_kind > MAL_POC_LITERAL_PROTOTYPE) return "a literal property kind is unknown";
            bytes += name_length;
        }
        if (reader.error != nullptr) break;
        MalPocLiteral *literal = calloc(1, sizeof(MalPocLiteral) + count * sizeof(MalPocLiteralEntry) + bytes);
        if (literal == nullptr) return "out of memory";
        literal->count = (int32_t) count;
        uint8_t *text = (uint8_t *) &literal->entries[count];
        Reader again = {.at = entries, .end = reader.at, .error = nullptr};
        for (uint32_t entry = 0; entry < count; entry++) {
            literal->entries[entry].kind = (int32_t) read_u32(&again);
            uint32_t name_length;
            const uint8_t *name = read_string(&again, &name_length);
            place_name(&literal->entries[entry].name, name, name_length, text);
            text += name_length;
        }
        literals[index] = literal;
    }
    if (reader.error != nullptr) return reader.error;

    if (family->block_start[0] != 0 || family->block_start[family->blocks] != (int32_t) family->length)
        return "blocks do not cover the family";
    for (uint32_t block = 0; block < family->blocks; block++) {
        int32_t first = family->block_start[block];
        int32_t end = family->block_start[block + 1];
        if (end <= first) return "a block is empty";
        for (int32_t index = first; index < end; index++) {
            bool last = index == end - 1;
            if (is_terminator(family->op[index]) != last) return "a block does not end in its one terminator";
            if (family->op[index] == MAL_OP_PHI && index > first && family->op[index - 1] != MAL_OP_PHI)
                return "a block parameter follows an operation";
        }
    }
    if (phi_count(family, 0) != 0) return "the entry block has parameters";
    family->resume = -1;
    if (family->op[0] == MAL_OP_RESUMING) {
        if (family->length < 2 || family->op[1] != MAL_OP_BRANCH || family->a[1] != 0 ||
            !in_range(family->b[1], family->blocks) ||
            family->op[family->block_start[family->b[1]]] != MAL_OP_RESUME)
            return "a resumable family does not dispatch on entry";
        family->resume = family->block_start[family->b[1]];
    }
    if (family->entry > (uint32_t) family->definition->row.position_count)
        return "the entry check reports a position its table lacks";
    static const uint8_t math_name[] = "Math";
    Text math = {.bytes = math_name, .length = sizeof math_name - 1};
    for (uint32_t index = 0; index < family->length; index++) {
        const char *operation_error = prepare_operation(
            family, (int32_t) index, operands, numbers, names, name_count, literals, literal_count,
            callee_count, closure_count, &math);
        if (operation_error != nullptr) return operation_error;
        if (family->position[index] < 0 || family->position[index] > family->definition->row.position_count)
            return "an operation reports a position its table lacks";
    }
    if (family->definition->row.flags & MAL_POC_DEFINITION_PRECISE_ROOTS) {
        uint64_t limit = (uint64_t) family->length + MAL_ROOT_ELEMENTS + (uint32_t) family->elements;
        for (uint32_t index = 0; index < family->length; index++) {
            uint32_t count = read_u32(&reader);
            if (reader.error != nullptr || count > limit ||
                (uint64_t) count * 4 > (uint64_t) (reader.end - reader.at))
                return "a root map row is truncated";
            const uint32_t *roots = read_column(&reader, count, 4);
            if (reader.error != nullptr) return reader.error;
            family->data[index].roots = roots;
            family->data[index].root_count = count;
            if (count > family->max_roots) family->max_roots = count;
            for (uint32_t root = 0; root < count; root++)
                if (roots[root] >= limit) return "a root map slot is out of range";
        }
    }
    if (reader.at != reader.end) return "a family record has trailing bytes";
    const char *state_error = lay_out_state(family);
    if (state_error != nullptr) return state_error;
    free(names);
    family->literals = literals;
    *callees_out = callees;
    *closures_out = closures;
    return nullptr;
}

static int compare_symbols(const uint8_t *left, uint32_t left_length, const uint8_t *right, uint32_t right_length) {
    int order = memcmp(left, right, left_length < right_length ? left_length : right_length);
    if (order != 0) return order;
    return left_length < right_length ? -1 : left_length > right_length ? 1 : 0;
}

static int compare_families(const void *left, const void *right) {
    const Family *a = *(Family *const *) left;
    const Family *b = *(Family *const *) right;
    return compare_symbols(a->symbol, a->symbol_length, b->symbol, b->symbol_length);
}

static const Family *find_family(const Image *image, const uint8_t *symbol, uint32_t length) {
    uint32_t low = 0;
    uint32_t high = image->count;
    while (low < high) {
        uint32_t middle = low + (high - low) / 2;
        const Family *family = image->by_symbol[middle];
        int order = compare_symbols(family->symbol, family->symbol_length, symbol, length);
        if (order == 0) return family;
        if (order < 0) low = middle + 1;
        else high = middle;
    }
    return nullptr;
}

static const char *read_installers(Reader *reader, Image *image) {
    uint32_t count = read_u32(reader);
    if (reader->error != nullptr) return reader->error;
    if (count > MAL_RUNNER_INSTALLER_COUNT) return "too many installers for this runner";
    for (uint32_t index = 0; index < MAL_RUNNER_INSTALLER_COUNT; index++) {
        const MalPocInstaller *row = available_installers[index];
        if (row != nullptr)
            installer_slots[index] = (MalPocInstaller) {.version = row->version, .name = row->name};
    }
    uint32_t candidate = 0;
    for (uint32_t index = 0; index < count; index++) {
        uint32_t length;
        const uint8_t *name = read_string(reader, &length);
        if (reader->error != nullptr) return reader->error;
        for (; candidate < MAL_RUNNER_INSTALLER_COUNT; candidate++) {
            const char *provided = installer_names[candidate];
            if (strlen(provided) == length && memcmp(provided, name, length) == 0) break;
        }
        if (candidate == MAL_RUNNER_INSTALLER_COUNT) return "an installer is unavailable, repeated or out of order";
        if (strcmp(installer_names[candidate], "assets") == 0) image->selects_assets = true;
        if (available_installers[candidate] == nullptr)
            image->needs_companion = true;
        else
            installer_slots[candidate] = *available_installers[candidate];
        candidate++;
    }
    return nullptr;
}

/* Validates a complete image and resolves its calls; returns an error or nullptr. */
static const char *load_image(const uint8_t *bytes, size_t size, Image *image, const Family **entry) {
    static const char magic[] = "MALIMAGE";
    Reader reader = {.at = bytes, .end = bytes + size, .error = nullptr};
    const uint8_t *header = read_bytes(&reader, sizeof magic - 1);
    if (header == nullptr || memcmp(header, magic, sizeof magic - 1) != 0) return "not a portable image";
    if (read_u32(&reader) != MAL_RUNNER_IMAGE_VERSION) return "an image of another version";
    uint32_t engine = read_u32(&reader);
    if (engine & ~(MAL_IMAGE_MUTABLE_PRIMORDIALS | MAL_IMAGE_REALMS | MAL_IMAGE_ASSETS)) return "invalid image engine flags";
    if (((engine & MAL_IMAGE_MUTABLE_PRIMORDIALS) != 0) != MAL_RUNNER_MUTABLE_PRIMORDIALS)
        return "the image and runner have different primordials policies";
    if (((engine & MAL_IMAGE_REALMS) != 0) != MAL_RUNNER_REALMS)
        return "the image and runner have different realm policies";
    image->count = read_u32(&reader);
    uint32_t root_length;
    const uint8_t *root = read_string(&reader, &root_length);
    if (reader.error != nullptr || image->count == 0 || image->count > (size - 16) / 4)
        return "the image holds no families";
    if (memchr(root, '\0', root_length) != nullptr) return "the source root holds a NUL";
    const char *installer_error = read_installers(&reader, image);
    if (installer_error != nullptr || image->needs_companion) return installer_error;
    if (image->selects_assets != ((engine & MAL_IMAGE_ASSETS) != 0))
        return "asset data and installer selection disagree";
    if (image->selects_assets) {
#if MAL_RUNNER_ASSETS
        const uint8_t *start = reader.at;
        uint32_t length;
        read_string(&reader, &length);
        if (reader.error != nullptr) return "truncated asset table";
        size_t bytes = (size_t) length + 4;
        uint8_t *copy = malloc(bytes);
        if (copy == nullptr) return "out of memory";
        memcpy(copy, start, bytes);
        mal_poc_asset_bytes = copy;
        if (!mal_poc_prepare_assets()) return "invalid asset table";
#else
        return "this runner does not provide assets";
#endif
    }
    image->source_root = malloc((size_t) root_length + 1);
    if (image->source_root == nullptr) return "out of memory";
    memcpy(image->source_root, root, root_length);
    image->source_root[root_length] = '\0';
    image->families = calloc(image->count, sizeof(Family));
    image->by_symbol = calloc(image->count, sizeof(Family *));
    image->rows = calloc(image->count, sizeof(MalPocDefinition *));
    Text **callees = calloc(image->count, sizeof(Text *));
    Text **closures = calloc(image->count, sizeof(Text *));
    if (image->families == nullptr || image->by_symbol == nullptr || image->rows == nullptr || callees == nullptr ||
        closures == nullptr)
        return "out of memory";
    for (uint32_t index = 0; index < image->count; index++) {
        Family *family = &image->families[index];
        const char *error = read_family(&reader, family, &callees[index], &closures[index]);
        if (error != nullptr) return error;
        image->by_symbol[index] = family;
        image->rows[index] = &family->definition->row;
    }
    if (reader.at != reader.end) return "the image has trailing bytes";
    qsort(image->by_symbol, image->count, sizeof(Family *), compare_families);
    for (uint32_t index = 1; index < image->count; index++) {
        if (compare_families(&image->by_symbol[index - 1], &image->by_symbol[index]) == 0)
            return "two families define one symbol";
    }
    for (uint32_t index = 0; index < image->count; index++) {
        Family *family = &image->families[index];
        for (uint32_t op = 0; op < family->length; op++) {
            if (family->op[op] == MAL_OP_CALL) {
                const Text *symbol = &callees[index][family->a[op]];
                const Family *callee = find_family(image, symbol->bytes, symbol->length);
                // A direct call passes no capture vector, which a closure would read.
                if (callee == nullptr || callee->kind == FAMILY_CLOSURE)
                    return "a call reaches no function of the image";
                family->data[op].callee = callee;
            } else if (family->op[op] >= MAL_OP_MODULE_READ && family->op[op] <= MAL_OP_MODULE_ASSIGN) {
                const Text *symbol = &callees[index][family->a[op]];
                const Family *module = find_family(image, symbol->bytes, symbol->length);
                if (module == nullptr || module->kind != FAMILY_MODULE ||
                    (module->definition->row.flags & MAL_POC_DEFINITION_MODULE_GRAPH) ||
                    (module->definition->row.flags >> MAL_POC_DEFINITION_MODULE_CELL_SHIFT) == 0)
                    return "a module binding names no state in the image";
                family->data[op].definition = &module->definition->row;
            } else if (family->op[op] == MAL_OP_RUNTIME && family->a[op] == MAL_POC_RUNTIME_ASSET_HANDLE) {
                if (!image->selects_assets) return "an asset handle has no asset table";
            } else if (family->op[op] == MAL_OP_FUNCTION_VALUE) {
                const Text *symbol = &callees[index][family->a[op]];
                const Family *function = find_family(image, symbol->bytes, symbol->length);
                if (function == nullptr || function->kind == FAMILY_CLOSURE)
                    return "a function value names no standalone function of the image";
                family->data[op].definition = &function->definition->row;
            } else if (family->op[op] == MAL_OP_CLOSURE) {
                const Text *symbol = &closures[index][family->a[op]];
                const Family *created = find_family(image, symbol->bytes, symbol->length);
                if (created == nullptr || created->kind != FAMILY_CLOSURE)
                    return "a closure reaches no closure family of the image";
                if (created->capture_reads > family->capture_slots)
                    return "a closure reads capture slots its vector lacks";
                family->data[op].definition = &created->definition->row;
            }
        }
        free(callees[index]);
        free(closures[index]);
    }
    free(callees);
    free(closures);
    static const uint8_t entry_symbol[] = MAL_RUNNER_ENTRY_SYMBOL;
    *entry = find_family(image, entry_symbol, sizeof entry_symbol - 1);
    return *entry != nullptr && (*entry)->kind == FAMILY_MODULE ? nullptr : "the image has no entry";
}

static bool exception_pending(MalVm *vm) {
    return ((const uint8_t *) vm)[MAL_POC_VM_COMPLETION_KIND_OFFSET] == MAL_POC_COMPLETION_THROW;
}

static uintptr_t vm_word(MalVm *vm, size_t offset) {
    uintptr_t word;
    memcpy(&word, (const uint8_t *) vm + offset, sizeof word);
    return word;
}

static int32_t binary_op(uint8_t op) {
    switch (op) {
    case MAL_OP_ADD: return MAL_POC_ADD;
    case MAL_OP_SUB: return MAL_POC_SUB;
    case MAL_OP_MUL: return MAL_POC_MUL;
    case MAL_OP_DIV: return MAL_POC_DIV;
    case MAL_OP_MOD: return MAL_POC_MOD;
    case MAL_OP_LT: return MAL_POC_LT;
    case MAL_OP_LE: return MAL_POC_LE;
    case MAL_OP_GT: return MAL_POC_GT;
    case MAL_OP_GE: return MAL_POC_GE;
    case MAL_OP_EQ: return MAL_POC_EQ;
    case MAL_OP_NE: return MAL_POC_NE;
    case MAL_OP_STRICT_EQ: return MAL_POC_STRICT_EQ;
    case MAL_OP_POW: return MAL_POC_POW;
    case MAL_OP_BIT_AND: return MAL_POC_BIT_AND;
    case MAL_OP_BIT_OR: return MAL_POC_BIT_OR;
    case MAL_OP_BIT_XOR: return MAL_POC_BIT_XOR;
    case MAL_OP_SHIFT_LEFT: return MAL_POC_SHL;
    case MAL_OP_SHIFT_RIGHT: return MAL_POC_SHR;
    case MAL_OP_SHIFT_RIGHT_UNSIGNED: return MAL_POC_USHR;
    default: return MAL_POC_STRICT_NE;
    }
}

/* The values an operation passes on, read before it runs, so a jump moves its arguments in parallel. */
static void gather(MalValue *list, const MalValue *values, const int32_t *operands, int32_t start, int32_t count) {
    for (int32_t entry = 0; entry < count; entry++) list[entry] = values[operands[start + entry]];
}

/* What a frame needs beyond its arrays: the runner's own locals and a helper's entry. */
#define FRAME_MARGIN 1024

static MalValue root_pointer(const void *pointer) {
    return pointer == nullptr ? MAL_POC_UNDEFINED
        : MAL_RUNNER_OBJECT_CLASS | ((MalValue) (uintptr_t) pointer & MAL_POC_PAYLOAD_MASK);
}

static MalEnv *vector_of(MalValue value) {
    return (MalEnv *) (uintptr_t) (value == MAL_POC_UNDEFINED ? 0 : value & MAL_POC_PAYLOAD_MASK);
}

static MalPocSite *site_at(uint8_t *state, int32_t offset) {
    return (MalPocSite *) (state + offset);
}

static MalValue execute(
    MalVm *vm, const Family *family, MalValue this_value, MalEnv *captures, const MalValue *args, int32_t argc,
    MalValue new_target, MalValue callee, void *entry_state, volatile MalPocFrame *record, MalRootFrame *roots, bool poll_entry);

/* The image this process runs, loaded at launch, before the VM exists. */
static Image image;
static const Family *entry;

/*
 * Runs one family with the receiver, capture vector and arguments a caller passed.
 * Like native code, a pending exception leaves through the block's `Check` edge into
 * its handler, or returns undefined for the caller's own check to propagate.
 *
 * While it runs, its frame holds the record the runtime's stack walk reads, as a
 * compiled function's does. The walk finds the record in the frame of the caller of
 * whichever call it passes, so it may sit in this frame while `execute` makes the
 * calls; it is cleared before this returns, so no record outlives its activation.
 * The walk learns the record's offset from the frame pointer once, so `run` is never
 * inlined into a caller whose frame would place it elsewhere.
 */
static __attribute__((noinline)) MalValue run(
    MalVm *vm, const Family *family, MalValue this_value, MalEnv *captures, const MalValue *args, int32_t argc,
    MalValue new_target, MalValue callee, void *entry_state) {
    bool precise = (family->definition->row.flags & MAL_POC_DEFINITION_PRECISE_ROOTS) != 0;
    size_t frame = ((size_t) family->length + (size_t) family->elements + (size_t) family->widest +
        (precise ? (size_t) family->max_roots + 2 : 0)) * sizeof(MalValue) + FRAME_MARGIN;
    uintptr_t sp = (uintptr_t) __builtin_frame_address(0);
    uintptr_t limit = vm_word(vm, MAL_POC_VM_STACK_LIMIT_OFFSET);
    /* Published before the stack check, so an overflow names this function's entry as a compiled one's does. */
    volatile MalPocFrame record = {
        .descriptor = &mal_poc_frames,
        .frame = (uintptr_t) __builtin_frame_address(0),
        // The entry launcher's record is hidden, as compiled code hides it.
        .function = family == entry ? -1 : family->definition->row.function,
        .position = (int32_t) family->entry,
    };
    MalValue result = MAL_POC_UNDEFINED;
    if (limit != 0 && (sp < frame || sp - frame < limit))
        mal_poc_stack_overflow(vm);
    else {
        const bool poll_entry = sp - frame < vm_word(vm, MAL_POC_VM_ENTRY_STACK_LIMIT_OFFSET);
        MalFrameDescriptor descriptor = {.function_index = record.function};
        MalRootFrame roots = {.desc = &descriptor};
        if (precise) mal_poc_push_root_frame(vm, &roots);
        result = execute(vm, family, this_value, captures, args, argc, new_target, callee,
            entry_state, &record, precise ? &roots : nullptr, poll_entry);
        if (precise) mal_poc_pop_root_frame(vm, &roots);
    }
    record.descriptor = nullptr;
    return result;
}

/* Copy only live values; the execution's arrays can retain stale words between uses. */
static void publish_root_row(
    const Family *family, const Operation *operation, MalRootFrame *roots, MalFrameDescriptor *descriptor,
    const MalValue *values, const MalValue *elements, const MalValue *args, int32_t argc,
    MalValue this_value, MalEnv *captures, MalValue new_target, MalValue callee, void *entry_state) {
    descriptor->slot_count = 0;
    roots->argument_count = 0;
    roots->env = nullptr;
    for (uint32_t index = 0; index < operation->root_count; index++) {
        uint32_t slot = operation->roots[index];
        MalValue value;
        if (slot < family->length) {
            value = values[slot];
        } else {
            switch (slot - family->length) {
            case MAL_ROOT_ARGUMENTS:
                roots->arguments = args;
                roots->argument_count = args == nullptr ? 0 : argc;
                continue;
            case MAL_ROOT_CAPTURES:
                roots->env = captures;
                continue;
            case MAL_ROOT_THIS_VALUE: value = this_value; break;
            case MAL_ROOT_NEW_TARGET: value = new_target; break;
            case MAL_ROOT_CALLEE: value = callee; break;
            case MAL_ROOT_ENTRY_STATE: value = root_pointer(entry_state); break;
            default: value = elements[slot - family->length - MAL_ROOT_ELEMENTS]; break;
            }
        }
        roots->slots[descriptor->slot_count++] = value;
    }
}

static __attribute__((noinline)) MalValue execute(
    MalVm *vm, const Family *family, MalValue this_value, MalEnv *captures, const MalValue *args, int32_t argc,
    MalValue new_target, MalValue callee, void *entry_state, volatile MalPocFrame *record,
    MalRootFrame *roots, bool poll_entry) {
    MalValue values[family->length];
    MalValue elements[family->elements > 0 ? family->elements : 1];
    MalValue list[family->widest > 0 ? family->widest : 1];
    MalValue live[roots == nullptr ? 1 : (size_t) family->max_roots + 2];
    MalFrameDescriptor descriptor = {.function_index = record->function};
    if (roots != nullptr) {
        roots->slots = live;
        roots->desc = &descriptor;
    }
    for (uint32_t index = 0; index < family->length; index++) values[index] = MAL_POC_UNDEFINED;
    if (poll_entry) {
        if (roots != nullptr)
            publish_root_row(family, &family->data[0], roots, &descriptor,
                values, elements, args, argc, this_value, captures, new_target, callee, entry_state);
        if (!mal_poc_enter(vm)) return MAL_POC_UNDEFINED;
    }
    void *const *blocks = (void *const *) vm_word(vm, MAL_POC_VM_COMPILED_STATE_OFFSET);
    uint8_t *state = blocks[family->definition->row.function];

    int32_t block = 0;
    for (;;) {
        const int32_t from = block;
        int32_t index = family->block_start[block];
        int32_t last = family->block_start[block + 1] - 1;
        int32_t handler = family->op[last] == MAL_OP_CHECK ? family->c[last] : -1;
        for (;; index++) {
            int32_t a = family->a[index];
            int32_t b = family->b[index];
            int32_t c = family->c[index];
            const Operation *data = &family->data[index];
            MalValue result = MAL_POC_UNDEFINED;
            bool runtime = true;
            record->position = family->position[index];
            if (roots != nullptr && family->op[index] != MAL_OP_PHI)
                publish_root_row(family, data, roots, &descriptor,
                    values, elements, args, argc, this_value, captures, new_target, callee, entry_state);
            switch (family->op[index]) {
            case MAL_OP_PARAM:
                result = a < argc ? args[a] : MAL_POC_UNDEFINED;
                runtime = false;
                break;
            case MAL_OP_PHI:
                continue;
            case MAL_OP_NUMBER:
                result = family->numbers[a];
                runtime = false;
                break;
            case MAL_OP_UNDEFINED:
                runtime = false;
                break;
            case MAL_OP_NULL:
                result = MAL_POC_NULL;
                runtime = false;
                break;
            case MAL_OP_BOOLEAN:
                result = a != 0 ? MAL_POC_TRUE : MAL_POC_FALSE;
                runtime = false;
                break;
            case MAL_OP_ADD:
            case MAL_OP_SUB:
            case MAL_OP_MUL:
            case MAL_OP_DIV:
            case MAL_OP_MOD:
            case MAL_OP_POW:
            case MAL_OP_BIT_AND:
            case MAL_OP_BIT_OR:
            case MAL_OP_BIT_XOR:
            case MAL_OP_SHIFT_LEFT:
            case MAL_OP_SHIFT_RIGHT:
            case MAL_OP_SHIFT_RIGHT_UNSIGNED:
            case MAL_OP_LT:
            case MAL_OP_LE:
            case MAL_OP_GT:
            case MAL_OP_GE:
            case MAL_OP_EQ:
            case MAL_OP_NE:
            case MAL_OP_STRICT_EQ:
            case MAL_OP_STRICT_NE:
                result = mal_poc_binary(vm, binary_op(family->op[index]), values[a], values[b]);
                break;
            case MAL_OP_NEG:
                result = mal_poc_negate(vm, values[a]);
                break;
            case MAL_OP_BIT_NOT:
                result = mal_poc_unary(vm, MAL_POC_BIT_NOT, values[a]);
                break;
            case MAL_OP_TYPE_OF:
                result = mal_poc_unary(vm, MAL_POC_TYPEOF, values[a]);
                runtime = false;
                break;
            case MAL_OP_NOT:
                result = mal_poc_to_boolean(vm, values[a]) ? MAL_POC_FALSE : MAL_POC_TRUE;
                runtime = false;
                break;
            case MAL_OP_TO_NUMBER:
                result = b == 1 ? mal_poc_number(vm, values[a]) : mal_poc_to_number(vm, values[a]);
                break;
            case MAL_OP_CALL:
                gather(list, values, family->operands, b, c);
                mal_poc_direct_call_poll(vm);
                result = run(
                    vm, data->callee, MAL_POC_UNDEFINED, nullptr, list, c, MAL_POC_UNDEFINED, MAL_POC_UNDEFINED, nullptr);
                break;
            case MAL_OP_CALL_VALUE:
                gather(list, values, family->operands, b, c);
                result = mal_poc_call(vm, values[a], list, c);
                break;
            case MAL_OP_CALL_METHOD:
                gather(list, values, family->operands, b, c);
                result = mal_poc_call_method(vm, values[a], list[0], list + 1, c - 1);
                break;
            case MAL_OP_ARRAY:
                gather(list, values, family->operands, b, c);
                result = mal_poc_array_new(vm, list, c);
                break;
            case MAL_OP_OBJECT:
                gather(list, values, family->operands, b, c);
                result = mal_poc_object_new(vm, data->literal, c == 0 ? nullptr : (MalPocLiteralState *) (state + data->state), list, c);
                break;
            case MAL_OP_DESTRUCTURE:
                mal_poc_destructure(vm, values[a], &elements[data->element], c);
                break;
            case MAL_OP_ELEMENT:
                result = elements[family->data[a].element + b];
                runtime = false;
                break;
            case MAL_OP_CAPTURES:
                // Closures that capture nothing get no vector.
                if (family->capture_slots == 0) {
                    result = MAL_POC_UNDEFINED;
                    runtime = false;
                } else {
                    result = root_pointer(mal_poc_captures_new(vm, (int32_t) family->capture_slots));
                }
                break;
            case MAL_OP_CLOSURE:
                result = mal_poc_closure_new(vm, data->definition, vector_of(values[b]));
                break;
            case MAL_OP_CAPTURE_READ:
                memcpy(&result, (const uint8_t *) captures + MAL_POC_CAPTURE_SLOTS_OFFSET + (size_t) a * sizeof result,
                       sizeof result);
                runtime = false;
                break;
            case MAL_OP_CAPTURE_STORE:
                // A binding no closure reads has no slot, and its stores vanish.
                if (a >= 0) mal_poc_captures_store(vm, vector_of(values[c]), a, values[b]);
                runtime = false;
                break;
            case MAL_OP_INVOCATION:
                result = a == 0 ? new_target : callee;
                runtime = false;
                break;
            case MAL_OP_THIS:
                result = this_value;
                runtime = false;
                break;
            case MAL_OP_STRING:
                result = mal_poc_string(vm, data->name, (MalValue *) (state + data->state));
                runtime = false;
                break;
            case MAL_OP_TO_STRING:
                result = mal_poc_to_string(vm, values[a]);
                break;
            case MAL_OP_IS_EMPTY:
                result = values[a] == MAL_POC_EMPTY ? MAL_POC_TRUE : MAL_POC_FALSE;
                runtime = false;
                break;
            case MAL_OP_IS_NULLISH:
                result = values[a] == MAL_POC_NULL || values[a] == MAL_POC_UNDEFINED ? MAL_POC_TRUE : MAL_POC_FALSE;
                runtime = false;
                break;
            case MAL_OP_MODULE_READ:
            case MAL_OP_MODULE_INITIALIZE:
            case MAL_OP_MODULE_ASSIGN:
                gather(list, values, family->operands, b, c);
                result = mal_poc_module_binding(vm, data->definition, list, family->op[index] - MAL_OP_MODULE_READ);
                break;
            case MAL_OP_RUNTIME:
                switch (a) {
                case MAL_POC_RUNTIME_GET_ITERATOR:
                    result = mal_poc_get_iterator(vm, values[family->operands[b]], values[family->operands[b + 1]]);
                    break;
                case MAL_POC_RUNTIME_ITERATOR_STEP:
                    result = mal_poc_iterator_step(vm, values[family->operands[b]]);
                    break;
                case MAL_POC_RUNTIME_ITERATOR_CLOSE:
                    result = mal_poc_iterator_close(vm, values[family->operands[b]]);
                    break;
                case MAL_POC_RUNTIME_ITERATOR_CLOSE_QUIETLY:
                    result = mal_poc_iterator_close_quietly(vm, values[family->operands[b]]);
                    break;
                case MAL_POC_RUNTIME_STRING_CHAR_CODE_AT_CALL:
                    gather(list, values, family->operands, b, c);
                    result = mal_poc_string_char_code_at_call(vm, list[0], list[1], list[2]);
                    break;
                case MAL_POC_RUNTIME_REGEXP_EXEC_CALL:
                case MAL_POC_RUNTIME_REGEXP_TEST_CALL:
                    gather(list, values, family->operands, b, c);
                    result = a == MAL_POC_RUNTIME_REGEXP_EXEC_CALL
                        ? mal_poc_regexp_exec_call(vm, list[0], list[1], list[2])
                        : mal_poc_regexp_test_call(vm, list[0], list[1], list[2]);
                    break;
                default:
                    gather(list, values, family->operands, b, c);
#if MAL_RUNNER_ASSETS
                    if (a == MAL_POC_RUNTIME_ASSET_HANDLE) {
                        result = mal_poc_asset_handle(vm, a, list, c);
                        break;
                    }
#endif
                    result = mal_poc_runtime(vm, a, list, c);
                    break;
                }
                break;
            case MAL_OP_REST:
                result = mal_poc_array_new(vm, a < argc ? args + a : nullptr, a < argc ? argc - a : 0);
                break;
            case MAL_OP_FUNCTION_VALUE:
                result = mal_poc_function_value(vm, data->definition);
                runtime = false;
                break;
            case MAL_OP_GLOBAL:
                result = b == 1 ? mal_poc_global_typeof(vm, data->name, site_at(state, data->state))
                                : mal_poc_global(vm, data->name, site_at(state, data->state));
                break;
            case MAL_OP_SET_GLOBAL:
                if (b == 1) mal_poc_set_global_sloppy(vm, data->name, site_at(state, data->state), values[c]);
                else mal_poc_set_global(vm, data->name, site_at(state, data->state), values[c]);
                break;
            case MAL_OP_GET_NAMED:
                result = mal_poc_get(vm, values[a], data->name, site_at(state, data->state));
                break;
            case MAL_OP_SET_NAMED:
                mal_poc_set(vm, values[a], data->name, site_at(state, data->state), values[c]);
                break;
            case MAL_OP_SET_NAMED_SLOPPY:
                mal_poc_set_sloppy(vm, values[a], data->name, site_at(state, data->state), values[c]);
                break;
            case MAL_OP_GET_ELEMENT:
                result = mal_poc_get_element(vm, values[a], values[b], site_at(state, data->state));
                break;
            case MAL_OP_CODE_UNIT:
                result = mal_poc_int32(mal_poc_code_unit(vm, values[a], values[b]));
                runtime = false;
                break;
            case MAL_OP_UNIT_ELEMENT: {
                int32_t unit = (int32_t) (uint32_t) values[c];
                result = unit >= 0 ? mal_poc_cached_code_unit(vm, unit) : 0;
                if (result == 0)
                    result = mal_poc_get_element(vm, values[a], values[b], site_at(state, data->state));
                break;
            }
            case MAL_OP_UNIT_EQ:
            case MAL_OP_UNIT_NE: {
                int32_t unit = (int32_t) (uint32_t) values[a];
                bool equal = unit >= 0 ? unit == c
                                       : mal_poc_string_equals_code_unit(vm, values[b], (uint32_t) c) == MAL_POC_TRUE;
                result = equal == (family->op[index] == MAL_OP_UNIT_EQ) ? MAL_POC_TRUE : MAL_POC_FALSE;
                runtime = false;
                break;
            }
            case MAL_OP_SET_ELEMENT:
                mal_poc_set_element(vm, values[a], values[b], values[c]);
                break;
            case MAL_OP_SET_ELEMENT_SLOPPY:
                mal_poc_set_element_sloppy(vm, values[a], values[b], values[c]);
                break;
            case MAL_OP_PROPERTY_KEY:
                result = mal_poc_property_key(vm, values[a], values[b]);
                break;
            case MAL_OP_MATH_CALL: {
                // Native code computes the builtin directly while the primordials are
                // intact; reading `Math` and its member is unobservable then, so the
                // generic path is the same program.
                MalValue math = mal_poc_global(vm, data->math, site_at(state, data->state));
                if (!exception_pending(vm)) {
                    if (roots != nullptr) live[descriptor.slot_count++] = math;
                    MalValue member = mal_poc_get(vm, math, data->name, site_at(state, data->state) + 1);
                    gather(list, values, family->operands, b, c);
                    if (!exception_pending(vm)) {
                        if (roots != nullptr) live[descriptor.slot_count++] = member;
                        result = mal_poc_call_method(vm, member, math, list, c);
                    }
                }
                break;
            }
            case MAL_OP_RESUMING:
                result = entry_state != nullptr ? MAL_POC_TRUE : MAL_POC_FALSE;
                runtime = false;
                break;
            case MAL_OP_RESUME:
                result = mal_poc_int32(mal_poc_resume(vm, entry_state, &elements[data->element], a));
                runtime = false;
                break;
            case MAL_OP_RESTORE:
                result = elements[family->data[a].element + b];
                runtime = false;
                break;
            case MAL_OP_RESUME_MODE:
                result = mal_poc_int32(argc);
                runtime = false;
                break;
            case MAL_OP_RESUMED:
                // A resumption passes its mode as the argument count and the sent value as `new.target`.
                if (a == 0 && argc == MAL_POC_RESUME_THROW)
                    mal_poc_throw(vm, new_target);
                else
                    result = new_target;
                break;
            case MAL_OP_SUSPEND:
                list[MAL_POC_AWAIT_THIS] = this_value;
                list[MAL_POC_AWAIT_CALLEE] = (family->definition->row.flags & MAL_POC_DEFINITION_GENERATOR) &&
                    (a & ((1 << MAL_POC_SUSPENSION_KIND_BITS) - 1)) != MAL_POC_SUSPENSION_START
                    ? (MalValue) (uintptr_t) entry_state : callee;
                list[MAL_POC_AWAIT_CAPTURES] = (MalValue) (uintptr_t) captures;
                list[MAL_POC_AWAIT_POSITION] = (MalValue) family->position[index];
                gather(list + MAL_POC_AWAIT_OPERANDS, values, family->operands, b, c);
                return mal_poc_await(
                    vm, list, c, a, family->a[family->resume], &family->definition->row);
            case MAL_OP_RETURN:
                return (family->definition->row.flags & MAL_POC_DEFINITION_GENERATOR)
                    ? mal_poc_generator_complete(vm, entry_state, values[a]) : values[a];
            case MAL_OP_JUMP: {
                gather(list, values, family->operands, b, c);
                int32_t target = family->block_start[a];
                for (int32_t entry = 0; entry < c; entry++) values[target + entry] = list[entry];
                block = a;
                goto next_block;
            }
            case MAL_OP_BRANCH:
                block = mal_poc_to_boolean(vm, values[a]) ? b : c;
                goto next_block;
            case MAL_OP_CHECK:
                block = b;
                goto next_block;
            case MAL_OP_THROW:
                mal_poc_throw(vm, values[a]);
                return MAL_POC_UNDEFINED;
            case MAL_OP_EXCEPTION:
                result = mal_poc_catch(vm);
                // A termination stays pending and leaves the function past every handler.
                if (exception_pending(vm)) return MAL_POC_UNDEFINED;
                runtime = false;
                break;
            default:
                abort();
            }
            values[index] = result;
            if (runtime && exception_pending(vm)) {
                if (handler < 0) return MAL_POC_UNDEFINED;
                block = handler;
                goto next_block;
            }
        }
    next_block:
        /*
         * A loop that calls nothing never reaches a function entry, so an edge back to
         * a loop header polls the entry limit too. The frame passed the entry check, so
         * the helper cannot throw a stack overflow here; a termination leaves past every
         * handler.
         */
        if (block <= from &&
            (uintptr_t) __builtin_frame_address(0) < vm_word(vm, MAL_POC_VM_ENTRY_STACK_LIMIT_OFFSET)) {
            if (roots != nullptr) {
                int32_t next = family->block_start[block] + (int32_t) phi_count(family, block);
                publish_root_row(family, &family->data[next], roots, &descriptor,
                    values, elements, args, argc, this_value, captures, new_target, callee, entry_state);
            }
            if (!mal_poc_enter(vm)) return MAL_POC_UNDEFINED;
        }
    }
}

static uint8_t *read_file(const char *path, size_t *size) {
    FILE *file = fopen(path, "rb");
    if (file == nullptr) return nullptr;
    uint8_t *bytes = nullptr;
    if (fseek(file, 0, SEEK_END) == 0) {
        long length = ftell(file);
        if (length > 0 && fseek(file, 0, SEEK_SET) == 0) {
            bytes = malloc((size_t) length);
            if (bytes != nullptr && fread(bytes, 1, (size_t) length, file) == (size_t) length)
                *size = (size_t) length;
            else {
                free(bytes);
                bytes = nullptr;
            }
        }
    }
    fclose(file);
    return bytes;
}

/* Every function object of the image enters here; the row it was created from names its family. */
static MalValue closure_entry(
    MalVm *vm, MalValue this_value, const MalValue *args, int32_t arg_count, MalValue new_target, MalEnv *captures,
    MalValue callee, void *entry_state) {
    const MalPocDefinition *row = mal_poc_callee_definition(vm, callee);
    if (row == nullptr) abort();
    const Definition *definition = (const Definition *) ((const uint8_t *) row - offsetof(Definition, row));
    MalValue result = run(vm, definition->family, this_value, captures, args, arg_count, new_target, callee, entry_state);
    if ((row->flags & MAL_POC_DEFINITION_GENERATOR) && exception_pending(vm))
        return mal_poc_generator_complete(vm, entry_state, MAL_POC_UNDEFINED);
    return result;
}

#ifdef MAL_RUNNER_COMPANION
static char *runner_path(void) {
#if defined(__APPLE__)
    uint32_t size = 0;
    (void) _NSGetExecutablePath(nullptr, &size);
    char *path = malloc(size);
    if (path == nullptr) return nullptr;
    char *resolved = _NSGetExecutablePath(path, &size) == 0 ? realpath(path, nullptr) : nullptr;
    free(path);
    return resolved;
#else
    return realpath("/proc/self/exe", nullptr);
#endif
}

[[noreturn]] static void launch_companion(char **argv) {
    char *path = runner_path();
    if (path == nullptr) {
        fputs("maligator runner: cannot locate the full runner beside this executable\n", stderr);
        exit(2);
    }
    // realpath supplies an absolute path even when the runner was invoked through PATH.
    const size_t directory = (size_t) (strrchr(path, '/') - path) + 1;
    char *companion = malloc(directory + sizeof MAL_RUNNER_COMPANION);
    if (companion == nullptr) {
        fputs("maligator runner: out of memory\n", stderr);
        exit(2);
    }
    memcpy(companion, path, directory);
    memcpy(companion + directory, MAL_RUNNER_COMPANION, sizeof MAL_RUNNER_COMPANION);
    execv(companion, argv);
    fprintf(stderr, "maligator runner: cannot execute %s: %s\n", companion, strerror(errno));
    exit(2);
}
#endif

void mal_poc_launch(MalPocLaunch *launch) {
    if (launch->argc < 2 || launch->argv[1][0] == '\0') {
        fputs("usage: maligator-runner <app.image> [arguments...]\n", stderr);
        exit(2);
    }
    const char *path = launch->argv[1];
    size_t size = 0;
    uint8_t *bytes = read_file(path, &size);
    if (bytes == nullptr) {
        fprintf(stderr, "maligator runner: cannot read %s\n", path);
        exit(2);
    }
    const char *error = load_image(bytes, size, &image, &entry);
    if (error != nullptr) {
        fprintf(stderr, "maligator runner: %s: %s\n", path, error);
        exit(2);
    }
    free(bytes);
#ifdef MAL_RUNNER_COMPANION
    if (image.needs_companion) launch_companion(launch->argv);
#endif
    // Closures and function values are called through their row, which names the
    // family; a module body's row only names its frames.
    for (uint32_t index = 0; index < image.count; index++)
        image.rows[index]->entry = (void *) (MalPocEntry) closure_entry;
    launch->definitions = image.rows;
    launch->definition_count = (int32_t) image.count;
    launch->entry_definition = &entry->definition->row;
    launch->source_root = image.source_root;
    // The image path is the runner's argument; the program's own start after it.
    launch->argv[1] = launch->argv[0];
    launch->argv++;
    launch->argc--;
}

MalValue mal_app_main(MalVm *vm) {
    return run(vm, entry, MAL_POC_UNDEFINED, nullptr, nullptr, 0, MAL_POC_UNDEFINED, MAL_POC_UNDEFINED, nullptr);
}

#ifdef MAL_RUNNER_FIXTURE
int mal_poc_run_fixture_main(int argc, char **argv);

int main(int argc, char **argv) {
    MalPocLaunch launch = {.argc = argc, .argv = argv, .source_root = mal_poc_source_root};
    mal_poc_launch(&launch);
    // The fixture owns VM startup and may enter through mal_vm_init directly.
    mal_poc_prepare(&launch);
    return mal_poc_run_fixture_main(launch.argc, launch.argv);
}
#endif

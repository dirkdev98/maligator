#include "pack_operation_scope.h"
#include "portable_executor.h"
#include "gc_root_frame.h"
#include "portable_ops.h"

#include <limits.h>
#include <math.h>
#include <stdatomic.h>
#include <stddef.h>
#include <stdlib.h>
#include <string.h>

static const struct {
    int32_t least;
    int32_t most;
    int32_t group;
} runtime_operands[] = MAL_RUNNER_RUNTIME_OPERANDS;
static_assert(sizeof runtime_operands / sizeof *runtime_operands == MAL_POC_RUNTIME_FUNCTION_COUNT,
    "portable runtime operands");

typedef struct Family Family;

typedef struct Allocation {
    struct Allocation *next;
    size_t capacity;
    size_t available;
    alignas(max_align_t) uint8_t bytes[];
} Allocation;

/* What `count` elements of `element_size` bytes take in an arena, or 0 when that overflows. */
static size_t arena_bytes(size_t count, size_t element_size) {
    if (count == 0) count = 1;
    const size_t alignment = alignof(max_align_t);
    if (count > (SIZE_MAX - sizeof(Allocation) - alignment) / element_size) return 0;
    return (count * element_size + alignment - 1) & ~(alignment - 1);
}

/* Adds a zeroed block of `capacity` bytes, which allocations then carve from its end. */
static Allocation *add_block(Allocation **arena, size_t capacity) {
    Allocation *block = malloc(sizeof(*block) + capacity);
    if (block == nullptr) return nullptr;
    block->next = *arena;
    block->capacity = capacity;
    block->available = capacity;
    *arena = block;
    memset(block->bytes, 0, capacity);
    return block;
}

static void *allocate(Allocation **arena, size_t count, size_t size) {
    size_t bytes = arena_bytes(count, size);
    if (bytes == 0) return nullptr;
    Allocation *block = *arena;
    if (block == nullptr || block->available < bytes) {
        // A large allocation must leave the following bump cursor similarly aligned.
        block = add_block(arena, bytes > 16384 ? bytes : 16384);
        if (block == nullptr) return nullptr;
    }
    block->available -= bytes;
    return block->bytes + block->available;
}

/* The memory an arena holds, headers included. */
static size_t arena_size(const Allocation *block) {
    size_t total = 0;
    for (; block != nullptr; block = block->next) total += sizeof(*block) + block->capacity;
    return total;
}

static void release_allocations(Allocation *block) {
    while (block != nullptr) {
        Allocation *next = block->next;
        free(block);
        block = next;
    }
}

/* A definition clone carries the execution binding the shared entry needs. */
typedef struct Definition {
    const Family *family;
    const MalPortableBinding *binding;
    /* Followed by its name, file and position table, as the image holds the row. */
    MalPocDefinition row;
} Definition;

/* One operation of a family and what it needs at execution, resolved when the image loads. */
typedef struct Operation {
    uint8_t op;
    /* While the image loads: whether `execute` takes a step for it. */
    bool steps;
    /* A comparison: whether the next step branches on its result. */
    bool branches;
    /* Jump: whether its arguments can move in order, since none reads a slot an earlier one set. */
    bool sequential;
    /* GetElement: whether its key is a string the registration keeps. */
    bool registered_key;
    /* The word of the frame its result goes to. */
    int32_t slot;
    /*
     * While the image loads, its operands name values and a jump, branch or check names
     * blocks. `lay_out_code` replaces them by slots and by code.
     */
    int32_t a;
    int32_t b;
    int32_t c;
    /* One more than the position table row it reports, or zero. */
    int32_t position;
    /*
     * The byte offset of the operation's state in its family's block: a site for a
     * named access, followed by the member's site for MathCall; the key words of a
     * literal's entries or a string's name.
     */
    int32_t state;
    /* A runtime producer's frame region is independent of its persistent state. */
    int32_t output;
    /* Global, GetNamed and SetNamed; the member of Math for MathCall; String's name. */
    MalPocName *name;
    union {
        MalValue number;
        /* MathCall: the global `Math`. */
        MalPocName *math;
        MalPocLiteral *literal;
        /* Call: resolved once every family of the image is read. */
        const Family *callee;
    };
    union {
        /* String: its slot among a registration's collectable strings, or -1 when it stays interned. */
        int32_t string;
        /* Closure, FunctionValue and module bindings resolve to a local family. */
        uint32_t definition;
        /*
         * Destructure and Resume: the first of its elements in the frame's element area.
         * Element and Restore: the one it reads, or -1 for a field the call it names returned.
         */
        int32_t element;
        /* Jump: where the slots of its target's parameters are in the family's operands. */
        int32_t parameters;
        /* Runtime: the constant slot a context operation accesses, or -1. */
        int32_t context_slot;
    };
    /* In a family with precise roots: the values that are live when it runs, as slots of its frame. */
    const MalFrameDescriptor *roots;
} Operation;

/* The words of a frame that hold what a MathCall looks up, after its elements: `Math` and the member. */
#define FOUND_VALUES 2

typedef enum FamilyKind { FAMILY_MODULE, FAMILY_FUNCTION, FAMILY_CLOSURE } FamilyKind;

struct Family {
    Allocation **arena;
    uint32_t index;
    uint32_t definition_size;
    /* What the copied positions of its definition stand for. */
    MalPocCopiedPosition *copied;
    MalPocImageAttachment *module_image;
    const uint8_t *symbol;
    uint32_t symbol_length;
    /* The function its frames name: itself, or the public one of a private entry. */
    const Family *reported;
    FamilyKind kind;
    /* In a closure: one past the highest capture slot it reads. */
    uint32_t capture_reads;
    /* One more than the position table row the entry check reports, zero for none. */
    uint32_t entry;
    Definition *definition;
    uint32_t length;
    uint32_t blocks;
    /* The words of a frame that hold values, which values share as the compiler assigned them. */
    uint32_t slots;
    /* The operations by value, and each block's first, which only loading reads. */
    Operation *operations;
    int32_t *block_start;
    /* The steps of each block, the first of them by block, and where a block's exceptions go or -1. */
    const Operation *code;
    int32_t *block_code;
    int32_t *handlers;
    /* What a frame's slots start as: the constants, and undefined for the others. */
    MalValue *initial;
    /* The slots of every operand list, followed by those of each block's parameters. */
    int32_t *operands;
    uint32_t operand_count;
    /* Elements all its Destructure and Resume operations produce. */
    int32_t elements;
    /* The longest operand list one operation passes on. */
    int32_t widest;
    /* What its returns leave in the argument list of a caller, besides their value. */
    int32_t further_fields;
    /* A resumable family's Resume operation, which every Restore reads; -1 otherwise. */
    int32_t resume;
    /* The slots a suspension saves and that operation restores. */
    int32_t resume_slots;
};

struct MalPortablePlan {
    _Atomic uint32_t references;
    /* The isolate whose budget holds the plan until its last reference, or null for the process. */
    MalVm *owner;
    /* The plan's own memory, charged to its owner. */
    size_t bytes;
    Allocation *arena;
    Family *families;
    uint32_t count;
    /* The string constants a registration keeps collectable. */
    uint32_t strings;
    const Family *entry;
    char *source_root;
    const uint8_t *assets;
    bool installers[MAL_RUNNER_INSTALLER_COUNT + 1];
    bool precise;
    bool process_state;
    /* Whether its code creates module namespaces; see mal_portable_register_module. */
    bool namespaces;
};

struct MalPortableBinding {
    MalPortablePlan *plan;
    MalVm *vm;
    /* The binding's own memory, which its registration charges. */
    size_t bytes;
    const void *realm;
    MalValue owner;
    void **blocks;
    Allocation *arena;
    MalPocDefinition **rows;
    /* A registration's string constants, which its owner traces; null without a VM. */
    MalValue *strings;
};

static const char *const installer_names[] = MAL_RUNNER_INSTALLER_NAMES;

/* Images are little-endian, as every target of the pack is. */
typedef struct Reader {
    const uint8_t *at;
    const uint8_t *end;
    const char *error;
    Allocation **arena;
    /* What only loading needs. */
    Allocation **scratch;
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
static void *read_column(Reader *reader, Allocation **arena, uint32_t count, size_t size) {
    const uint8_t *bytes = read_bytes(reader, (uint64_t) count * size);
    if (bytes == nullptr) return nullptr;
    void *column = allocate(arena, count, size);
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
    memcpy(at, bytes, length & ~MAL_POC_PRIVATE_NAME_FLAG);
    row->offset = (int32_t) (at - (uint8_t *) row);
    row->length = (int32_t) length;
}

static MalPocName *new_name(Allocation **arena, const uint8_t *bytes, uint32_t length) {
    MalPocName *name = allocate(arena, 1, sizeof(MalPocName) + (length & ~MAL_POC_PRIVATE_NAME_FLAG));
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

/* Whether an operand names an operation that gives a value, and so has a slot. */
static bool is_value(const Family *family, int32_t value) {
    return in_range(value, family->length) && in_range(family->operations[value].slot, family->slots);
}

static bool is_value_list(const Family *family, int32_t start, int32_t count, uint32_t operands) {
    if (start < 0 || count < 0 || (uint64_t) start + (uint64_t) count > operands) return false;
    for (int32_t entry = start; entry < start + count; entry++) {
        if (!is_value(family, family->operands[entry])) return false;
    }
    return true;
}

static const uint8_t operand_shapes[] = MAL_RUNNER_OPERAND_SHAPES;

static uint32_t phi_count(const Family *family, int32_t block) {
    uint32_t count = 0;
    for (int32_t index = family->block_start[block];
         index < family->block_start[block + 1] && family->operations[index].op == MAL_OP_PHI; index++)
        count++;
    return count;
}

static bool is_vector(const Family *family, int32_t value) {
    return family->operations[value].op == MAL_OP_CAPTURES;
}

static bool is_terminator(uint8_t op) {
    return op == MAL_OP_RETURN || op == MAL_OP_JUMP || op == MAL_OP_BRANCH || op == MAL_OP_CHECK ||
           op == MAL_OP_THROW || op == MAL_OP_SUSPEND;
}

/* Checks one operation's operands and resolves what it needs; returns an error or nullptr. */
static const char *prepare_operation(
    Family *family, int32_t index, uint32_t operands, const uint8_t *numbers, uint32_t number_count, const Text *names,
    uint32_t name_count, MalPocLiteral **literals, uint32_t literal_count, uint32_t callee_count,
    uint32_t closure_count, const Text *math) {
    Operation *operation = &family->operations[index];
    int32_t a = operation->a;
    int32_t b = operation->b;
    int32_t c = operation->c;
    if (operation->op >= sizeof operand_shapes) return "an operation is unknown to this runner";
    const uint8_t shape = operand_shapes[operation->op];
    if (((shape & MAL_OPERAND_A) && !is_value(family, a)) || ((shape & MAL_OPERAND_B) && !is_value(family, b)) ||
        ((shape & MAL_OPERAND_C) && !is_value(family, c)))
        return "an operand names no value";
    if ((shape & MAL_OPERAND_LIST) && !is_value_list(family, b, c, operands)) return "an operand list names no values";
    switch (operation->op) {
    case MAL_OP_PARAM:
        return a >= 0 ? nullptr : "a parameter index is negative";
    case MAL_OP_PHI:
    case MAL_OP_UNDEFINED:
    case MAL_OP_NULL:
    case MAL_OP_EXCEPTION:
    case MAL_OP_CAPTURES:
    case MAL_OP_THIS:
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
    case MAL_OP_PRESENT_ELEMENT:
    case MAL_OP_SET_ELEMENT:
    case MAL_OP_SET_ELEMENT_SLOPPY:
    case MAL_OP_PROPERTY_KEY:
    case MAL_OP_CODE_UNIT:
    case MAL_OP_NEG:
    case MAL_OP_NOT:
    case MAL_OP_BIT_NOT:
    case MAL_OP_TYPE_OF:
    case MAL_OP_THROW:
    case MAL_OP_TO_STRING:
    case MAL_OP_IS_EMPTY:
    case MAL_OP_INT32OF:
    case MAL_OP_ONLY_UNIT:
        return nullptr;
    case MAL_OP_IS_NULLISH:
        return c == 0 || c == 1 ? nullptr : "a test for a missing value or not has another answer";
    case MAL_OP_IS_BUILTIN:
        return a >= MAL_POC_REFLECT_APPLY && a < MAL_POC_BUILTIN_COUNT
            ? nullptr : "a test for an unknown built-in";
    case MAL_OP_TYPEOF_IS:
        return b >= 0 && b < MAL_POC_TYPEOF_ANSWERS && (c == 0 || c == 1) ? nullptr : "a test for no answer of typeof";
    case MAL_OP_NUMBER: {
        if (!in_range(a, number_count)) return "a number is out of range";
        double value;
        memcpy(&value, numbers + (size_t) a * sizeof value, sizeof value);
        operation->number = box_number(value);
        return nullptr;
    }
    case MAL_OP_BOOLEAN:
        return a == 0 || a == 1 ? nullptr : "a boolean is neither 0 nor 1";
    case MAL_OP_UNIT_ELEMENT:
        return family->operations[c].op == MAL_OP_CODE_UNIT ? nullptr : "an element reads no code unit";
    case MAL_OP_UNIT_EQ:
    case MAL_OP_UNIT_NE:
        return family->operations[a].op == MAL_OP_CODE_UNIT && c >= 0 && c <= 0xFFFF
                   ? nullptr
                   : "a code unit comparison is out of range";
    case MAL_OP_TO_NUMBER:
        return b == 0 || b == 1 ? nullptr : "invalid numeric conversion";
    case MAL_OP_RETURN:
        if (c > family->further_fields) family->further_fields = c;
        return nullptr;
    case MAL_OP_STRING:
        if (!in_range(a, name_count)) return "a string is out of range";
        operation->name = new_name(family->arena, names[a].bytes, names[a].length);
        return operation->name != nullptr ? nullptr : "out of memory";
    case MAL_OP_INVOCATION:
        return family->kind != FAMILY_MODULE && (a == 0 || a == 1) ? nullptr : "invalid invocation binding";
    case MAL_OP_REST:
        return a >= 0 && family->kind != FAMILY_MODULE ? nullptr : "a rest parameter is out of range";
    case MAL_OP_FUNCTION_VALUE:
        return in_range(a, callee_count) ? nullptr : "a function value is out of range";
    case MAL_OP_DESTRUCTURE:
        if (c < 0 || c > INT32_MAX - family->elements) return "a destructuring is out of range";
        operation->element = family->elements;
        family->elements += c;
        return nullptr;
    case MAL_OP_ELEMENT: {
        if (!in_range(a, index)) return "an element has no earlier producer";
        const Operation *producer = &family->operations[a];
        // Linking checks a field against what the callee returns.
        if (producer->op == MAL_OP_CALL && b >= 1) {
            operation->element = -1;
            return nullptr;
        }
        if (!(producer->op == MAL_OP_DESTRUCTURE && in_range(b, (uint32_t) producer->c)) &&
            !(producer->op == MAL_OP_RUNTIME &&
                ((producer->a == MAL_POC_RUNTIME_ITERATOR_DELEGATE && b == 0) ||
                 (producer->a == MAL_POC_RUNTIME_DELEGATE_START && in_range(b, 2)) ||
                 (producer->a == MAL_POC_RUNTIME_BUILTIN_RESULT_CALL &&
                    in_range(b, MAL_POC_BUILTIN_RESULT_WORDS)))))
            return "an element reads no earlier frame region";
        operation->element = (producer->op == MAL_OP_RUNTIME ? producer->output : producer->element) + b;
        return nullptr;
    }
    case MAL_OP_GLOBAL:
    case MAL_OP_SET_GLOBAL:
        if (!in_range(a, name_count)) return "a name is out of range";
        if (b != 0 && b != 1) return "a global access is out of range";
        operation->name = new_name(family->arena, names[a].bytes, names[a].length);
        return operation->name != nullptr ? nullptr : "out of memory";
    case MAL_OP_GET_NAMED:
    case MAL_OP_SET_NAMED:
    case MAL_OP_SET_NAMED_SLOPPY:
        if (!in_range(b, name_count)) return "a name is out of range";
        operation->name = new_name(family->arena, names[b].bytes, names[b].length);
        return operation->name != nullptr ? nullptr : "out of memory";
    case MAL_OP_CALL:
    case MAL_OP_ARRAY:
    case MAL_OP_OBJECT:
    case MAL_OP_MATH_CALL:
    case MAL_OP_BUILTIN_CALL:
    case MAL_OP_CALL_VALUE:
    case MAL_OP_CALL_METHOD:
    case MAL_OP_JUMP:
    case MAL_OP_MODULE_INITIALIZE:
    case MAL_OP_MODULE_ASSIGN:
    case MAL_OP_RUNTIME:
        if (c > family->widest) family->widest = c;
        break;
    case MAL_OP_BRANCH:
    case MAL_OP_CHECK:
        return in_range(b, family->blocks) && in_range(c, family->blocks) &&
                       phi_count(family, b) == 0 && phi_count(family, c) == 0
                   ? nullptr
                   : "a branch targets no block without parameters";
    case MAL_OP_CLOSURE:
        return in_range(a, closure_count) && is_vector(family, b) ? nullptr : "a closure is out of range";
    case MAL_OP_MODULE_READ:
        if (!in_range(a, callee_count) || !(b == -1 && c < 0 ? true : in_range(b, name_count)))
            return "a module binding is out of range";
        if (b >= 0) operation->name = new_name(family->arena, names[b].bytes, names[b].length);
        return b < 0 || operation->name != nullptr ? nullptr : "out of memory";
    case MAL_OP_CAPTURE_READ:
        if (family->kind != FAMILY_CLOSURE || a < 0) return "a capture read is outside a closure";
        if ((uint32_t) a >= family->capture_reads) family->capture_reads = (uint32_t) a + 1;
        return nullptr;
    case MAL_OP_CAPTURE_STORE:
        return a >= -1 && is_vector(family, c)
                   ? nullptr
                   : "a capture store is out of range";
    case MAL_OP_RESUMING:
        return index == 0 ? nullptr : "a resumption test is not the entry";
    case MAL_OP_RESUME:
        if (index != family->resume || a < 0 || a > INT32_MAX - family->elements) return "a resume is not its family's dispatch";
        operation->element = family->elements;
        family->elements += a;
        family->resume_slots = a;
        return nullptr;
    case MAL_OP_RESTORE:
        return family->resume >= 0 && a == family->resume && in_range(b, (uint32_t) family->operations[a].a) && c >= 0
                   ? nullptr
                   : "a restore reads no saved slot";
    case MAL_OP_RESUME_MODE:
        return family->resume >= 0 && (family->definition->row.flags & MAL_POC_DEFINITION_GENERATOR)
            ? nullptr : "a resume mode is outside a generator";
    case MAL_OP_RESUMED:
        return family->resume >= 0 && (a == 0 || a == 1) ? nullptr : "invalid resumed value";
    case MAL_OP_SUSPEND:
        if (family->resume < 0 || a < 0 || c < 2 || c - 2 > family->operations[family->resume].a || c > INT32_MAX - MAL_POC_AWAIT_OPERANDS)
            return "a suspension does not fit its family's slots";
        if (c + MAL_POC_AWAIT_OPERANDS > family->widest) family->widest = c + MAL_POC_AWAIT_OPERANDS;
        return nullptr;
    default:
        return "an operation is unknown to this runner";
    }
    switch (operation->op) {
    case MAL_OP_CALL:
        return in_range(a, callee_count) ? nullptr : "a callee is out of range";
    case MAL_OP_OBJECT:
        if (!in_range(a, literal_count) || literals[a]->count != c)
            return "an object literal is out of range";
        operation->literal = literals[a];
        return nullptr;
    case MAL_OP_MATH_CALL:
        if (!in_range(a, name_count)) return "a Math member is out of range";
        operation->name = new_name(family->arena, names[a].bytes, names[a].length);
        operation->math = new_name(family->arena, math->bytes, math->length);
        return operation->name != nullptr && operation->math != nullptr ? nullptr : "out of memory";
    case MAL_OP_BUILTIN_CALL:
        return in_range(a, MAL_POC_BUILTIN_COUNT) && (!mal_poc_builtin_has_receiver(a) || c > 0)
            ? nullptr : "a built-in function or receiver is out of range";
    case MAL_OP_CALL_METHOD:
        return c >= 1 ? nullptr : "a method call has no receiver";
    case MAL_OP_MODULE_INITIALIZE:
    case MAL_OP_MODULE_ASSIGN:
        return in_range(a, callee_count) && c == (operation->op == MAL_OP_MODULE_ASSIGN ? 3 : 2)
                   ? nullptr : "a module binding is out of range";
    case MAL_OP_RUNTIME: {
        if (a < 0 || a >= MAL_POC_RUNTIME_FUNCTION_COUNT) return "a runtime operation is unknown";
        int32_t least = runtime_operands[a].least;
        if (c < least || c > runtime_operands[a].most || (c - least) % runtime_operands[a].group != 0)
            return "a runtime operation has the wrong number of operands";
        if (a == MAL_POC_RUNTIME_DELEGATE_CALL || a == MAL_POC_RUNTIME_GENERATOR_FIRST_RUN ||
            a == MAL_POC_RUNTIME_SPREAD_GENERATOR_CALL || a == MAL_POC_RUNTIME_ITERATOR_GENERATOR_CALL ||
            a == MAL_POC_RUNTIME_DESTRUCTURE_GENERATOR_CALL || a == MAL_POC_RUNTIME_ARRAY_FROM_GENERATOR_CALL)
            return "a native-only generator operation";
        if (a == MAL_POC_RUNTIME_FRAME_TEXT_APPEND || a == MAL_POC_RUNTIME_FRAME_TEXT_FINISH ||
            a == MAL_POC_RUNTIME_JOIN_AROUND_NUMBER)
            return "a native-only text operation";
        if (a == MAL_POC_RUNTIME_ITERATOR_DELEGATE || a == MAL_POC_RUNTIME_DELEGATE_START ||
            a == MAL_POC_RUNTIME_BUILTIN_RESULT_CALL) {
            int32_t count = a == MAL_POC_RUNTIME_DELEGATE_START ? 2
                : a == MAL_POC_RUNTIME_BUILTIN_RESULT_CALL ? MAL_POC_BUILTIN_RESULT_WORDS : 1;
            if (family->elements > INT32_MAX - count) return "too many frame results";
            operation->output = family->elements;
            family->elements += count;
        }
        return nullptr;
    }
    case MAL_OP_JUMP:
        return in_range(a, family->blocks) && phi_count(family, a) == (uint32_t) c
                   ? nullptr : "a jump does not match its target's parameters";
    default:
        return nullptr;
    }
}

/* The sites and key words an operation keeps in its family's state block. */
static void state_of(const Family *family, int32_t index, int32_t *sites, int32_t *keys) {
    *sites = 0;
    *keys = 0;
    switch (family->operations[index].op) {
    case MAL_OP_GLOBAL:
    case MAL_OP_SET_GLOBAL:
    case MAL_OP_GET_NAMED:
    case MAL_OP_GET_ELEMENT:
    case MAL_OP_UNIT_ELEMENT:
    case MAL_OP_SET_NAMED:
    case MAL_OP_SET_NAMED_SLOPPY:
        *sites = 1;
        break;
    case MAL_OP_RUNTIME:
        switch (family->operations[index].a) {
        case MAL_POC_RUNTIME_BUILTIN_RESULT_CALL:
        case MAL_POC_RUNTIME_BUILTIN_RESULT_READ:
        case MAL_POC_RUNTIME_BUILTIN_RESULT_DISCARD:
            *sites = 1;
            break;
        default:
            break;
        }
        break;
    case MAL_OP_MATH_CALL:
        *sites = 2;
        break;
    case MAL_OP_OBJECT: {
        int32_t count = family->operations[index].literal->count;
        *keys = count + (int32_t) (sizeof(MalPocLiteralState) / sizeof(MalValue));
        break;
    }
    case MAL_OP_STRING:
        *keys = 1;
        break;
    default:
        break;
    }
}

static bool creates_key(int32_t function, int32_t position) {
    switch (function) {
    case MAL_POC_RUNTIME_MODULE_NAMESPACE:
    case MAL_POC_RUNTIME_DEFERRED_NAMESPACE:
        return position == 0;
    case MAL_POC_RUNTIME_DEFINE_METHOD:
    case MAL_POC_RUNTIME_DEFINE_GETTER:
    case MAL_POC_RUNTIME_DEFINE_SETTER:
    case MAL_POC_RUNTIME_DEFINE_FIELD:
    case MAL_POC_RUNTIME_SUPER_SET:
    case MAL_POC_RUNTIME_LITERAL_DEFINE:
    case MAL_POC_RUNTIME_WITH_SET_BINDING:
        return position == 1;
    case MAL_POC_RUNTIME_SCRIPT_DECLARATIONS:
    case MAL_POC_RUNTIME_EVAL_DECLARATIONS:
        // A kind, a name and a value per declaration follow the first operand.
        return position % 3 == 2;
    default:
        return false;
    }
}

/*
 * Only direct operands of property and binding writes can use an atom slot.
 * All other strings stay in the GC-traced registration, where they can reuse
 * existing atoms. A lookup queries again at execution so it can resolve a
 * property created after the string was first used.
 */
static const char *number_strings(Family *family, uint32_t *count) {
    bool *interned = calloc(family->length > 0 ? family->length : 1, sizeof *interned);
    if (interned == nullptr) return "out of memory";
    for (uint32_t index = 0; index < family->length; index++) {
        const Operation *operation = &family->operations[index];
        switch (operation->op) {
        case MAL_OP_RUNTIME:
            for (int32_t at = 0; at < operation->c; at++) {
                if (creates_key(operation->a, at)) interned[family->operands[operation->b + at]] = true;
            }
            break;
        case MAL_OP_SET_ELEMENT:
        case MAL_OP_SET_ELEMENT_SLOPPY:
            interned[operation->b] = true;
            break;
        default:
            break;
        }
    }
    const char *error = nullptr;
    for (uint32_t index = 0; index < family->length && error == nullptr; index++) {
        if (family->operations[index].op != MAL_OP_STRING) continue;
        if (interned[index]) family->operations[index].string = -1;
        else if (*count == INT32_MAX) error = "an image has too many strings";
        else family->operations[index].string = (int32_t) (*count)++;
    }
    free(interned);
    return error;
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
        Operation *operation = &family->operations[index];
        if (operation->op == MAL_OP_RUNTIME && operation->a == MAL_POC_RUNTIME_BUILTIN_RESULT_READ) {
            const Operation *key_op = &family->operations[family->operands[operation->b + 3]];
            if (key_op->op == MAL_OP_STRING) operation->name = key_op->name;
        }
        if (sites > 0) operation->state = site * (int32_t) sizeof(MalPocSite);
        if (keys > 0)
            family->operations[index].state =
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
static const char *read_definition(Family *family, const uint8_t *bytes, uint32_t row_bytes, uint32_t parameters) {
    if (row_bytes < sizeof(MalPocDefinition)) return "a definition row is truncated";
    Definition *definition = allocate(family->arena, 1, offsetof(Definition, row) + row_bytes);
    if (definition == nullptr) return "out of memory";
    memcpy(&definition->row, bytes, row_bytes);
    const MalPocDefinition *row = &definition->row;
    uint64_t name = row->flags & MAL_POC_DEFINITION_WIDE_NAME ? (uint64_t) row->name_length * 2
                                                              : (uint64_t) row->name_length;
    uint64_t attachment = sizeof(MalPocDefinition) + padded(name) + padded((uint64_t) (uint32_t) row->file);
    uint64_t copied = attachment + padded((uint64_t) (uint32_t) row->attachment_bytes);
    uint64_t row_size = copied + (uint64_t) (uint32_t) row->copied_count * sizeof(MalPocCopiedPosition);
    if (row->name_length < 0 || row->file < 0 || row->attachment_bytes < 0 || row->position_count < 0 ||
        row->copied_count < 0 || row->copied_count > row->position_count ||
        ((row->flags & MAL_POC_DEFINITION_POOL_ENTRY) &&
            !(row->flags & MAL_POC_DEFINITION_WORKER_ENTRY)) ||
        (uint64_t) row->positions != row_size ||
        row_size > row_bytes ||
        row->entry != nullptr || row->numbers != nullptr || row->iterator_next != nullptr ||
        row->function != 0 || row->site_count != 0 || row->key_count != 0 ||
        row->parameter_count != (int32_t) parameters || row->line < 1 || row->column < 0)
        return "a definition row is malformed";
    uint8_t *attached = (uint8_t *) &definition->row + attachment;
    bool has_graph;
    if (!mal_poc_definition_attachment_valid(row, attached, &has_graph))
        return row->flags & MAL_POC_DEFINITION_WORKER_ENTRY ? "a worker entry alias is unterminated" :
            "a prepared module graph is malformed";
    if (has_graph) family->module_image = (MalPocImageAttachment *) attached;
    const uint8_t *table = (const uint8_t *) row;
    MalPocPositionReader positions = {.at = table + row->positions, .end = table + row_bytes};
    for (const uint8_t *byte = positions.at; byte < positions.end; byte++)
        if (*byte > 0x7f) return "a position table word can look like code";
    // The executor keeps its frames' positions itself.
    if (mal_poc_read_number(&positions) != 0) return "a portable position table lists returns";
    for (int32_t i = 0; i < row->position_count; i++) {
        const MalPocPosition at = mal_poc_read_position(&positions);
        if (at.line < 0 || at.line > INT32_MAX - row->line || at.column < 1 ||
            (at.line == 0 && at.column > INT32_MAX - row->column))
            return "a position table row is malformed";
    }
    uint32_t names = row->position_count > 0 ? mal_poc_read_number(&positions) : 0;
    uint64_t named = 0;
    for (uint32_t i = 0; i < names && !positions.failed; i++) {
        uint32_t place = mal_poc_read_number(&positions);
        named += place >> 2;
        uint32_t continued = mal_poc_read_number(&positions);
        uint32_t length = mal_poc_read_number(&positions);
        if (named >= (uint64_t) row->position_count || (place & 3) > MAL_POC_NAME_PRIVATE || continued > i ||
            length > (size_t) (positions.end - positions.at))
            return "a position table name is malformed";
        positions.at += length;
    }
    if (positions.failed || positions.at == positions.end || *positions.at++ != MAL_POC_POSITIONS_END)
        return "a position table has no end";
    // Padding follows it.
    if (positions.end - positions.at >= 4) return "a position table has another length";
    if (memchr((const uint8_t *) (row + 1) + padded(name), '\0', (size_t) row->file) != nullptr)
        return "a file name holds a NUL";
    definition->family = family;
    family->definition = definition;
    family->definition_size = row_bytes;
    family->copied = (MalPocCopiedPosition *) ((uint8_t *) &definition->row + copied);
    return nullptr;
}

/* Reads one family record; its callees and closures stay symbols until every family is read. */
static const char *read_family(
    Reader *image, Family *family, Text *reported, Text **callees_out, Text **closures_out) {
    const uint8_t *start = image->at;
    uint32_t record_length = read_u32(image);
    if (image->error != nullptr || record_length < 4 ||
        record_length - 4 > (uint64_t) (image->end - image->at))
        return "a family record is truncated";
    Reader reader = {.at = image->at, .end = start + record_length, .arena = image->arena, .scratch = image->scratch};
    image->at = start + record_length;
    uint32_t kind = read_u32(&reader);
    // Param reads what the caller passed; the count is what the row declares.
    uint32_t parameters = read_u32(&reader);
    family->length = read_u32(&reader);
    family->blocks = read_u32(&reader);
    family->slots = read_u32(&reader);
    uint32_t operands = read_u32(&reader);
    uint32_t numbers = read_u32(&reader);
    uint32_t callee_count = read_u32(&reader);
    uint32_t closure_count = read_u32(&reader);
    uint32_t name_count = read_u32(&reader);
    uint32_t literal_count = read_u32(&reader);
    family->entry = read_u32(&reader);
    family->symbol = read_string(&reader, &family->symbol_length);
    reported->bytes = read_string(&reader, &reported->length);
    uint32_t definition_size;
    const uint8_t *definition = read_string(&reader, &definition_size);
    if (reader.error != nullptr) return reader.error;
    if (kind > FAMILY_CLOSURE) return "a family is neither a module body, a function nor a closure";
    family->kind = (FamilyKind) kind;
    const char *error = read_definition(family, definition, definition_size, parameters);
    if (error != nullptr) return error;
    if (family->module_image != nullptr)
        for (uint32_t ref = 0; ref < family->module_image->count; ref++) {
            int64_t source = family->module_image->refs[ref].source;
            if (source < 0 || source >= closure_count) return "a prepared module graph names no closure";
        }
    for (int32_t row = 0; row < family->definition->row.copied_count; row++) {
        const MalPocCopiedPosition *copied = &family->copied[row];
        int32_t positions = family->definition->row.position_count;
        int32_t own = positions - family->definition->row.copied_count + row + 1;
        if (copied->source < 0 || copied->source >= closure_count || (copied->constructs & ~1) != 0 ||
            copied->caller < 0 || copied->caller > positions || copied->caller == own)
            return "a copied position is malformed";
    }
    if (family->length == 0 || family->length > INT32_MAX || operands > INT32_MAX ||
        family->blocks == 0 || family->blocks > family->length || family->slots > family->length ||
        parameters > INT32_MAX)
        return "a family's counts are out of range";
    family->operand_count = operands;
    const uint8_t *ops = read_bytes(&reader, family->length);
    const uint8_t *fields[5];
    for (int field = 0; field < 5; field++) fields[field] = read_bytes(&reader, (uint64_t) family->length * 4);
    family->block_start = read_column(&reader, reader.scratch, family->blocks + 1, 4);
    family->operands = read_column(&reader, reader.scratch, operands, 4);
    const uint8_t *number_bytes = read_bytes(&reader, (uint64_t) numbers * sizeof(double));
    Text *callees = allocate(reader.scratch, callee_count > 0 ? callee_count : 1, sizeof(Text));
    Text *closures = allocate(reader.scratch, closure_count > 0 ? closure_count : 1, sizeof(Text));
    Text *names = allocate(reader.scratch, name_count > 0 ? name_count : 1, sizeof(Text));
    MalPocLiteral **literals = allocate(reader.scratch, literal_count > 0 ? literal_count : 1, sizeof *literals);
    family->operations = calloc(family->length, sizeof(Operation));
    if (reader.error != nullptr) return reader.error;
    if (callees == nullptr || closures == nullptr || names == nullptr || literals == nullptr ||
        family->operations == nullptr)
        return "out of memory";
    for (uint32_t index = 0; index < family->length; index++) {
        Operation *operation = &family->operations[index];
        operation->op = ops[index];
        memcpy(&operation->a, fields[0] + (size_t) index * 4, 4);
        memcpy(&operation->b, fields[1] + (size_t) index * 4, 4);
        memcpy(&operation->c, fields[2] + (size_t) index * 4, 4);
        memcpy(&operation->position, fields[3] + (size_t) index * 4, 4);
        memcpy(&operation->slot, fields[4] + (size_t) index * 4, 4);
        // A frame keeps what an operation without a value leaves in a word nothing reads.
        if (operation->slot == -1) operation->slot = (int32_t) family->slots + MAL_ROOT_ARGUMENTS;
        else if (!in_range(operation->slot, family->slots)) return "a slot is out of range";
    }
    for (uint32_t index = 0; index < callee_count; index++)
        callees[index].bytes = read_string(&reader, &callees[index].length);
    for (uint32_t index = 0; index < closure_count; index++)
        closures[index].bytes = read_string(&reader, &closures[index].length);
    for (uint32_t index = 0; index < name_count; index++) {
        names[index].length = read_u32(&reader);
        names[index].bytes = read_bytes(&reader, names[index].length & ~MAL_POC_PRIVATE_NAME_FLAG);
    }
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
        MalPocLiteral *literal = allocate(family->arena, 1, sizeof(MalPocLiteral) + count * sizeof(MalPocLiteralEntry) + bytes);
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
        if (first < 0 || end <= first || (uint32_t) end > family->length) return "a block is out of range";
        for (int32_t index = first; index < end; index++) {
            bool last = index == end - 1;
            if (is_terminator(family->operations[index].op) != last) return "a block does not end in its one terminator";
            if (family->operations[index].op == MAL_OP_PHI && index > first && family->operations[index - 1].op != MAL_OP_PHI)
                return "a block parameter follows an operation";
        }
    }
    if (phi_count(family, 0) != 0) return "the entry block has parameters";
    family->resume = -1;
    if (family->operations[0].op == MAL_OP_RESUMING) {
        if (family->length < 2 || family->operations[1].op != MAL_OP_BRANCH || family->operations[1].a != 0 ||
            !in_range(family->operations[1].b, family->blocks) ||
            family->operations[family->block_start[family->operations[1].b]].op != MAL_OP_RESUME)
            return "a resumable family does not dispatch on entry";
        family->resume = family->block_start[family->operations[1].b];
    }
    if (family->entry > (uint32_t) family->definition->row.position_count)
        return "the entry check reports a position its table lacks";
    static const uint8_t math_name[] = "Math";
    Text math = {.bytes = math_name, .length = sizeof math_name - 1};
    for (uint32_t index = 0; index < family->length; index++) {
        const char *operation_error = prepare_operation(
            family, (int32_t) index, operands, number_bytes, numbers, names, name_count, literals, literal_count,
            callee_count, closure_count, &math);
        if (operation_error != nullptr) return operation_error;
        if (family->operations[index].position < 0 || family->operations[index].position > family->definition->row.position_count)
            return "an operation reports a position its table lacks";
    }
    if (family->definition->row.flags & MAL_POC_DEFINITION_PRECISE_ROOTS) {
        const uint64_t limit = (uint64_t) family->slots + MAL_ROOT_ELEMENTS + (uint32_t) family->elements;
        for (uint32_t index = 0; index < family->length; index++) {
            uint32_t count = read_u32(&reader);
            const uint8_t *slots = read_bytes(&reader, (uint64_t) count * sizeof(uint32_t));
            if (reader.error != nullptr || count > limit) return "a root map row is truncated";
            uint32_t found = family->operations[index].op == MAL_OP_MATH_CALL ? FOUND_VALUES : 0;
            MalFrameDescriptor *roots = allocate(family->arena, 1, sizeof *roots + (count + found) * sizeof(uint32_t));
            if (roots == nullptr) return "out of memory";
            roots->function_index = MAL_FRAME_LISTED_SLOTS;
            roots->slot_count = (int32_t) (count + found);
            memcpy(roots->listed, slots, count * sizeof(uint32_t));
            for (uint32_t root = 0; root < count; root++) {
                if (roots->listed[root] >= limit) return "a root map slot is out of range";
                if (roots->listed[root] == family->slots + MAL_ROOT_ARGUMENTS) roots->listed[root] = MAL_FRAME_LISTED_ARGUMENTS;
            }
            while (found-- > 0) roots->listed[count + found] = (uint32_t) limit + found;
            family->operations[index].roots = roots;
        }
    }
    if (reader.at != reader.end) return "a family record has trailing bytes";
    const char *state_error = lay_out_state(family);
    if (state_error != nullptr) return state_error;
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

static const Family *find_family(Family *const *by_symbol, uint32_t count, const uint8_t *symbol, uint32_t length) {
    uint32_t low = 0;
    uint32_t high = count;
    while (low < high) {
        uint32_t middle = low + (high - low) / 2;
        const Family *family = by_symbol[middle];
        int order = compare_symbols(family->symbol, family->symbol_length, symbol, length);
        if (order == 0) return family;
        if (order < 0) low = middle + 1;
        else high = middle;
    }
    return nullptr;
}

static const char *read_installers(Reader *reader, MalPortablePlan *image) {
    uint32_t count = read_u32(reader);
    if (reader->error != nullptr) return reader->error;
    if (count > MAL_RUNNER_INSTALLER_COUNT) return "too many installers for this runtime";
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
        image->installers[candidate] = true;
        if (strcmp(installer_names[candidate], "assets") == 0) image->process_state = true;
        candidate++;
    }
    return nullptr;
}

/* What an operation gives, when it is the same whenever it runs and so stays in its slot. */
static bool constant_value(const Operation *operation, MalValue *value) {
    switch (operation->op) {
    case MAL_OP_NUMBER: *value = operation->number; return true;
    case MAL_OP_BOOLEAN: *value = operation->a != 0 ? MAL_POC_TRUE : MAL_POC_FALSE; return true;
    case MAL_OP_NULL: *value = MAL_POC_NULL; return true;
    case MAL_OP_UNDEFINED: *value = MAL_POC_UNDEFINED; return true;
    default: return false;
    }
}

static bool is_comparison(uint8_t op) {
    return op == MAL_OP_LT || op == MAL_OP_LE || op == MAL_OP_GT || op == MAL_OP_GE || op == MAL_OP_EQ ||
           op == MAL_OP_NE || op == MAL_OP_STRICT_EQ || op == MAL_OP_STRICT_NE;
}

/* The slot a context operation names with a constant, as compiled code reads it inline, or -1. */
static int32_t constant_context_slot(const Family *family, const Operation *operation) {
    if (operation->a != MAL_POC_RUNTIME_RAW_CONTEXT && operation->a != MAL_POC_RUNTIME_READ_CONTEXT &&
        operation->a != MAL_POC_RUNTIME_INITIALIZE_CONTEXT && operation->a != MAL_POC_RUNTIME_ASSIGN_CONTEXT)
        return -1;
    const Operation *slot = &family->operations[family->operands[operation->b + 1]];
    return slot->op == MAL_OP_NUMBER && slot->number >> 32 == MAL_POC_INT32_TAG >> 32
        ? (int32_t) (uint32_t) slot->number : -1;
}

/* The operand a step reads from its frame, as the slot of the value the image names. */
static int32_t slot_of(const Family *family, int32_t value) {
    return family->operations[value].slot;
}

/*
 * Turns the linked operations, which an image lists by the value each gives, into the
 * code `execute` steps through. A frame starts with the constants in place, and a jump
 * or check that goes on to the next block falls through, so neither takes a step.
 */
static const char *lay_out_code(Family *family, Allocation **scratch) {
    uint32_t length = 0;
    uint32_t parameters = 0;
    for (uint32_t index = 0; index < family->length; index++) parameters += family->operations[index].op == MAL_OP_PHI;
    if ((uint64_t) family->operand_count + parameters > INT32_MAX) return "a family has too many operands";
    int32_t *operands = allocate(family->arena, family->operand_count + parameters, sizeof *operands);
    family->initial = allocate(family->arena, family->slots, sizeof *family->initial);
    family->block_code = allocate(family->arena, family->blocks, sizeof *family->block_code);
    family->handlers = allocate(family->arena, family->blocks, sizeof *family->handlers);
    // By slot, the last jump that sets it. An operation without a value has the slot past the others.
    int32_t *set_by = allocate(scratch, (size_t) family->slots + 1, sizeof *set_by);
    if (operands == nullptr || family->initial == nullptr || family->block_code == nullptr ||
        family->handlers == nullptr || set_by == nullptr)
        return "out of memory";
    for (uint32_t slot = 0; slot < family->slots; slot++) family->initial[slot] = MAL_POC_UNDEFINED;
    int32_t parameter = (int32_t) family->operand_count;
    for (uint32_t block = 0; block < family->blocks; block++) {
        family->block_code[block] = (int32_t) length;
        for (int32_t index = family->block_start[block]; index < family->block_start[block + 1]; index++) {
            Operation *operation = &family->operations[index];
            if (operation->op == MAL_OP_PHI) {
                operands[parameter] = operation->slot;
                operation->parameters = parameter++;
                continue;
            }
            MalValue constant;
            if (constant_value(operation, &constant)) {
                if (!in_range(operation->slot, family->slots)) return "a constant has no slot";
                family->initial[operation->slot] = constant;
                continue;
            }
            operation->steps = !(operation->op == MAL_OP_JUMP && operation->c == 0 && operation->a == (int32_t) block + 1) &&
                !(operation->op == MAL_OP_CHECK && operation->b == (int32_t) block + 1);
            length += operation->steps;
        }
    }
    Operation *code = allocate(family->arena, length, sizeof *code);
    if (code == nullptr) return "out of memory";
    family->code = code;
    for (uint32_t block = 0; block < family->blocks; block++) {
        const Operation *terminator = &family->operations[family->block_start[block + 1] - 1];
        family->handlers[block] = terminator->op == MAL_OP_CHECK ? family->block_code[terminator->c] : -1;
        for (int32_t index = family->block_start[block]; index < family->block_start[block + 1]; index++) {
            const Operation *operation = &family->operations[index];
            if (!operation->steps) continue;
            Operation *step = code++;
            *step = *operation;
            const uint8_t shape = operand_shapes[operation->op];
            if (shape & MAL_OPERAND_A) step->a = slot_of(family, operation->a);
            if (shape & MAL_OPERAND_B) step->b = slot_of(family, operation->b);
            if (shape & MAL_OPERAND_C) step->c = slot_of(family, operation->c);
            if (shape & MAL_OPERAND_LIST) {
                for (int32_t entry = operation->b; entry < operation->b + operation->c; entry++)
                    operands[entry] = slot_of(family, family->operands[entry]);
            }
            switch (operation->op) {
            case MAL_OP_JUMP:
                step->a = family->block_code[operation->a];
                step->sequential = true;
                if (operation->c == 0) break;
                step->parameters = family->operations[family->block_start[operation->a]].parameters;
                for (int32_t entry = 0; entry < operation->c; entry++) {
                    if (set_by[operands[operation->b + entry]] == index) step->sequential = false;
                    set_by[operands[step->parameters + entry]] = index;
                }
                break;
            case MAL_OP_BRANCH:
                step->b = family->block_code[operation->b];
                step->c = family->block_code[operation->c];
                break;
            case MAL_OP_CHECK:
                step->b = family->block_code[operation->b];
                break;
            case MAL_OP_RESTORE:
                step->element = family->operations[operation->a].element + operation->b;
                break;
            case MAL_OP_RUNTIME:
                step->context_slot = constant_context_slot(family, operation);
                break;
            case MAL_OP_GET_ELEMENT:
                step->registered_key = family->operations[operation->b].op == MAL_OP_STRING &&
                    family->operations[operation->b].string >= 0;
                break;
            default:
                step->branches = is_comparison(operation->op) && operation[1].op == MAL_OP_BRANCH &&
                    operation[1].a == index;
                break;
            }
        }
    }
    family->operands = operands;
    free(family->operations);
    family->operations = nullptr;
    return nullptr;
}

/* Validates a complete image and resolves its calls; returns an error or nullptr. */
static const char *load_image(
    const uint8_t *bytes, size_t image_bytes, MalPortablePlan *image, Allocation **scratch) {
    static const char magic[] = "MALIMAGE";
    Reader reader = {.at = bytes, .end = bytes + image_bytes, .arena = &image->arena, .scratch = scratch};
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
    if (reader.error != nullptr || image->count == 0 || image->count > (image_bytes - 16) / 4)
        return "the image holds no families";
    if (memchr(root, '\0', root_length) != nullptr) return "the source root holds a NUL";
    const char *installer_error = read_installers(&reader, image);
    if (installer_error != nullptr) return installer_error;
    if (image->process_state != ((engine & MAL_IMAGE_ASSETS) != 0))
        return "asset data and installer selection disagree";
    if (image->process_state) {
        const uint8_t *start = reader.at;
        uint32_t length;
        read_string(&reader, &length);
        if (reader.error != nullptr) return "truncated asset table";
        uint8_t *copy = allocate(&image->arena, (size_t) length + 4, 1);
        if (copy == nullptr) return "out of memory";
        memcpy(copy, start, (size_t) length + 4);
        image->assets = copy;
    }
    image->source_root = allocate(&image->arena, (size_t) root_length + 1, 1);
    image->families = allocate(&image->arena, image->count, sizeof(Family));
    Family **by_symbol = allocate(scratch, image->count, sizeof(Family *));
    Text *reported = allocate(scratch, image->count, sizeof(Text));
    Text **callees = allocate(scratch, image->count, sizeof(Text *));
    Text **closures = allocate(scratch, image->count, sizeof(Text *));
    if (image->source_root == nullptr || image->families == nullptr || by_symbol == nullptr ||
        reported == nullptr || callees == nullptr || closures == nullptr)
        return "out of memory";
    memcpy(image->source_root, root, root_length);
    image->precise = true;
    int64_t positions = 0;
    for (uint32_t index = 0; index < image->count; index++) {
        Family *family = &image->families[index];
        family->index = index;
        family->arena = &image->arena;
        const char *error = read_family(&reader, family, &reported[index], &callees[index], &closures[index]);
        if (error == nullptr) error = number_strings(family, &image->strings);
        if (error != nullptr) return error;
        by_symbol[index] = family;
        const MalPocDefinition *row = &family->definition->row;
        positions += row->position_count;
        image->precise &= (row->flags & MAL_POC_DEFINITION_PRECISE_ROOTS) != 0;
        image->process_state |= (row->flags &
            (MAL_POC_DEFINITION_MODULE_GRAPH | MAL_POC_DEFINITION_WORKER_ENTRY)) != 0;
    }
    if (positions > INT32_MAX) return "too many source positions";
    if (reader.at != reader.end) return "the image has trailing bytes";
    qsort(by_symbol, image->count, sizeof(Family *), compare_families);
    for (uint32_t index = 1; index < image->count; index++) {
        if (compare_families(&by_symbol[index - 1], &by_symbol[index]) == 0)
            return "two families define one symbol";
    }
    for (uint32_t index = 0; index < image->count; index++) {
        Family *family = &image->families[index];
        family->reported = reported[index].length == 0 ? family :
            find_family(by_symbol, image->count, reported[index].bytes, reported[index].length);
        if (family->reported == nullptr) return "a private entry stands for no function of the image";
        for (int32_t row = 0; row < family->definition->row.copied_count; row++) {
            MalPocCopiedPosition *copied = &family->copied[row];
            const Text *symbol = &closures[index][copied->source];
            const Family *source = find_family(by_symbol, image->count, symbol->bytes, symbol->length);
            if (source == nullptr) return "a copied position comes from no function of the image";
            copied->source = source->index;
        }
        if (family->module_image != nullptr)
            for (uint32_t ref = 0; ref < family->module_image->count; ref++) {
                MalPocImageReference *reference = &family->module_image->refs[ref];
                const Text *symbol = &closures[index][reference->source];
                const Family *definition = find_family(by_symbol, image->count, symbol->bytes, symbol->length);
                if (definition == nullptr || definition->kind != FAMILY_CLOSURE)
                    return "a prepared module graph does not name a closure family";
                reference->source = definition->index;
            }
        for (uint32_t op = 0; op < family->length; op++) {
            Operation *operation = &family->operations[op];
            if (operation->op == MAL_OP_CALL) {
                const Text *symbol = &callees[index][operation->a];
                const Family *callee = find_family(by_symbol, image->count, symbol->bytes, symbol->length);
                // A direct call passes no capture vector, which a closure would read.
                if (callee == nullptr || callee->kind == FAMILY_CLOSURE)
                    return "a call reaches no function of the image";
                operation->callee = callee;
                if (callee->further_fields > family->widest) family->widest = callee->further_fields;
            } else if (operation->op == MAL_OP_ELEMENT && family->operations[operation->a].op == MAL_OP_CALL) {
                if (operation->b > family->operations[operation->a].callee->further_fields)
                    return "a call returns no such field";
            } else if (operation->op >= MAL_OP_MODULE_READ && operation->op <= MAL_OP_MODULE_ASSIGN) {
                const Text *symbol = &callees[index][operation->a];
                const Family *module = find_family(by_symbol, image->count, symbol->bytes, symbol->length);
                if (module == nullptr || module->kind != FAMILY_MODULE ||
                    (module->definition->row.flags & MAL_POC_DEFINITION_MODULE_GRAPH) ||
                    (module->definition->row.flags >> MAL_POC_DEFINITION_COUNT_SHIFT) == 0)
                    return "a module binding names no state in the image";
                operation->definition = module->index;
            } else if (operation->op == MAL_OP_RUNTIME && operation->a == MAL_POC_RUNTIME_ASSET_HANDLE) {
                if (image->assets == nullptr) return "an asset handle has no asset table";
            } else if (operation->op == MAL_OP_RUNTIME &&
                (operation->a == MAL_POC_RUNTIME_POPULATE_NAMESPACE ||
                 operation->a == MAL_POC_RUNTIME_MODULE_NAMESPACE)) {
                image->namespaces = true;
            } else if (operation->op == MAL_OP_RUNTIME &&
                (operation->a == MAL_POC_RUNTIME_EVALUATE_MODULE_GRAPH ||
                 operation->a == MAL_POC_RUNTIME_DEFERRED_NAMESPACE)) {
                image->process_state = true;
            } else if (operation->op == MAL_OP_FUNCTION_VALUE) {
                const Text *symbol = &callees[index][operation->a];
                const Family *function = find_family(by_symbol, image->count, symbol->bytes, symbol->length);
                if (function == nullptr || function->kind == FAMILY_CLOSURE)
                    return "a function value names no standalone function of the image";
                operation->definition = function->index;
            } else if (operation->op == MAL_OP_CLOSURE) {
                const Text *symbol = &closures[index][operation->a];
                const Family *created = find_family(by_symbol, image->count, symbol->bytes, symbol->length);
                if (created == nullptr || created->kind != FAMILY_CLOSURE)
                    return "a closure reaches no closure family of the image";
                if (created->capture_reads > (uint32_t) family->operations[operation->b].a)
                    return "a closure reads capture slots its vector lacks";
                operation->definition = created->index;
            } else if (operation->op == MAL_OP_CAPTURE_STORE) {
                if (operation->a >= family->operations[operation->c].a)
                    return "a capture store is past the end of its vector";
            }
        }
        const char *error = lay_out_code(family, scratch);
        if (error != nullptr) return error;
    }
    static const uint8_t entry_symbol[] = MAL_RUNNER_ENTRY_SYMBOL;
    image->entry = find_family(by_symbol, image->count, entry_symbol, sizeof entry_symbol - 1);
    return image->entry != nullptr && image->entry->kind == FAMILY_MODULE ? nullptr : "the image has no entry";
}

static bool exception_pending(MalVm *vm) {
    return ((const uint8_t *) vm)[MAL_POC_VM_COMPLETION_KIND_OFFSET] != 0;
}

static uintptr_t vm_word(MalVm *vm, size_t offset) {
    uintptr_t word;
    memcpy(&word, (const uint8_t *) vm + offset, sizeof word);
    return word;
}

/* A collector helper raises this limit from its own thread to make the program stop. */
static uintptr_t entry_stack_limit(MalVm *vm) {
    const uint8_t *limit = (const uint8_t *) vm + MAL_POC_VM_ENTRY_STACK_LIMIT_OFFSET;
    return atomic_load_explicit((const _Atomic(uintptr_t) *) limit, memory_order_relaxed);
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

static MalValue boolean(bool value) {
    return value ? MAL_POC_TRUE : MAL_POC_FALSE;
}

static bool truthy(MalVm *vm, MalValue value) {
    if (value == MAL_POC_TRUE) return true;
    if (value == MAL_POC_FALSE) return false;
    return mal_poc_to_boolean(vm, value);
}

static bool both_int32(MalValue left, MalValue right) {
    return ((left ^ MAL_POC_INT32_TAG) | (right ^ MAL_POC_INT32_TAG)) >> 32 == 0;
}

static bool is_number(MalValue value) {
    return value <= (MAL_POC_INT32_TAG | UINT32_MAX);
}

static double number_of(MalValue value) {
    if (value >= MAL_POC_INT32_TAG) return (int32_t) (uint32_t) value;
    double number;
    memcpy(&number, &value, sizeof number);
    return number;
}

/* The int32 that a value is strictly equal to, or the one that `NO_INT32` in the compiler names. */
static MalValue same_int32(MalValue value) {
    if (is_number(value)) {
        double number = number_of(value);
        if (number >= INT32_MIN && number <= INT32_MAX && (double) (int32_t) number == number)
            return mal_poc_int32((int32_t) number);
    }
    return mal_poc_int32(INT32_MIN);
}

/* ToInt32 of a Number whose integer part an int64 holds; false for any other value. */
static bool int32_of(MalValue value, int32_t *out) {
    if (value >> 32 == MAL_POC_INT32_TAG >> 32) {
        *out = (int32_t) (uint32_t) value;
        return true;
    }
    if (!is_number(value)) return false;
    double number = number_of(value);
    if (!(fabs(number) < 0x1p63)) return false;
    *out = (int32_t) (uint32_t) (uint64_t) (int64_t) number;
    return true;
}

/*
 * What a binary operator gives two Numbers, or an equality two identical values. It
 * declines anything else, since only converting an operand can throw or collect, and
 * leaves the rarer numeric cases to the runtime too.
 */
static inline __attribute__((always_inline)) bool number_operation(
    uint8_t op, MalValue left, MalValue right, MalValue *out) {
    switch (op) {
    case MAL_OP_ADD:
    case MAL_OP_SUB:
    case MAL_OP_MUL:
        if (both_int32(left, right)) {
            int64_t x = (int32_t) (uint32_t) left;
            int64_t y = (int32_t) (uint32_t) right;
            int64_t result = op == MAL_OP_ADD ? x + y : op == MAL_OP_SUB ? x - y : x * y;
            // A zero product may be negative zero.
            if (result == (int32_t) result && (op != MAL_OP_MUL || result != 0)) {
                *out = mal_poc_int32((int32_t) result);
                return true;
            }
        }
        [[fallthrough]];
    case MAL_OP_DIV: {
        if (!is_number(left) || !is_number(right)) return false;
        double x = number_of(left);
        double y = number_of(right);
        *out = box_number(op == MAL_OP_ADD ? x + y : op == MAL_OP_SUB ? x - y : op == MAL_OP_MUL ? x * y : x / y);
        return true;
    }
    case MAL_OP_MOD: {
        if (!both_int32(left, right)) return false;
        int32_t x = (int32_t) (uint32_t) left;
        int32_t y = (int32_t) (uint32_t) right;
        // A negative dividend can leave negative zero.
        if (x < 0 || y <= 0) return false;
        *out = mal_poc_int32(x % y);
        return true;
    }
    case MAL_OP_BIT_AND:
    case MAL_OP_BIT_OR:
    case MAL_OP_BIT_XOR:
    case MAL_OP_SHIFT_LEFT:
    case MAL_OP_SHIFT_RIGHT:
    case MAL_OP_SHIFT_RIGHT_UNSIGNED: {
        int32_t x;
        int32_t y;
        if (!int32_of(left, &x) || !int32_of(right, &y)) return false;
        if (op == MAL_OP_SHIFT_RIGHT_UNSIGNED) {
            *out = box_number((uint32_t) x >> (y & 31));
            return true;
        }
        *out = mal_poc_int32(op == MAL_OP_BIT_AND ? x & y
            : op == MAL_OP_BIT_OR ? x | y
            : op == MAL_OP_BIT_XOR ? x ^ y
            : op == MAL_OP_SHIFT_LEFT ? (int32_t) ((uint32_t) x << (y & 31))
                                      : x >> (y & 31));
        return true;
    }
    case MAL_OP_EQ:
    case MAL_OP_NE:
    case MAL_OP_STRICT_EQ:
    case MAL_OP_STRICT_NE: {
        bool equal;
        if (is_number(left) && is_number(right)) equal = number_of(left) == number_of(right);
        else if (left == right) equal = true;
        else return false;
        *out = boolean(equal == (op == MAL_OP_EQ || op == MAL_OP_STRICT_EQ));
        return true;
    }
    default: {
        if (!is_number(left) || !is_number(right)) return false;
        double x = number_of(left);
        double y = number_of(right);
        *out = boolean(op == MAL_OP_LT ? x < y : op == MAL_OP_LE ? x <= y : op == MAL_OP_GT ? x > y : x >= y);
        return true;
    }
    }
}

/* The code an exception goes to when the operation at `position` throws, or -1 to leave the function. */
static int32_t handler_of(const Family *family, int32_t position) {
    uint32_t low = 0;
    uint32_t high = family->blocks;
    // A block without steps starts where the next one does, so the last of them holds the position.
    while (high - low > 1) {
        uint32_t middle = low + (high - low) / 2;
        if (family->block_code[middle] <= position) low = middle;
        else high = middle;
    }
    return family->handlers[low];
}

static MalValue *capture_slot(MalEnv *captures, int32_t slot) {
    return (MalValue *) ((uint8_t *) captures + MAL_POC_CAPTURE_SLOTS_OFFSET) + slot;
}

#define CELL_FIELD(type, cell, offset) (*(type const *) ((cell) + (offset)))

/*
 * The element at an int32 key when the receiver holds it in an Array's dense elements or
 * in a view of fixed extent on unshared memory, as compiled code reads one inline.
 */
static bool read_element(MalValue object, MalValue key, MalValue *out) {
    if (object < MAL_POC_HEAP_LOW || key >> 32 != MAL_POC_INT32_TAG >> 32) return false;
    const uint8_t *cell = (const uint8_t *) (uintptr_t) (object & MAL_POC_PAYLOAD_MASK);
    const uint32_t index = (uint32_t) key;
    const uint8_t type = cell[MAL_POC_HEAP_TYPE_OFFSET];
    if (type == MAL_POC_HEAP_TYPE_ARRAY) {
        if (index >= CELL_FIELD(uint32_t, cell, MAL_POC_ARRAY_DENSE_COUNT_OFFSET)) return false;
        const MalValue *elements = CELL_FIELD(const MalValue *, cell, MAL_POC_ARRAY_ELEMENTS_OFFSET);
        if (elements == nullptr || elements[index] == MAL_POC_ARRAY_HOLE) return false;
        *out = elements[index];
        return true;
    }
    if (type != MAL_POC_HEAP_TYPE_TYPED_ARRAY ||
        index >= CELL_FIELD(uint32_t, cell, MAL_POC_TYPED_ARRAY_LENGTH_OFFSET))
        return false;
    const uint8_t *buffer = CELL_FIELD(const uint8_t *, cell, MAL_POC_TYPED_ARRAY_BUFFER_OFFSET);
    // Detaching clears the data, also of a buffer that keeps its bytes inline.
    const uint8_t *data = CELL_FIELD(const uint8_t *, buffer, MAL_POC_ARRAY_BUFFER_DATA_OFFSET);
    if (data == nullptr) return false;
    data += CELL_FIELD(uint32_t, cell, MAL_POC_TYPED_ARRAY_BYTE_OFFSET);
    switch (cell[MAL_POC_TYPED_ARRAY_INLINE_KIND_OFFSET]) {
    case MAL_POC_TA_INT8: *out = mal_poc_int32(((const int8_t *) data)[index]); return true;
    case MAL_POC_TA_UINT8:
    case MAL_POC_TA_UINT8_CLAMPED: *out = mal_poc_int32(data[index]); return true;
    case MAL_POC_TA_INT16: *out = mal_poc_int32(((const int16_t *) data)[index]); return true;
    case MAL_POC_TA_UINT16: *out = mal_poc_int32(((const uint16_t *) data)[index]); return true;
    case MAL_POC_TA_INT32: *out = mal_poc_int32(((const int32_t *) data)[index]); return true;
    case MAL_POC_TA_UINT32: *out = box_number(((const uint32_t *) data)[index]); return true;
    case MAL_POC_TA_FLOAT32: *out = box_number(((const float *) data)[index]); return true;
    case MAL_POC_TA_FLOAT64: *out = box_number(((const double *) data)[index]); return true;
    default: return false;
    }
}

/* What a frame needs beyond its arrays: the runner's own locals and a helper's entry. */
#define FRAME_MARGIN 1024

/* The words of a frame: its slots, the inputs a root row can name, its elements, what it found and an operand list. */
static size_t frame_values(const Family *family) {
    return (size_t) family->slots + MAL_ROOT_ELEMENTS + (size_t) family->elements + FOUND_VALUES + (size_t) family->widest;
}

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

/* Where a stack walk finds the records of `run`, which `run` itself measures. */
static __attribute__((used, section(MAL_POC_FRAMES_SECTION))) MalPocFrameDescriptor run_frames;

static MalValue execute(
    MalVm *vm, const MalPortableBinding *binding, const Family *family, MalValue this_value, MalEnv *captures, const MalValue *args, int32_t argc,
    MalValue new_target, MalValue callee, void *entry_state, volatile MalPocFrame *record, MalRootFrame *roots, bool poll_entry);

/*
 * Runs one family with the receiver, capture vector and arguments a caller passed.
 * Like native code, a pending exception leaves through the block's `Check` edge into
 * its handler, or returns undefined to the caller, which tests for it.
 *
 * While it runs, its frame holds the record the runtime's stack walk reads, as a
 * compiled function's does. The walk finds the record in the frame of the caller of
 * whichever call it passes, so it may sit in this frame while `execute` makes the
 * calls; it is cleared before this returns, so no record outlives its activation.
 * Every activation has to keep it at the same distance from the frame pointer, so `run`
 * is never inlined, and AddressSanitizer, which moves locals, leaves it alone.
 */
static __attribute__((noinline, no_sanitize("address"))) MalValue run(
    MalVm *vm, const MalPortableBinding *binding, const Family *family, MalValue this_value, MalEnv *captures, const MalValue *args, int32_t argc,
    MalValue new_target, MalValue callee, void *entry_state) {
    const MalPocDefinition *row = binding->rows[family->index];
    bool precise = (row->flags & MAL_POC_DEFINITION_PRECISE_ROOTS) != 0;
    size_t frame = frame_values(family) * sizeof(MalValue) + FRAME_MARGIN;
    uintptr_t sp = (uintptr_t) __builtin_frame_address(0);
    uintptr_t limit = vm_word(vm, MAL_POC_VM_STACK_LIMIT_OFFSET);
    bool constructor = (row->flags & MAL_POC_DEFINITION_CONSTRUCTOR) != 0
        && new_target != MAL_POC_UNDEFINED;
    /* Published before the stack check, so an overflow names this function's entry as a compiled one's does. */
    volatile MalPocFrame record = {
        .descriptor = (const MalPocFrameDescriptor *) ((uintptr_t) &run_frames |
            (constructor ? MAL_POC_CONSTRUCTOR_FRAME : 0)),
        .frame = (uintptr_t) __builtin_frame_address(0),
        // The entry launcher's record is hidden, as compiled code hides it.
        .function = family == binding->plan->entry ? -1 :
            binding->rows[family->reported->index]->function,
        .position = (int32_t) family->entry,
        .code = row->function,
    };
    // Isolates on other threads measure the same.
    __atomic_store_n(&run_frames.record_offset, (int32_t) ((uintptr_t) &record - record.frame), __ATOMIC_RELAXED);
    MalValue result = MAL_POC_UNDEFINED;
    if (limit != 0 && (sp < frame || sp - frame < limit))
        mal_poc_stack_overflow(vm);
    else {
        const bool poll_entry = sp - frame < entry_stack_limit(vm);
        // `execute` names the live values of each operation that can collect before it runs.
        static const MalFrameDescriptor none = {.function_index = MAL_FRAME_LISTED_SLOTS};
        MalRootFrame roots = {.desc = &none, .arguments = args, .argument_count = args == nullptr ? 0 : argc};
        if (precise) mal_poc_push_root_frame(vm, &roots);
        result = execute(vm, binding, family, this_value, captures, args, argc, new_target, callee,
            entry_state, &record, &roots, poll_entry);
        if (precise) mal_poc_pop_root_frame(vm, &roots);
    }
    record.descriptor = nullptr;
    return result;
}

static __attribute__((noinline)) MalValue execute(
    MalVm *vm, const MalPortableBinding *binding, const Family *family, MalValue this_value, MalEnv *captures, const MalValue *args, int32_t argc,
    MalValue new_target, MalValue callee, void *entry_state, volatile MalPocFrame *record,
    MalRootFrame *roots, bool poll_entry) {
    MAL_OPERATION_PROGRAM_ENTRY(vm, callee);
    // One array, which the family's root rows index and the compiler probes the stack for once.
    MalValue values[frame_values(family)];
    MalValue *const inputs = values + family->slots;
    MalValue *const elements = inputs + MAL_ROOT_ELEMENTS;
    MalValue *const found = elements + family->elements;
    MalValue *const list = found + FOUND_VALUES;
    memcpy(values, family->initial, family->slots * sizeof(MalValue));
    inputs[MAL_ROOT_CAPTURES] = root_pointer(captures);
    inputs[MAL_ROOT_THIS_VALUE] = this_value;
    inputs[MAL_ROOT_NEW_TARGET] = new_target;
    inputs[MAL_ROOT_CALLEE] = callee;
    inputs[MAL_ROOT_ENTRY_STATE] = root_pointer(entry_state);
    found[0] = found[1] = MAL_POC_UNDEFINED;
    roots->slots = values;
    if (poll_entry) {
        roots->desc = family->code->roots;
        if (!mal_poc_enter(vm)) return MAL_POC_UNDEFINED;
    }
    const MalPocDefinition *row = binding->rows[family->index];
    void *const *blocks = binding->blocks;
    uint8_t *state = blocks != nullptr ? blocks[family->index] :
        ((void *const *) vm_word(vm, MAL_POC_VM_COMPILED_STATE_OFFSET))[row->function];

    const Operation *const code = family->code;
    const Operation *next = code;
    for (;;) {
        const Operation *operation = next++;
        const int32_t slot = operation->slot;
        int32_t a = operation->a;
        int32_t b = operation->b;
        int32_t c = operation->c;
        /*
         * These steps neither throw nor collect, so nothing needs to find this frame's
         * position or roots, and an operand they decline goes on to the complete operation.
         */
        switch (operation->op) {
        case MAL_OP_PARAM:
            values[slot] = a < argc ? args[a] : MAL_POC_UNDEFINED;
            continue;
        case MAL_OP_THIS:
            values[slot] = this_value;
            continue;
        case MAL_OP_INVOCATION:
            values[slot] = a == 0 ? new_target : callee;
            continue;
        case MAL_OP_ELEMENT:
            values[slot] = operation->element < 0 ? list[b - 1] : elements[operation->element];
            continue;
        case MAL_OP_RESTORE:
            values[slot] = elements[operation->element];
            continue;
        case MAL_OP_CAPTURE_READ:
            values[slot] = *capture_slot(captures, a);
            continue;
        case MAL_OP_IS_EMPTY:
            values[slot] = boolean(values[a] == MAL_POC_EMPTY);
            continue;
        case MAL_OP_IS_NULLISH:
            values[slot] = boolean((values[a] == MAL_POC_NULL || values[a] == MAL_POC_UNDEFINED) == (c == 0));
            continue;
        case MAL_OP_IS_BUILTIN:
            values[slot] = boolean(mal_poc_builtin_identity(vm, a, values[b], values[c]));
            continue;
        case MAL_OP_TYPEOF_IS:
            values[slot] = boolean(mal_poc_typeof_is(values[a], b) == (c == 0));
            continue;
        case MAL_OP_INT32OF:
            values[slot] = same_int32(values[a]);
            continue;
        case MAL_OP_NOT:
            values[slot] = boolean(!truthy(vm, values[a]));
            continue;
        case MAL_OP_STRING: {
            MalValue string = binding->strings != nullptr && operation->string >= 0
                ? binding->strings[operation->string] : *(const MalValue *) (state + operation->state);
            if (string == 0) break;
            values[slot] = string;
            continue;
        }
        case MAL_OP_RUNTIME: {
            if (operation->context_slot < 0) break;
            MalEnv *context = vector_of(values[family->operands[b]]);
            MalValue current = *capture_slot(context, operation->context_slot);
            if (current == MAL_POC_EMPTY && (a == MAL_POC_RUNTIME_READ_CONTEXT || a == MAL_POC_RUNTIME_ASSIGN_CONTEXT))
                break;
            if (a == MAL_POC_RUNTIME_READ_CONTEXT || a == MAL_POC_RUNTIME_RAW_CONTEXT) {
                values[slot] = current;
            } else {
                mal_poc_captures_store(vm, context, operation->context_slot, values[family->operands[b + 2]]);
                values[slot] = MAL_POC_UNDEFINED;
            }
            continue;
        }
        case MAL_OP_GET_ELEMENT:
        case MAL_OP_PRESENT_ELEMENT:
            if (read_element(values[a], values[b], &values[slot])) continue;
            break;
#define NUMBER_OPERATION(name) \
        case name: \
            if (number_operation(name, values[a], values[b], &values[slot])) continue; \
            break;
        NUMBER_OPERATION(MAL_OP_ADD)
        NUMBER_OPERATION(MAL_OP_SUB)
        NUMBER_OPERATION(MAL_OP_MUL)
        NUMBER_OPERATION(MAL_OP_DIV)
        NUMBER_OPERATION(MAL_OP_MOD)
        NUMBER_OPERATION(MAL_OP_BIT_AND)
        NUMBER_OPERATION(MAL_OP_BIT_OR)
        NUMBER_OPERATION(MAL_OP_BIT_XOR)
        NUMBER_OPERATION(MAL_OP_SHIFT_LEFT)
        NUMBER_OPERATION(MAL_OP_SHIFT_RIGHT)
        NUMBER_OPERATION(MAL_OP_SHIFT_RIGHT_UNSIGNED)
#undef NUMBER_OPERATION
#define COMPARISON(name) \
        case name: \
            if (!number_operation(name, values[a], values[b], &values[slot])) break; \
            if (!operation->branches) continue; \
            next = &code[values[slot] == MAL_POC_TRUE ? operation[1].b : operation[1].c]; \
            goto transfer;
        COMPARISON(MAL_OP_LT)
        COMPARISON(MAL_OP_LE)
        COMPARISON(MAL_OP_GT)
        COMPARISON(MAL_OP_GE)
        COMPARISON(MAL_OP_EQ)
        COMPARISON(MAL_OP_NE)
        COMPARISON(MAL_OP_STRICT_EQ)
        COMPARISON(MAL_OP_STRICT_NE)
#undef COMPARISON
        case MAL_OP_JUMP: {
            const int32_t *parameters = &family->operands[operation->parameters];
            const int32_t *arguments = &family->operands[b];
            // In order, since a parameter that nothing reads may share the slot of a later one.
            if (operation->sequential) {
                for (int32_t entry = 0; entry < c; entry++) values[parameters[entry]] = values[arguments[entry]];
            } else {
                gather(list, values, family->operands, b, c);
                for (int32_t entry = 0; entry < c; entry++) values[parameters[entry]] = list[entry];
            }
            next = &code[a];
            goto transfer;
        }
        case MAL_OP_BRANCH:
            next = &code[truthy(vm, values[a]) ? b : c];
            goto transfer;
        case MAL_OP_CHECK:
            next = &code[b];
            goto transfer;
        default:
            break;
        }
        MalValue result = MAL_POC_UNDEFINED;
        bool runtime = true;
        record->position = operation->position;
        roots->desc = operation->roots;
        switch (operation->op) {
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
            result = mal_poc_binary(vm, binary_op(operation->op), values[a], values[b]);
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
        case MAL_OP_TO_NUMBER:
            result = b == 1 ? mal_poc_number(vm, values[a]) : mal_poc_to_number(vm, values[a]);
            break;
        case MAL_OP_CALL:
            gather(list, values, family->operands, b, c);
            result = run(
                vm, binding, operation->callee, MAL_POC_UNDEFINED, nullptr, list, c, MAL_POC_UNDEFINED, MAL_POC_UNDEFINED, nullptr);
            break;
        case MAL_OP_CALL_VALUE:
            gather(list, values, family->operands, b, c);
            result = mal_poc_call(vm, values[a], list, c);
            break;
        case MAL_OP_CALL_METHOD:
            gather(list, values, family->operands, b, c);
            result = mal_poc_call_method(
                vm, list[0], list + 1, c - 1, values[a]);
            break;
        case MAL_OP_ARRAY:
            gather(list, values, family->operands, b, c);
            result = mal_poc_array_new(vm, list, c);
            break;
        case MAL_OP_OBJECT:
            gather(list, values, family->operands, b, c);
            result = mal_poc_object_new_in_runtime(vm, operation->literal, (MalPocLiteralState *) (state + operation->state), list, c);
            break;
        case MAL_OP_DESTRUCTURE:
            mal_poc_destructure_skipping(vm, values[a], &elements[operation->element], c, b);
            break;
        case MAL_OP_CAPTURES:
            // Closures that capture nothing get no vector.
            if (a == 0) {
                result = MAL_POC_UNDEFINED;
                runtime = false;
            } else {
                result = root_pointer(mal_poc_captures_new(vm, a));
            }
            break;
        case MAL_OP_CLOSURE:
            result = mal_poc_closure_new(vm, binding->rows[operation->definition], vector_of(values[b]), nullptr);
            break;
        case MAL_OP_CAPTURE_STORE:
            // A binding no closure reads has no slot, and its stores vanish.
            if (a >= 0) mal_poc_captures_store(vm, vector_of(values[c]), a, values[b]);
            runtime = false;
            break;
        case MAL_OP_STRING:
            result = binding->strings != nullptr && operation->string >= 0
                ? mal_poc_dynamic_string(vm, binding->owner, operation->name, &binding->strings[operation->string])
                : mal_poc_string(vm, operation->name, (MalValue *) (state + operation->state));
            runtime = false;
            break;
        case MAL_OP_TO_STRING:
            result = mal_poc_to_string(vm, values[a]);
            break;
        case MAL_OP_MODULE_READ:
            result = mal_poc_module_read(vm, binding->rows[operation->definition], operation->name, c);
            break;
        case MAL_OP_MODULE_INITIALIZE:
        case MAL_OP_MODULE_ASSIGN:
            gather(list, values, family->operands, b, c);
            result = mal_poc_module_binding(vm, binding->rows[operation->definition], list, operation->op - MAL_OP_MODULE_READ);
            break;
        case MAL_OP_RUNTIME:
#define RUNTIME_OPERAND(at) values[family->operands[b + (at)]]
#pragma GCC diagnostic push
// The compiler's table generates all cases but those written out here, which are the ones it leaves.
#pragma GCC diagnostic error "-Wswitch"
            switch ((MalPocRuntimeFunction) a) {
            MAL_RUNNER_RUNTIME_CALLS(RUNTIME_OPERAND)
            case MAL_POC_RUNTIME_DESTRUCTURE_GENERATOR_CALL:
            case MAL_POC_RUNTIME_ARRAY_FROM_GENERATOR_CALL:
            case MAL_POC_RUNTIME_ITERATOR_GENERATOR_CALL:
            case MAL_POC_RUNTIME_SPREAD_GENERATOR_CALL:
            case MAL_POC_RUNTIME_DELEGATE_CALL:
            case MAL_POC_RUNTIME_GENERATOR_FIRST_RUN:
            case MAL_POC_RUNTIME_FRAME_TEXT_APPEND:
            case MAL_POC_RUNTIME_FRAME_TEXT_FINISH:
            case MAL_POC_RUNTIME_JOIN_AROUND_NUMBER:
                abort();
            case MAL_POC_RUNTIME_DELEGATE_START:
                result = mal_poc_delegate_start(vm, RUNTIME_OPERAND(0), &elements[operation->output]);
                break;
            case MAL_POC_RUNTIME_BUILTIN_RESULT_CALL: {
                const MalValue args[] = {RUNTIME_OPERAND(0), RUNTIME_OPERAND(1),
                    RUNTIME_OPERAND(2), RUNTIME_OPERAND(3)};
                result = mal_poc_builtin_result_call(vm, args, &elements[operation->output],
                    site_at(state, operation->state));
                break;
            }
            case MAL_POC_RUNTIME_BUILTIN_RESULT_READ:
                result = mal_poc_builtin_result_read(vm, RUNTIME_OPERAND(0), RUNTIME_OPERAND(1),
                    RUNTIME_OPERAND(2), RUNTIME_OPERAND(3), operation->name, site_at(state, operation->state));
                break;
            case MAL_POC_RUNTIME_BUILTIN_RESULT_DISCARD:
                result = mal_poc_builtin_result_discard(vm, RUNTIME_OPERAND(0), RUNTIME_OPERAND(1),
                    RUNTIME_OPERAND(2), RUNTIME_OPERAND(3), site_at(state, operation->state));
                break;
            case MAL_POC_RUNTIME_KEEP_SLOTS:
                // Nothing in a portable image relies on where an object has its fields.
                result = MAL_POC_UNDEFINED;
                break;
            case MAL_POC_RUNTIME_ITERATOR_DELEGATE:
                result = mal_poc_iterator_delegate(vm, RUNTIME_OPERAND(0), RUNTIME_OPERAND(1),
                    RUNTIME_OPERAND(2), &elements[operation->output]);
                break;
            case MAL_POC_RUNTIME_EVAL_DECLARATIONS: {
                gather(list, values, family->operands, b, c);
                MAL_POC_OPERATION_SCOPE(vm, MAL_POC_ASSERT_PORTABLE_SPECIAL, a, list, c);
                mal_poc_eval_declarations(vm, list[0], list + 1, (c - 1) / 3);
                result = MAL_POC_UNDEFINED;
                break;
            }
            case MAL_POC_RUNTIME_ASSET_HANDLE:
#if MAL_RUNNER_ASSETS
                gather(list, values, family->operands, b, c);
                result = mal_poc_asset_handle(vm, a, list, c);
                break;
#else
                // An image with assets names their installer, so this runner refused it.
                abort();
#endif
            case MAL_POC_RUNTIME_MODULE_NAMESPACE:
#if MAL_RUNNER_REALMS
                // Only a module registration's code creates namespaces outside startup.
                if (binding->vm != nullptr) {
                    MAL_POC_OPERATION_SCOPE(vm, MAL_POC_ASSERT_PORTABLE_SPECIAL, a,
                        &RUNTIME_OPERAND(0), 1);
                    result = MAL_OPERATION_RESULT(
                        mal_poc_registered_namespace(vm, binding->owner, RUNTIME_OPERAND(0), true));
                    break;
                }
#endif
                [[fallthrough]];
            MAL_RUNNER_RUNTIME_DISPATCHED
                gather(list, values, family->operands, b, c);
                result = mal_poc_runtime(vm, a, list, c);
                break;
            case MAL_POC_RUNTIME_FUNCTION_COUNT:
                abort();
            }
#pragma GCC diagnostic pop
#undef RUNTIME_OPERAND
            break;
        case MAL_OP_REST:
            result = mal_poc_array_new(vm, a < argc ? args + a : nullptr, a < argc ? argc - a : 0);
            break;
        case MAL_OP_FUNCTION_VALUE:
            result = mal_poc_function_value(vm, binding->rows[operation->definition]);
            runtime = false;
            break;
        case MAL_OP_GLOBAL:
            if (binding->vm != nullptr)
                result = mal_poc_dynamic_global(vm, operation->name, site_at(state, operation->state), b == 1);
            else
                result = b == 1 ? mal_poc_global_typeof(vm, operation->name, site_at(state, operation->state))
                                : mal_poc_global(vm, operation->name, site_at(state, operation->state));
            break;
        case MAL_OP_SET_GLOBAL:
            if (b == 1) mal_poc_set_global_sloppy(vm, operation->name, site_at(state, operation->state), values[c]);
            else mal_poc_set_global(vm, operation->name, site_at(state, operation->state), values[c]);
            break;
        case MAL_OP_GET_NAMED:
            result = binding->vm != nullptr
                ? mal_poc_dynamic_get(vm, values[a], operation->name, site_at(state, operation->state))
                : mal_poc_get_in_runtime(vm, values[a], operation->name, site_at(state, operation->state));
            break;
        case MAL_OP_SET_NAMED:
            mal_poc_set_in_runtime(vm, values[a], operation->name, site_at(state, operation->state), values[c]);
            break;
        case MAL_OP_SET_NAMED_SLOPPY:
            mal_poc_set_sloppy_in_runtime(vm, values[a], operation->name, site_at(state, operation->state), values[c]);
            break;
        case MAL_OP_GET_ELEMENT: {
            MalPocSite *site = site_at(state, operation->state);
            result = binding->strings != nullptr && operation->registered_key
                ? mal_poc_get_registered_element(vm, values[a], values[b], site)
                : mal_poc_get_element_in_runtime(vm, values[a], values[b], site);
            break;
        }
        case MAL_OP_PRESENT_ELEMENT:
            result = mal_poc_present_element(vm, values[a], values[b], operation->c);
            break;
        case MAL_OP_CODE_UNIT:
            result = mal_poc_int32(mal_poc_code_unit(vm, values[a], values[b]));
            runtime = false;
            break;
        case MAL_OP_ONLY_UNIT:
            result = mal_poc_int32(mal_poc_code_unit(vm, values[a], mal_poc_int32(1)) < 0
                ? mal_poc_code_unit(vm, values[a], mal_poc_int32(0)) : -1);
            runtime = false;
            break;
        case MAL_OP_UNIT_ELEMENT:
            result = mal_poc_get_element_in_runtime(vm, values[a], values[b], site_at(state, operation->state));
            break;
        case MAL_OP_UNIT_EQ:
        case MAL_OP_UNIT_NE: {
            int32_t unit = (int32_t) (uint32_t) values[a];
            bool equal = unit >= 0 ? unit == c
                                   : mal_poc_string_equals_code_unit(vm, values[b], (uint32_t) c) == MAL_POC_TRUE;
            result = equal == (operation->op == MAL_OP_UNIT_EQ) ? MAL_POC_TRUE : MAL_POC_FALSE;
            runtime = false;
            break;
        }
        case MAL_OP_SET_ELEMENT:
            mal_poc_set_element_in_runtime(vm, values[a], values[b], values[c]);
            break;
        case MAL_OP_SET_ELEMENT_SLOPPY:
            mal_poc_set_element_sloppy_in_runtime(vm, values[a], values[b], values[c]);
            break;
        case MAL_OP_PROPERTY_KEY:
            result = mal_poc_property_key(vm, values[a], values[b]);
            break;
        case MAL_OP_MATH_CALL:
            // Native code computes the builtin directly while the primordials are
            // intact; reading `Math` and its member is unobservable then, so the
            // generic path is the same program.
            found[0] = mal_poc_global(vm, operation->math, site_at(state, operation->state));
            if (exception_pending(vm)) break;
            found[1] = mal_poc_get_in_runtime(vm, found[0], operation->name, site_at(state, operation->state) + 1);
            if (exception_pending(vm)) break;
            gather(list, values, family->operands, b, c);
            result = mal_poc_call_method(
                vm, found[0], list, c, found[1]);
            break;
        case MAL_OP_BUILTIN_CALL: {
            gather(list, values, family->operands, b, c);
            const bool receiver = mal_poc_builtin_has_receiver(a);
            result = mal_poc_any_builtin(vm, a, receiver ? list[0] : MAL_POC_UNDEFINED, list + receiver, c - receiver);
            break;
        }
        case MAL_OP_RESUMING:
            result = entry_state != nullptr ? MAL_POC_TRUE : MAL_POC_FALSE;
            runtime = false;
            break;
        case MAL_OP_RESUME:
            result = mal_poc_int32(mal_poc_resume(vm, entry_state, &elements[operation->element], a));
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
            list[MAL_POC_AWAIT_POSITION] = (MalValue) operation->position;
            gather(list + MAL_POC_AWAIT_OPERANDS, values, family->operands, b, c);
            return mal_poc_await(
                vm, list, c, a, family->resume_slots, row);
        case MAL_OP_RETURN:
            result = (family->definition->row.flags & MAL_POC_DEFINITION_GENERATOR)
                ? mal_poc_generator_complete(vm, entry_state, values[a]) : values[a];
            if (c > 0) {
                // Only a call passes an entry its own list, which `widest` made wide enough.
                MalValue *fields = (MalValue *) args;
                gather(fields, values, family->operands, b, c);
                if (entry_stack_limit(vm) == UINTPTR_MAX)
                    return mal_poc_leave_fields(vm, result, fields, c);
                return result;
            }
            // Deep recursions unwind through returns alone, so they poll as entries do.
            return entry_stack_limit(vm) == UINTPTR_MAX
                ? mal_poc_leave(vm, result) : result;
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
        values[slot] = result;
        if (!runtime || !exception_pending(vm)) continue;
        int32_t handler = handler_of(family, (int32_t) (operation - code));
        if (handler < 0) return MAL_POC_UNDEFINED;
        next = &code[handler];
    transfer:
        /*
         * A loop that calls nothing never reaches a function entry, so an edge back to
         * a loop header polls the entry limit too. The frame passed the entry check, so
         * the helper cannot throw a stack overflow here; a termination leaves past every
         * handler.
         */
        if (next <= operation &&
            (uintptr_t) __builtin_frame_address(0) < entry_stack_limit(vm)) {
            roots->desc = next->roots;
            if (!mal_poc_enter(vm)) return MAL_POC_UNDEFINED;
        }
    }
}

static MalValue enter_binding(
    MalVm *vm, const MalPortableBinding *binding, const Family *family, MalValue this_value,
    MalEnv *captures, const MalValue *args, int32_t argc, MalValue new_target, MalValue callee, void *entry_state
) {
    if (binding->vm == nullptr)
        return run(vm, binding, family, this_value, captures, args, argc, new_target, callee, entry_state);
    if (binding->vm != vm || binding->realm != mal_poc_current_realm(vm)) abort();
    MalValue owner = binding->owner;
    static const MalFrameDescriptor all = {.function_index = -1, .slot_count = 1};
    MalRootFrame roots = {.desc = &all, .slots = &owner};
    mal_poc_push_root_frame(vm, &roots);
    MalValue result = run(vm, binding, family, this_value, captures, args, argc, new_target, callee, entry_state);
    mal_poc_pop_root_frame(vm, &roots);
    return result;
}

/* Every function object of the image enters here; the row it was created from names its family. */
static MAL_POC_COMPILED_CALL MalValue closure_entry(
    MalValue this_value, int32_t arg_count, const MalValue *args, MalValue new_target, MalEnv *captures,
    MalValue callee, void *entry_state, MAL_POC_COMPILED_VM MalVm *vm) {
    const MalPocDefinition *row = mal_poc_callee_definition(vm, callee);
    if (row == nullptr) abort();
    const Definition *definition = (const Definition *) ((const uint8_t *) row - offsetof(Definition, row));
    MalValue result = enter_binding(vm, definition->binding, definition->family,
        this_value, captures, args, arg_count, new_target, callee, entry_state);
    if (!exception_pending(vm)) return result;
    if (row->flags & MAL_POC_DEFINITION_GENERATOR)
        result = mal_poc_generator_complete(vm, entry_state, MAL_POC_UNDEFINED);
    // Its caller can be compiled code. Not a tail call, since this frame is the one that returns.
    if (exception_pending(vm)) mal_poc_leave_thrown(vm);
    return result;
}

const char *mal_portable_plan_load(
    const uint8_t *bytes, size_t size, MalVm *owner, MalPortablePlan **plan) {
    *plan = nullptr;
    if (bytes == nullptr || size > PTRDIFF_MAX) return "invalid image buffer";
    MalPortablePlan *image = calloc(1, sizeof *image);
    if (image == nullptr) return "out of memory";
    atomic_init(&image->references, 1);
    Allocation *scratch = nullptr;
    const char *error = load_image(bytes, size, image, &scratch);
    release_allocations(scratch);
    if (error != nullptr) {
        mal_portable_plan_release(image);
        return error;
    }
    image->bytes = sizeof *image + arena_size(image->arena);
    image->owner = owner;
    if (owner != nullptr) mal_poc_charge_code(owner, image->bytes);
    *plan = image;
    return nullptr;
}

void mal_portable_plan_retain(MalPortablePlan *plan) {
    atomic_fetch_add_explicit(&plan->references, 1, memory_order_relaxed);
}

void mal_portable_plan_release(MalPortablePlan *plan) {
    if (atomic_fetch_sub_explicit(&plan->references, 1, memory_order_acq_rel) != 1) return;
    if (plan->owner != nullptr) mal_poc_release_code(plan->owner, plan->bytes);
    // A plan that failed to load still has the operations of the families it read.
    for (uint32_t index = 0; index < plan->count && plan->families != nullptr; index++)
        free(plan->families[index].operations);
    release_allocations(plan->arena);
    free(plan);
}

size_t mal_portable_plan_bytes(const MalPortablePlan *plan) {
    return plan->bytes;
}

bool mal_portable_plan_available(const MalPortablePlan *plan) {
    for (uint32_t i = 0; i < MAL_RUNNER_INSTALLER_COUNT; i++)
        if (plan->installers[i] && !mal_poc_portable_installer_available(installer_names[i])) return false;
    return true;
}

bool mal_portable_plan_installer(const MalPortablePlan *plan, uint32_t index) {
    return index < MAL_RUNNER_INSTALLER_COUNT && plan->installers[index];
}

const uint8_t *mal_portable_plan_assets(const MalPortablePlan *plan) {
    return plan->assets;
}

static void release_binding(void *data) {
    MalPortableBinding *binding = data;
    mal_portable_plan_release(binding->plan);
    release_allocations(binding->arena);
    free(binding);
}

/* Rebase a bound family's definition references to this binding's rows. */
static void link_definition_references(const MalPortableBinding *binding, uint32_t index) {
    const Family *family = &binding->plan->families[index];
    MalPocCopiedPosition *copied = (MalPocCopiedPosition *) ((uint8_t *) binding->rows[index] +
        ((const uint8_t *) family->copied - (const uint8_t *) &family->definition->row));
    for (int32_t row = 0; row < family->definition->row.copied_count; row++)
        copied[row].function = binding->rows[copied[row].source];
    if (family->module_image != nullptr) {
        MalPocImageAttachment *module_image = (MalPocImageAttachment *) ((uint8_t *) binding->rows[index] +
            ((const uint8_t *) family->module_image - (const uint8_t *) &family->definition->row));
        for (uint32_t ref = 0; ref < module_image->count; ref++)
            module_image->refs[ref].definition = binding->rows[module_image->refs[ref].source];
    }
}

static MalPortableBinding *bind_plan(MalPortablePlan *plan, MalVm *vm) {
    MalPortableBinding *binding = calloc(1, sizeof *binding);
    if (binding == nullptr) return nullptr;
    binding->plan = plan;
    binding->vm = vm;
    if (vm != nullptr) binding->realm = mal_poc_current_realm(vm);
    mal_portable_plan_retain(plan);
    // Every registration copies the rows, so their block is sized to fit them exactly.
    size_t rows = arena_bytes(plan->count, sizeof(*binding->rows));
    for (uint32_t i = 0; i < plan->count && rows != 0; i++) {
        size_t definition = arena_bytes(1, offsetof(Definition, row) + plan->families[i].definition_size);
        rows = definition == 0 || definition > SIZE_MAX - rows ? 0 : rows + definition;
    }
    size_t strings = 0;
    if (vm != nullptr && plan->strings > 0 && rows != 0) {
        strings = arena_bytes(plan->strings, sizeof(MalValue));
        rows = strings == 0 || strings > SIZE_MAX - rows ? 0 : rows + strings;
    }
    if (rows == 0 || add_block(&binding->arena, rows) == nullptr) {
        release_binding(binding);
        return nullptr;
    }
    binding->bytes = sizeof *binding + arena_size(binding->arena);
    if (strings > 0) binding->strings = allocate(&binding->arena, plan->strings, sizeof(MalValue));
    binding->rows = allocate(&binding->arena, plan->count, sizeof(*binding->rows));
    if (binding->rows != nullptr) {
        for (uint32_t i = 0; i < plan->count; i++) {
            const Family *family = &plan->families[i];
            Definition *definition = allocate(&binding->arena, 1, offsetof(Definition, row) + family->definition_size);
            if (definition == nullptr) break;
            definition->family = family;
            definition->binding = binding;
            memcpy(&definition->row, &family->definition->row, family->definition_size);
            definition->row.entry = (void *) (MalPocEntry) closure_entry;
            binding->rows[i] = &definition->row;
            if (i + 1 < plan->count) continue;
            for (uint32_t at = 0; at < plan->count; at++) link_definition_references(binding, at);
            return binding;
        }
    }
    release_binding(binding);
    return nullptr;
}

const MalPortableBinding *mal_portable_prepare_startup(MalPortablePlan *plan, MalPocLaunch *launch) {
    MalPortableBinding *binding = bind_plan(plan, nullptr);
    if (binding == nullptr) return nullptr;
    launch->definitions = binding->rows;
    launch->definition_count = (int32_t) plan->count;
    launch->entry_definition = binding->rows[plan->entry->index];
    launch->source_root = plan->source_root;
    return binding;
}

static const char *register_plan(
    MalVm *vm, MalPortablePlan *plan, MalPortableBinding **binding, MalValue *registration, bool module
) {
    *binding = nullptr;
    *registration = MAL_POC_UNDEFINED;
    if (plan->process_state) return "the plan requires process startup state";
    if (plan->namespaces && !module) return "the plan creates module namespaces";
    if (!mal_portable_plan_available(plan)) return "the plan requires an installer missing from the VM";
    if (!mal_poc_portable_roots_compatible(vm, plan->precise))
        return "the plan requires conservative roots";
    // Its owner's budget holds the plan, so the plan's last reference must stay in that isolate.
    if (plan->owner != nullptr && plan->owner != vm) return "the plan belongs to another isolate";
    MalPortableBinding *created = bind_plan(plan, vm);
    if (created == nullptr) return "out of memory";
    if (!mal_poc_register_portable(vm, created->rows, (int32_t) plan->count,
            plan->source_root, plan->precise, created, release_binding, created->bytes,
            created->strings, (int32_t) plan->strings, &created->owner, &created->blocks))
        return "cannot reserve the plan's function rows";
    *binding = created;
    *registration = created->owner;
    return nullptr;
}

const char *mal_portable_register(
    MalVm *vm, MalPortablePlan *plan, MalPortableBinding **binding, MalValue *registration
) {
    return register_plan(vm, plan, binding, registration, false);
}

const char *mal_portable_register_module(
    MalVm *vm, MalPortablePlan *plan, MalPortableBinding **binding, MalValue *registration
) {
    return register_plan(vm, plan, binding, registration, true);
}

const MalPocDefinition *mal_portable_entry_definition(const MalPortableBinding *binding) {
    return binding->rows[binding->plan->entry->index];
}

MalValue mal_portable_run(MalVm *vm, const MalPortableBinding *binding) {
    return mal_portable_run_with_environment(vm, binding, nullptr, 0);
}

MalValue mal_portable_run_with_environment(MalVm *vm, const MalPortableBinding *binding,
    const MalValue *args, int32_t count) {
    if (exception_pending(vm)) return MAL_POC_UNDEFINED;
    return enter_binding(vm, binding, binding->plan->entry, MAL_POC_UNDEFINED, nullptr,
        args, count, MAL_POC_UNDEFINED, MAL_POC_UNDEFINED, nullptr);
}

/*
 * The portable image runner: a prebuilt application of the runtime pack that
 * executes a portable image (src/compiler/portable.ts) instead of machine code. It
 * interprets each family's verified plan through the same pack helpers native code
 * calls, so a portable product and a native executable share the handwritten
 * runtime's semantics and differ only in how operations are dispatched.
 *
 * Preparation compiles this file once per pack with `portable_ops.h`, which
 * bench/poc/runner/prepare.ts generates from the compiler's own tables, and links it
 * with the pack; an application build only writes the image.
 *
 *     MALIGATOR_IMAGE=<app.image> <runner> [arguments...]
 *
 * The image comes from the environment rather than argv, because the pack hands
 * argv to the runtime as the program's `process.argv` before the runner starts.
 *
 * The whole image is validated before any of it runs: every index a plan holds
 * stays inside its family, every call resolves to a family, and every operation
 * is one this runner executes. Values live in each frame's arrays on the C stack,
 * which the collector scans conservatively, as it scans native frames.
 */

#include "mal_poc.h"
#include "portable_ops.h"

#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

typedef struct Family Family;

/* What an operation needs besides its columns, resolved when the image loads. */
typedef struct Operation {
    /* Global, GetNamed and SetNamed; the member of Math for MathCall. */
    MalPocSite *site;
    /* MathCall: the global `Math`. */
    MalPocSite *math;
    MalPocLiteral *literal;
    /* Call: resolved once every family of the image is read. */
    const Family *callee;
    /* Destructure: the first of its elements in the frame's element area. */
    int32_t element;
} Operation;

struct Family {
    const uint8_t *symbol;
    uint32_t symbol_length;
    uint32_t length;
    uint32_t blocks;
    uint8_t *op;
    int32_t *a;
    int32_t *b;
    int32_t *c;
    int32_t *block_start;
    int32_t *operands;
    MalValue *numbers;
    Operation *data;
    /* Elements all its Destructure operations produce. */
    int32_t elements;
    /* The longest operand list one operation passes on. */
    int32_t widest;
};

typedef struct Image {
    Family *families;
    uint32_t count;
    /* Families sorted by symbol, for resolving calls. */
    Family **by_symbol;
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
 * A site or literal row's name: its UTF-8 bytes follow the rows in the same
 * allocation, `offset` bytes from the name row, as the pack requires.
 */
static void place_name(MalPocName *row, const uint8_t *bytes, uint32_t length, uint8_t *at) {
    memcpy(at, bytes, length);
    row->key = 0;
    row->offset = (int32_t) (at - (uint8_t *) row);
    row->length = (int32_t) length;
}

static MalPocSite *new_site(const uint8_t *name, uint32_t length) {
    MalPocSite *site = calloc(1, sizeof(MalPocSite) + length);
    if (site != nullptr) place_name(&site->name, name, length, (uint8_t *) (site + 1));
    return site;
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

static bool is_terminator(uint8_t op) {
    return op == MAL_OP_RETURN || op == MAL_OP_JUMP || op == MAL_OP_BRANCH || op == MAL_OP_CHECK ||
           op == MAL_OP_THROW;
}

/* Checks one operation's operands and resolves what it needs; returns an error or nullptr. */
static const char *prepare_operation(
    Family *family, int32_t index, uint32_t operands, uint32_t numbers, const Text *names,
    uint32_t name_count, MalPocLiteral **literals, uint32_t literal_count, uint32_t callee_count,
    const Text *math) {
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
    case MAL_OP_EXCEPTION:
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
        return in_range(a, length) && in_range(b, length) ? nullptr : "an operand is out of range";
    case MAL_OP_SET_ELEMENT:
        return in_range(a, length) && in_range(b, length) && in_range(c, length)
                   ? nullptr
                   : "an operand is out of range";
    case MAL_OP_NEG:
    case MAL_OP_NOT:
    case MAL_OP_TO_NUMBER:
    case MAL_OP_RETURN:
    case MAL_OP_THROW:
        return in_range(a, length) ? nullptr : "an operand is out of range";
    case MAL_OP_PROCESS_ARGV:
        return nullptr;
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
        if (!in_range(a, name_count)) return "a name is out of range";
        data->site = new_site(names[a].bytes, names[a].length);
        return data->site != nullptr ? nullptr : "out of memory";
    case MAL_OP_GET_NAMED:
    case MAL_OP_SET_NAMED:
        if (!in_range(a, length) || !in_range(b, name_count) ||
            (family->op[index] == MAL_OP_SET_NAMED && !in_range(c, length)))
            return "a property access is out of range";
        data->site = new_site(names[b].bytes, names[b].length);
        return data->site != nullptr ? nullptr : "out of memory";
    case MAL_OP_CALL:
    case MAL_OP_CONSOLE_LOG:
    case MAL_OP_ARRAY:
    case MAL_OP_OBJECT:
    case MAL_OP_MATH_CALL:
    case MAL_OP_CALL_VALUE:
    case MAL_OP_CALL_METHOD:
    case MAL_OP_JUMP:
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
    case MAL_OP_CAPTURES:
    case MAL_OP_CAPTURE_READ:
    case MAL_OP_CAPTURE_STORE:
    case MAL_OP_THIS:
        return "closures are not supported by this runner";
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
        data->site = new_site(names[a].bytes, names[a].length);
        data->math = new_site(math->bytes, math->length);
        return data->site != nullptr && data->math != nullptr ? nullptr : "out of memory";
    case MAL_OP_CALL_VALUE:
        return in_range(a, length) ? nullptr : "a callee is out of range";
    case MAL_OP_CALL_METHOD:
        return in_range(a, length) && c >= 1 ? nullptr : "a method call has no receiver";
    case MAL_OP_JUMP:
        return in_range(a, family->blocks) && phi_count(family, a) == (uint32_t) c
                   ? nullptr
                   : "a jump does not match its target's parameters";
    default:
        return nullptr;
    }
}

/* Reads one family record; its callees stay symbols until every family is read. */
static const char *read_family(Reader *image, Family *family, Text **callees_out) {
    const uint8_t *start = image->at;
    uint32_t record_length = read_u32(image);
    if (image->error != nullptr || record_length < 4 ||
        record_length - 4 > (uint64_t) (image->end - image->at))
        return "a family record is truncated";
    Reader reader = {.at = image->at, .end = start + record_length, .error = nullptr};
    image->at = start + record_length;
    uint32_t kind = read_u32(&reader);
    (void) read_u32(&reader); /* parameters: Param reads what the caller passed */
    family->length = read_u32(&reader);
    family->blocks = read_u32(&reader);
    uint32_t operands = read_u32(&reader);
    uint32_t numbers = read_u32(&reader);
    uint32_t callee_count = read_u32(&reader);
    uint32_t name_count = read_u32(&reader);
    uint32_t literal_count = read_u32(&reader);
    family->symbol = read_string(&reader, &family->symbol_length);
    if (reader.error != nullptr) return reader.error;
    if (kind > 1) return "a family is neither a module body nor a function";
    if (family->length == 0 || family->blocks == 0 || family->blocks > family->length)
        return "a family has no operations or blocks";
    family->op = read_column(&reader, family->length, 1);
    family->a = read_column(&reader, family->length, 4);
    family->b = read_column(&reader, family->length, 4);
    family->c = read_column(&reader, family->length, 4);
    family->block_start = read_column(&reader, family->blocks + 1, 4);
    family->operands = read_column(&reader, operands, 4);
    double *values = read_column(&reader, numbers, 8);
    Text *callees = calloc(callee_count > 0 ? callee_count : 1, sizeof(Text));
    Text *names = calloc(name_count > 0 ? name_count : 1, sizeof(Text));
    MalPocLiteral **literals = calloc(literal_count > 0 ? literal_count : 1, sizeof *literals);
    family->data = calloc(family->length, sizeof(Operation));
    family->numbers = calloc(numbers > 0 ? numbers : 1, sizeof(MalValue));
    if (reader.error != nullptr) return reader.error;
    if (callees == nullptr || names == nullptr || literals == nullptr || family->data == nullptr ||
        family->numbers == nullptr)
        return "out of memory";
    for (uint32_t index = 0; index < numbers; index++) family->numbers[index] = box_number(values[index]);
    free(values);
    for (uint32_t index = 0; index < callee_count; index++)
        callees[index].bytes = read_string(&reader, &callees[index].length);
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
    if (reader.at != reader.end) return "a family record has trailing bytes";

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
    static const uint8_t math_name[] = "Math";
    Text math = {.bytes = math_name, .length = sizeof math_name - 1};
    for (uint32_t index = 0; index < family->length; index++) {
        const char *error = prepare_operation(
            family, (int32_t) index, operands, numbers, names, name_count, literals, literal_count,
            callee_count, &math);
        if (error != nullptr) return error;
    }
    free(names);
    free(literals);
    *callees_out = callees;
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

/* Validates a complete image and resolves its calls; returns an error or nullptr. */
static const char *load_image(const uint8_t *bytes, size_t size, Image *image, const Family **entry) {
    static const char magic[] = "MALIMAGE";
    Reader reader = {.at = bytes, .end = bytes + size, .error = nullptr};
    const uint8_t *header = read_bytes(&reader, sizeof magic - 1);
    if (header == nullptr || memcmp(header, magic, sizeof magic - 1) != 0) return "not a portable image";
    if (read_u32(&reader) != MAL_RUNNER_IMAGE_VERSION) return "an image of another version";
    image->count = read_u32(&reader);
    if (reader.error != nullptr || image->count == 0 || image->count > (size - 16) / 4)
        return "the image holds no families";
    image->families = calloc(image->count, sizeof(Family));
    image->by_symbol = calloc(image->count, sizeof(Family *));
    Text **callees = calloc(image->count, sizeof(Text *));
    if (image->families == nullptr || image->by_symbol == nullptr || callees == nullptr) return "out of memory";
    for (uint32_t index = 0; index < image->count; index++) {
        const char *error = read_family(&reader, &image->families[index], &callees[index]);
        if (error != nullptr) return error;
        image->by_symbol[index] = &image->families[index];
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
            if (family->op[op] != MAL_OP_CALL) continue;
            const Text *symbol = &callees[index][family->a[op]];
            family->data[op].callee = find_family(image, symbol->bytes, symbol->length);
            if (family->data[op].callee == nullptr) return "a call reaches no family of the image";
        }
        free(callees[index]);
    }
    free(callees);
    static const uint8_t entry_symbol[] = MAL_RUNNER_ENTRY_SYMBOL;
    *entry = find_family(image, entry_symbol, sizeof entry_symbol - 1);
    return *entry != nullptr ? nullptr : "the image has no entry";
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
    default: return MAL_POC_STRICT_NE;
    }
}

/* The values an operation passes on, read before it runs, so a jump moves its arguments in parallel. */
static void gather(MalValue *list, const MalValue *values, const int32_t *operands, int32_t start, int32_t count) {
    for (int32_t entry = 0; entry < count; entry++) list[entry] = values[operands[start + entry]];
}

/* What a frame needs beyond its arrays: the runner's own locals and a helper's entry. */
#define FRAME_MARGIN 1024

/*
 * Runs one family with the arguments a caller passed. Like native code, a pending
 * exception leaves through the block's `Check` edge into its handler, or returns
 * undefined for the caller's own check to propagate.
 */
static MalValue run(MalVm *vm, const Family *family, const MalValue *args, int32_t argc) {
    size_t frame = ((size_t) family->length + (size_t) family->elements + (size_t) family->widest) * sizeof(MalValue) +
                   FRAME_MARGIN;
    uintptr_t sp = (uintptr_t) __builtin_frame_address(0);
    uintptr_t limit = vm_word(vm, MAL_POC_VM_STACK_LIMIT_OFFSET);
    if (limit != 0 && (sp < frame || sp - frame < limit)) {
        mal_poc_stack_overflow(vm);
        return MAL_POC_UNDEFINED;
    }
    if (sp - frame < vm_word(vm, MAL_POC_VM_ENTRY_STACK_LIMIT_OFFSET) && !mal_poc_enter(vm))
        return MAL_POC_UNDEFINED;
    MalValue values[family->length];
    MalValue elements[family->elements > 0 ? family->elements : 1];
    MalValue list[family->widest > 0 ? family->widest : 1];
    for (uint32_t index = 0; index < family->length; index++) values[index] = MAL_POC_UNDEFINED;

    int32_t block = 0;
    for (;;) {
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
            case MAL_OP_BOOLEAN:
                result = a != 0 ? MAL_POC_TRUE : MAL_POC_FALSE;
                runtime = false;
                break;
            case MAL_OP_ADD:
            case MAL_OP_SUB:
            case MAL_OP_MUL:
            case MAL_OP_DIV:
            case MAL_OP_MOD:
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
            case MAL_OP_NOT:
                result = mal_poc_to_boolean(vm, values[a]) ? MAL_POC_FALSE : MAL_POC_TRUE;
                runtime = false;
                break;
            case MAL_OP_TO_NUMBER:
                result = mal_poc_to_number(vm, values[a]);
                break;
            case MAL_OP_PROCESS_ARGV:
                result = mal_poc_process_argv(vm, a);
                break;
            case MAL_OP_CALL:
                gather(list, values, family->operands, b, c);
                result = run(vm, data->callee, list, c);
                break;
            case MAL_OP_CALL_VALUE:
                gather(list, values, family->operands, b, c);
                result = mal_poc_call(vm, values[a], list, c);
                break;
            case MAL_OP_CALL_METHOD:
                gather(list, values, family->operands, b, c);
                result = mal_poc_call_method(vm, values[a], list[0], list + 1, c - 1);
                break;
            case MAL_OP_CONSOLE_LOG:
                gather(list, values, family->operands, b, c);
                mal_poc_console_log(vm, list, c);
                break;
            case MAL_OP_ARRAY:
                gather(list, values, family->operands, b, c);
                result = mal_poc_array_new(vm, list, c);
                break;
            case MAL_OP_OBJECT:
                gather(list, values, family->operands, b, c);
                result = mal_poc_object_new(vm, data->literal, list, c);
                break;
            case MAL_OP_DESTRUCTURE:
                mal_poc_destructure(vm, values[a], &elements[data->element], c);
                break;
            case MAL_OP_ELEMENT:
                result = elements[family->data[a].element + b];
                runtime = false;
                break;
            case MAL_OP_GLOBAL:
                result = mal_poc_global(vm, data->site);
                break;
            case MAL_OP_GET_NAMED:
                result = mal_poc_get(vm, values[a], data->site);
                break;
            case MAL_OP_SET_NAMED:
                mal_poc_set(vm, values[a], data->site, values[c]);
                break;
            case MAL_OP_GET_ELEMENT:
                result = mal_poc_get_element(vm, values[a], values[b]);
                break;
            case MAL_OP_SET_ELEMENT:
                mal_poc_set_element(vm, values[a], values[b], values[c]);
                break;
            case MAL_OP_PROPERTY_KEY:
                result = mal_poc_property_key(vm, values[a], values[b]);
                break;
            case MAL_OP_MATH_CALL: {
                // Native code computes the builtin directly while the primordials are
                // intact; reading `Math` and its member is unobservable then, so the
                // generic path is the same program.
                MalValue math = mal_poc_global(vm, data->math);
                if (!exception_pending(vm)) {
                    MalValue member = mal_poc_get(vm, math, data->site);
                    gather(list, values, family->operands, b, c);
                    if (!exception_pending(vm)) result = mal_poc_call_method(vm, member, math, list, c);
                }
                break;
            }
            case MAL_OP_RETURN:
                return values[a];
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
    next_block:;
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

MalValue mal_app_main(MalVm *vm) {
    const char *path = getenv("MALIGATOR_IMAGE");
    if (path == nullptr || path[0] == '\0') {
        fputs("maligator runner: set MALIGATOR_IMAGE to the portable image to run\n", stderr);
        exit(2);
    }
    size_t size = 0;
    uint8_t *bytes = read_file(path, &size);
    if (bytes == nullptr) {
        fprintf(stderr, "maligator runner: cannot read %s\n", path);
        exit(2);
    }
    Image image = {0};
    const Family *entry = nullptr;
    const char *error = load_image(bytes, size, &image, &entry);
    if (error != nullptr) {
        fprintf(stderr, "maligator runner: %s: %s\n", path, error);
        exit(2);
    }
    free(bytes);
    // The program's own children never see how the runner was started.
    unsetenv("MALIGATOR_IMAGE");
    return run(vm, entry, nullptr, 0);
}

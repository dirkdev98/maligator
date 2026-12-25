#include "node_readline.h"
#include "node_module.h"

#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#include "array_object.h"
#include "ascii.h"
#include "builtin_data_view.h"
#include "builtin_promise.h"
#include "function_object.h"
#include "gc.h"
#include "heap_string.h"
#include "host.h"
#include "intrinsics.h"
#include "microtask.h"
#include "node_events.h"
#include "object.h"
#include "promise_object.h"
#include "typed_array_object.h"
#include "utf8.h"
#include "value_ops.h"
#include "vm_ops.h"
#include "web_host_timer.h"

#define RL_HIDDEN (MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE)
#define RL_VISIBLE \
    (MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE)
#define RL_STATE_KEY "maligator.readline.state"
#define RL_MIN_CRLF_DELAY 100.0
// A private module cache entry, which the builtin resolver does not list.
#define RL_BASE_ID "internal/readline/interface"
#define RL_ITERATOR_HIGH_WATER 1024
#define RL_KEYPRESS_KEY "maligator.readline.keypress"
// Node's ESCAPE_CODE_TIMEOUT: how long a lone ESC waits to start a sequence.
#define RL_ESCAPE_CODE_TIMEOUT 500.0

/* Slots of the native function that carries an interface's private state. */
enum {
    RL_SELF,
    RL_INPUT,
    RL_OUTPUT,
    RL_LINE_BUFFER,
    RL_SAW_RETURN_AT,
    RL_CARRY,
    RL_QUESTION,
    RL_OLD_PROMPT,
    RL_PROMPT,
    RL_CRLF_DELAY,
    // Lines the iterator has not taken yet, from RL_QUEUE_HEAD on.
    RL_QUEUE,
    RL_QUEUE_HEAD,
    RL_WAITING,
    // The async iterator, made once per interface, and its RL_ITER_* flags.
    RL_ITERATOR,
    RL_ITER_FLAGS,
    // An 'error' the iterator saw while no next() waited, for the next one to reject with.
    RL_ITER_ERROR,
    RL_ITER_ERROR_LISTENER,
    RL_DATA_LISTENER,
    RL_END_LISTENER,
    RL_ERROR_LISTENER,
    RL_SLOTS,
};

/* The iterator is Node's events.on(rl, 'line', { close: ['close'], highWaterMark: 1024 }). */
enum {
    // Between [Symbol.asyncIterator]() and the end of the iteration.
    RL_ITER_LISTENING = 1,
    RL_ITER_FINISHED = 2,
    // The iterator paused the interface for a queue past the high-water mark.
    RL_ITER_PAUSED = 4,
};

static f64 rl_now_ms(void) {
    struct timespec now;
    clock_gettime(CLOCK_MONOTONIC, &now);
    return (f64) now.tv_sec * 1000.0 + (f64) now.tv_nsec / 1e6;
}

static MalValue rl_ascii(MalVm *vm, const char *text) {
    return mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) text));
}

// `name` has static storage.
static MalValue rl_get(MalVm *vm, MalValue object, const char *name) {
    MalValue value = mal_value_new_undefined();
    if (mal_value_is_object(object)) mal_vm_get_static(vm, object, (const byte *) name, &value);
    return value;
}

static void rl_set(MalVm *vm, MalValue object, const char *name, MalValue value) {
    MalRootSpan root;
    mal_gc_root(&root, &value, 1);
    mal_intrinsic_define_data(vm, mal_value_to_object(object), (const byte *) name, value, RL_VISIBLE);
    mal_gc_unroot(&root);
}

static MalValue rl_call_method(MalVm *vm, MalValue target, const char *name, const MalValue *args, i32 argc) {
    MalValue method = rl_get(vm, target, name);
    if (vm->completion.kind == MAL_COMPLETION_THROW || !mal_value_is_callable(method)) {
        return mal_value_new_undefined();
    }
    MalCompletion completion = mal_vm_call_value(vm, method, target, args, argc);
    if (completion.kind == MAL_COMPLETION_THROW) {
        vm->completion = completion;
        return mal_value_new_undefined();
    }
    return completion.value;
}

static void rl_emit(MalVm *vm, MalValue self, const char *event, const MalValue *argument) {
    MalCompletion completion = mal_node_events_emit_named(vm, self, event, argument);
    if (completion.kind == MAL_COMPLETION_THROW) vm->completion = completion;
}

static MalNativeFunctionObject *rl_state_of(MalVm *vm, MalValue self) {
    if (!mal_value_is_object(self)) return nullptr;
    MalPropertyLookup found = mal_object_get_own(mal_value_to_object(self),
        mal_key_from_value(mal_node_registered_symbol(vm, RL_STATE_KEY)));
    if (!found.present || !mal_value_is_native_function_object(found.desc.value)) return nullptr;
    return mal_value_to_native_function_object(found.desc.value);
}

static MalNativeFunctionObject *rl_receiver_state(MalVm *vm, MalValue self) {
    MalNativeFunctionObject *state = rl_state_of(vm, self);
    if (state == nullptr) {
        mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Value of \"this\" must be of type Interface", "ERR_INVALID_THIS");
    }
    return state;
}

static MalValue rl_slot(MalNativeFunctionObject *state, i32 index) {
    return mal_native_function_object_get_slot(state, index);
}

static void rl_store(MalNativeFunctionObject *state, i32 index, MalValue value) {
    mal_native_function_object_set_slot(state, index, value);
}

static u32 rl_queue_head(MalNativeFunctionObject *state) {
    return (u32) mal_value_to_i32(rl_slot(state, RL_QUEUE_HEAD));
}

static u32 rl_queued(MalNativeFunctionObject *state) {
    return mal_array_object_length(mal_value_to_array_object(rl_slot(state, RL_QUEUE))) - rl_queue_head(state);
}

static void rl_enqueue(MalNativeFunctionObject *state, MalValue line) {
    MalArrayObject *queue = mal_value_to_array_object(rl_slot(state, RL_QUEUE));
    mal_array_object_store(queue, mal_key_index(mal_array_object_length(queue)), line);
}

/* Takes the oldest queued line. The queue empties once its head passes the end, so
 * each line is moved once instead of shifting the rest. */
static MalValue rl_dequeue(MalNativeFunctionObject *state) {
    MalArrayObject *queue = mal_value_to_array_object(rl_slot(state, RL_QUEUE));
    u32 head = rl_queue_head(state);
    MalValue line = mal_value_new_undefined();
    mal_array_object_dense_get(queue, head, &line);
    if (head + 1 == mal_array_object_length(queue)) {
        mal_array_object_set_length(queue, 0);
        head = 0;
    } else {
        mal_array_object_store(queue, mal_key_index(head++), mal_value_new_undefined());
        // A consumer that never catches up with the input never truncates the queue.
        if (head > 1024 && mal_array_object_is_dense(queue) && mal_array_object_dense_splice(queue, 0, head, nullptr, 0)) {
            head = 0;
        }
    }
    rl_store(state, RL_QUEUE_HEAD, mal_value_from_i32((i32) head));
    return line;
}

static bool rl_flag(MalVm *vm, MalValue self, const char *name) {
    return mal_value_is_truthy(rl_get(vm, self, name));
}

static void rl_write_output(MalVm *vm, MalNativeFunctionObject *state, MalValue text) {
    MalValue output = rl_slot(state, RL_OUTPUT);
    if (mal_value_is_nil(output)) return;
    MalValue roots[] = {output, text};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    rl_call_method(vm, roots[0], "write", &roots[1], 1);
    mal_gc_unroot(&root);
}

static MalValue rl_pause(MalVm *vm, MalValue self, MalNativeFunctionObject *state) {
    if (rl_flag(vm, self, "paused")) return self;
    rl_call_method(vm, rl_slot(state, RL_INPUT), "pause", nullptr, 0);
    rl_set(vm, self, "paused", mal_value_new_boolean(true));
    rl_emit(vm, self, "pause", nullptr);
    return self;
}

static MalValue rl_resume(MalVm *vm, MalValue self, MalNativeFunctionObject *state) {
    if (!rl_flag(vm, self, "paused")) return self;
    rl_call_method(vm, rl_slot(state, RL_INPUT), "resume", nullptr, 0);
    rl_set(vm, self, "paused", mal_value_new_boolean(false));
    rl_emit(vm, self, "resume", nullptr);
    return self;
}

/*
 * events.on's `{ done, value }` literal, which orders its keys unlike
 * CreateIterResultObject. It shares the Web Streams read result's shape, which promise
 * resolution knows has no `then` of its own.
 */
static MalValue rl_iter_result(MalVm *vm, MalValue value, bool done) {
    if (vm->read_result_shape == nullptr) {
        MalRootSpan root;
        mal_gc_root(&root, &value, 1);
        MalString *keys[2] = {
            mal_intrinsic_hot_ascii(vm, MAL_HOT_KEY_DONE),
            mal_intrinsic_hot_ascii(vm, MAL_HOT_KEY_VALUE),
        };
        vm->read_result_shape = mal_shape_from_string_keys(&vm->heap, keys, 2);
        mal_gc_unroot(&root);
    }
    MalValue values[2] = {mal_value_new_boolean(done), value};
    MalObject *prototype = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]);
    // Allocation cannot collect before the local value pair is copied into the cell.
    return mal_value_from_object(mal_object_new_shaped(&vm->heap, prototype, vm->read_result_shape, values, 2));
}

static void rl_iterator_settle(MalVm *vm, MalValue promise, MalValue value, bool done) {
    MalValue roots[] = {promise, value};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[1] = rl_iter_result(vm, roots[1], done);
    mal_promise_settle_direct(vm, roots[0], vm->intrinsics[MAL_INTRINSIC_PROMISE_CONSTRUCTOR], false, roots[1]);
    mal_gc_unroot(&root);
}

static bool rl_iter_has(MalNativeFunctionObject *state, i32 flag) {
    return (mal_value_to_i32(rl_slot(state, RL_ITER_FLAGS)) & flag) != 0;
}

static void rl_iter_flag(MalNativeFunctionObject *state, i32 flag, bool on) {
    i32 flags = mal_value_to_i32(rl_slot(state, RL_ITER_FLAGS));
    rl_store(state, RL_ITER_FLAGS, mal_value_from_i32(on ? flags | flag : flags & ~flag));
}

/* eventHandler: a waiting next() takes the line, else it queues, and past the
 * high-water mark the iterator pauses the interface until its queue drains. */
static void rl_iterator_push(MalVm *vm, MalNativeFunctionObject *state, MalValue line) {
    MalValue waiting = rl_slot(state, RL_WAITING);
    if (mal_value_is_promise_object(waiting)) {
        rl_store(state, RL_WAITING, mal_value_new_undefined());
        rl_iterator_settle(vm, waiting, line, false);
        return;
    }
    rl_enqueue(state, line);
    if (!rl_iter_has(state, RL_ITER_PAUSED) && rl_queued(state) > RL_ITERATOR_HIGH_WATER) {
        rl_iter_flag(state, RL_ITER_PAUSED, true);
        rl_call_method(vm, rl_slot(state, RL_SELF), "pause", nullptr, 0);
    }
}

/* closeHandler, for 'close', an 'error' or return(): the iterator stops listening and a
 * waiting next() sees the end. Queued lines stay readable, and the interface stays
 * open and as paused as it is. */
static void rl_iterator_finish(MalVm *vm, MalNativeFunctionObject *state) {
    MalValue roots[] = {rl_slot(state, RL_SELF), rl_slot(state, RL_WAITING), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (rl_iter_has(state, RL_ITER_LISTENING)) {
        rl_iter_flag(state, RL_ITER_LISTENING, false);
        MalValue args[] = {rl_ascii(vm, "error"), rl_slot(state, RL_ITER_ERROR_LISTENER)};
        roots[2] = args[0];
        rl_call_method(vm, roots[0], "removeListener", args, 2);
    }
    rl_iter_flag(state, RL_ITER_FINISHED, true);
    rl_iter_flag(state, RL_ITER_PAUSED, false);
    if (mal_value_is_promise_object(roots[1])) {
        rl_store(state, RL_WAITING, mal_value_new_undefined());
        rl_iterator_settle(vm, roots[1], mal_value_new_undefined(), true);
    }
    mal_gc_unroot(&root);
}

/* lib/internal/readline/interface.js [kOnLine]: a pending question takes the line. */
static void rl_on_line(MalVm *vm, MalNativeFunctionObject *state, MalValue line) {
    MalValue roots[] = {rl_slot(state, RL_SELF), line, rl_slot(state, RL_QUESTION)};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (!mal_value_is_undefined(roots[2])) {
        rl_store(state, RL_QUESTION, mal_value_new_undefined());
        rl_store(state, RL_PROMPT, rl_slot(state, RL_OLD_PROMPT));
        if (mal_value_is_promise_object(roots[2])) {
            mal_promise_settle_direct(vm, roots[2], vm->intrinsics[MAL_INTRINSIC_PROMISE_CONSTRUCTOR], false, roots[1]);
        } else {
            MalCompletion completion = mal_vm_call_value(vm, roots[2], mal_value_new_undefined(), &roots[1], 1);
            if (completion.kind == MAL_COMPLETION_THROW) vm->completion = completion;
        }
    } else {
        rl_emit(vm, roots[0], "line", &roots[1]);
    }
    mal_gc_unroot(&root);
}

/* The async iterator sees every line the 'line' event would. */
static void rl_deliver(MalVm *vm, MalNativeFunctionObject *state, MalValue line) {
    bool question = !mal_value_is_undefined(rl_slot(state, RL_QUESTION));
    rl_on_line(vm, state, line);
    if (question || vm->completion.kind == MAL_COMPLETION_THROW || !rl_iter_has(state, RL_ITER_LISTENING)) return;
    rl_iterator_push(vm, state, line);
}

/*
 * The index of the first \r\n, \n or lone \r at or after `from`, and its width, or the
 * string's length. Flattens a rope, so root the string first.
 */
static usize rl_find_line_ending(MalString *string, usize from, usize *width) {
    MalStringSegment segment = mal_string_flat_segment(string);
    usize index = from;
    if (segment.latin1) {
        const u8 *units = segment.latin1_units;
        const u8 *newline = memchr(units + from, '\n', segment.length - from);
        usize end = newline != nullptr ? (usize) (newline - units) : segment.length;
        const u8 *carriage = memchr(units + from, '\r', end - from);
        index = carriage != nullptr ? (usize) (carriage - units) : end;
    } else {
        const c16 *units = segment.utf16_units;
        while (index < segment.length && units[index] != '\n' && units[index] != '\r') index++;
    }
    if (index < segment.length) {
        c16 next = index + 1 < segment.length
            ? segment.latin1 ? segment.latin1_units[index + 1] : segment.utf16_units[index + 1] : 0;
        bool crlf = (segment.latin1 ? segment.latin1_units[index] : segment.utf16_units[index]) == '\r'
            && next == '\n';
        *width = crlf ? 2 : 1;
    }
    return index;
}

/* Cons strings need two non-empty sides. */
static bool rl_concat(MalVm *vm, MalString *left, MalString *right, MalString **out) {
    if (mal_string_length(left) == 0) {
        *out = right;
        return true;
    }
    if (mal_string_length(right) == 0) {
        *out = left;
        return true;
    }
    if (mal_string_append_checked(&vm->heap, left, right, out)) return true;
    mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Invalid string length");
    return false;
}

/* [kNormalWrite]: split on \r\n, \n and a lone \r, keeping the unterminated tail. */
static void rl_normal_write(MalVm *vm, MalNativeFunctionObject *state, MalString *chunk) {
    MalValue roots[] = {mal_value_from_string(chunk), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    f64 saw_return = mal_ops_number_as_f64(rl_slot(state, RL_SAW_RETURN_AT));
    MalString *string = chunk;
    if (saw_return != 0) {
        f64 delay = mal_ops_number_as_f64(rl_slot(state, RL_CRLF_DELAY));
        if (rl_now_ms() - saw_return <= delay && mal_string_length(string) > 0
            && mal_string_code_unit_at(string, 0) == '\n') {
            string = mal_string_new_slice(&vm->heap, string, 1, mal_string_length(string) - 1);
            roots[0] = mal_value_from_string(string);
        }
        rl_store(state, RL_SAW_RETURN_AT, mal_value_from_i32(0));
    }
    usize width = 0;
    usize ending = rl_find_line_ending(string, 0, &width);
    MalValue buffer = rl_slot(state, RL_LINE_BUFFER);
    if (ending == mal_string_length(string)) {
        if (mal_string_length(string) > 0) {
            MalString *combined = string;
            if (mal_value_is_string(buffer) && !rl_concat(vm, mal_value_to_string(buffer), string, &combined)) {
                mal_gc_unroot(&root);
                return;
            }
            rl_store(state, RL_LINE_BUFFER, mal_value_from_string(combined));
        }
        mal_gc_unroot(&root);
        return;
    }
    if (mal_value_is_string(buffer)) {
        // The buffered tail holds no line ending, so the first one stays where it was.
        usize carried = mal_string_length(mal_value_to_string(buffer));
        MalString *combined;
        if (!rl_concat(vm, mal_value_to_string(buffer), string, &combined)) {
            mal_gc_unroot(&root);
            return;
        }
        string = combined;
        roots[0] = mal_value_from_string(string);
        rl_store(state, RL_LINE_BUFFER, mal_value_new_undefined());
        ending += carried;
    }
    usize length = mal_string_length(string);
    if (length > 0 && mal_string_code_unit_at(string, length - 1) == '\r') {
        rl_store(state, RL_SAW_RETURN_AT, mal_value_from_f64(rl_now_ms()));
    }
    usize start = 0;
    // Listeners can run JavaScript, so each search takes the string's segment afresh.
    while (ending < length && vm->completion.kind != MAL_COMPLETION_THROW) {
        roots[1] = mal_value_from_string(mal_string_new_slice(&vm->heap, string, start, ending - start));
        start = ending + width;
        rl_deliver(vm, state, roots[1]);
        ending = rl_find_line_ending(string, start, &width);
    }
    rl_store(state, RL_LINE_BUFFER, start < length
        ? mal_value_from_string(mal_string_new_slice(&vm->heap, string, start, length - start))
        : mal_value_from_string(mal_intrinsic_static_ascii(vm, (const byte *) "")));
    mal_gc_unroot(&root);
}

static usize rl_utf8_sequence_length(u8 lead) {
    return lead < 0x80 ? 1 : (lead & 0xe0) == 0xc0 ? 2 : (lead & 0xf0) == 0xe0 ? 3 : (lead & 0xf8) == 0xf0 ? 4 : 1;
}

/* StringDecoder-style UTF-8: an incomplete trailing sequence waits for the next chunk,
 * in slot `carry_slot`. */
static MalString *rl_decode(
    MalVm *vm, MalNativeFunctionObject *state, i32 carry_slot, const byte *bytes, usize length) {
    u32 carry = (u32) mal_value_to_i32(rl_slot(state, carry_slot));
    usize carried = carry >> 24;
    byte joined_storage[256];
    byte *joined = nullptr;
    if (carried > 0) {
        usize total = carried + length;
        joined = total <= sizeof joined_storage ? joined_storage : malloc(total);
        if (joined == nullptr) {
            mal_vm_throw_allocation_error(vm);
            return nullptr;
        }
        for (usize i = 0; i < carried; i++) joined[i] = (byte) (carry >> (8 * (2 - i)));
        memcpy(joined + carried, bytes, length);
        bytes = joined;
        length = total;
    }
    usize keep = 0;
    for (usize back = 1; back <= 3 && back <= length; back++) {
        u8 unit = (u8) bytes[length - back];
        if ((unit & 0xc0) == 0x80) continue;
        if (rl_utf8_sequence_length(unit) > back) keep = back;
        break;
    }
    u32 next_carry = (u32) keep << 24;
    for (usize i = 0; i < keep; i++) next_carry |= (u32) (u8) bytes[length - keep + i] << (8 * (2 - i));
    rl_store(state, carry_slot, mal_value_from_i32((i32) next_carry));
    MalString *string = mal_string_from_utf8(&vm->heap, bytes, length - keep);
    if (joined != nullptr && joined != joined_storage) free(joined);
    if (string == nullptr) mal_vm_throw_allocation_error(vm);
    return string;
}

/* A 'data' chunk as text: a string as is, bytes through rl_decode. Null for anything else
 * or after a throw. */
static MalString *rl_chunk_text(MalVm *vm, MalNativeFunctionObject *state, i32 carry_slot, MalValue chunk) {
    if (mal_value_is_string(chunk)) return mal_value_to_string(chunk);
    MalBufferSourceSpan span;
    if (mal_buffer_source_span(chunk, &span) != MAL_BUFFER_SOURCE_SPAN_OK) return nullptr;
    byte *copy = nullptr;
    const byte *bytes = span.data;
    if (span.shared && span.length > 0) {
        copy = malloc(span.length);
        if (copy == nullptr) {
            mal_vm_throw_allocation_error(vm);
            return nullptr;
        }
        mal_buffer_source_span_read(&span, 0, copy, span.length);
        bytes = copy;
    }
    MalRootSpan root;
    mal_gc_root(&root, &chunk, 1);
    MalString *string = rl_decode(vm, state, carry_slot, bytes, span.length);
    free(copy);
    mal_gc_unroot(&root);
    return string;
}

static MalValue rl_on_data(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver, (void) new_target;
    MalNativeFunctionObject *state = mal_value_to_native_function_object(
        mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0));
    MalString *string = rl_chunk_text(vm, state, RL_CARRY, argc > 0 ? args[0] : mal_value_new_undefined());
    if (string != nullptr) rl_normal_write(vm, state, string);
    return mal_value_new_undefined();
}

static void rl_close(MalVm *vm, MalValue self, MalNativeFunctionObject *state) {
    if (rl_flag(vm, self, "closed")) return;
    rl_pause(vm, self, state);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return;
    MalValue roots[] = {self, rl_slot(state, RL_INPUT), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    rl_set(vm, self, "closed", mal_value_new_boolean(true));
    rl_emit(vm, self, "close", nullptr);
    if (!mal_value_is_nil(roots[1])) {
        static const struct {
            const char *event;
            i32 slot;
        } listeners[] = {{"data", RL_DATA_LISTENER}, {"error", RL_ERROR_LISTENER}, {"end", RL_END_LISTENER}};
        for (usize i = 0; i < countof(listeners) && vm->completion.kind != MAL_COMPLETION_THROW; i++) {
            roots[2] = rl_ascii(vm, listeners[i].event);
            MalValue args[] = {roots[2], rl_slot(state, listeners[i].slot)};
            rl_call_method(vm, roots[1], "removeListener", args, 2);
        }
    }
    if (vm->completion.kind != MAL_COMPLETION_THROW && rl_iter_has(state, RL_ITER_LISTENING)) {
        rl_iterator_finish(vm, state);
    }
    mal_gc_unroot(&root);
}

static MalValue rl_on_end(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver, (void) args, (void) argc, (void) new_target;
    MalNativeFunctionObject *state = mal_value_to_native_function_object(
        mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0));
    MalValue roots[] = {rl_slot(state, RL_SELF), rl_slot(state, RL_LINE_BUFFER)};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    u32 carry = (u32) mal_value_to_i32(rl_slot(state, RL_CARRY));
    if ((carry >> 24) > 0) {
        // A truncated final sequence decodes to U+FFFD, as StringDecoder.end() does.
        rl_store(state, RL_CARRY, mal_value_from_i32(0));
        MalString *tail;
        MalString *replacement = mal_string_from_utf8(&vm->heap, (const byte *) "\xef\xbf\xbd", 3);
        if (replacement != nullptr) {
            if (!mal_value_is_string(roots[1]) || !rl_concat(vm, mal_value_to_string(roots[1]), replacement, &tail)) {
                tail = replacement;
            }
            roots[1] = mal_value_from_string(tail);
        }
    }
    if (mal_value_is_string(roots[1]) && mal_string_length(mal_value_to_string(roots[1])) > 0) {
        rl_store(state, RL_LINE_BUFFER, mal_value_new_undefined());
        rl_emit(vm, roots[0], "line", &roots[1]);
        if (rl_iter_has(state, RL_ITER_LISTENING) && vm->completion.kind != MAL_COMPLETION_THROW) {
            rl_iterator_push(vm, state, roots[1]);
        }
    }
    if (vm->completion.kind != MAL_COMPLETION_THROW) rl_close(vm, roots[0], state);
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

// The input's 'error' becomes the interface's.
static MalValue rl_on_input_error(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver, (void) new_target;
    MalNativeFunctionObject *state = mal_value_to_native_function_object(
        mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0));
    MalValue error = argc > 0 ? args[0] : mal_value_new_undefined();
    rl_emit(vm, rl_slot(state, RL_SELF), "error", &error);
    return mal_value_new_undefined();
}

static MalValue rl_new_listener(MalVm *vm, MalValue state, MalNativeFunctionCallback callback) {
    return mal_value_from_native_function_object(mal_native_function_object_new_with_slots_arity(
        &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_ascii(vm, (const byte *) ""), 1, callback, &state, 1));
}

/* InterfaceConstructor(input, output, completer, terminal) or ({ input, ... }). */
static MalValue rl_construct(MalVm *vm, MalValue prototype, const MalValue *args, i32 argc) {
    enum { SELF, INPUT, OUTPUT, OPTIONS, STATE, TEMP, PROMPT, ROOT_COUNT };
    MalValue roots[ROOT_COUNT];
    for (usize i = 0; i < countof(roots); i++) roots[i] = mal_value_new_undefined();
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[INPUT] = argc > 0 ? args[0] : mal_value_new_undefined();
    roots[OUTPUT] = argc > 1 ? args[1] : mal_value_new_undefined();
    MalValue completer = argc > 2 ? args[2] : mal_value_new_undefined();
    MalValue terminal = argc > 3 ? args[3] : mal_value_new_undefined();
    f64 crlf_delay = RL_MIN_CRLF_DELAY;
    f64 escape_code_timeout = RL_ESCAPE_CODE_TIMEOUT;
    roots[PROMPT] = rl_ascii(vm, "> ");
    MalValue nested_input = rl_get(vm, roots[INPUT], "input");
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto failed;
    if (!mal_value_is_nil(nested_input)) {
        roots[OPTIONS] = roots[INPUT];
        roots[INPUT] = nested_input;
        roots[OUTPUT] = rl_get(vm, roots[OPTIONS], "output");
        completer = rl_get(vm, roots[OPTIONS], "completer");
        terminal = rl_get(vm, roots[OPTIONS], "terminal");
        roots[TEMP] = rl_get(vm, roots[OPTIONS], "prompt");
        if (!mal_value_is_undefined(roots[TEMP])) roots[PROMPT] = roots[TEMP];
        roots[TEMP] = rl_get(vm, roots[OPTIONS], "crlfDelay");
        if (mal_ops_is_number(roots[TEMP]) && mal_ops_number_as_f64(roots[TEMP]) > RL_MIN_CRLF_DELAY) {
            crlf_delay = mal_ops_number_as_f64(roots[TEMP]);
        }
        if (vm->completion.kind == MAL_COMPLETION_THROW) goto failed;
        roots[TEMP] = rl_get(vm, roots[OPTIONS], "escapeCodeTimeout");
        if (vm->completion.kind == MAL_COMPLETION_THROW) goto failed;
        if (!mal_value_is_undefined(roots[TEMP])) {
            if (!mal_ops_is_number(roots[TEMP]) || !isfinite(mal_ops_number_as_f64(roots[TEMP]))) {
                // Node reports the default it keeps, not the rejected value.
                mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                    "The property 'input.escapeCodeTimeout' is invalid. Received 500",
                    "ERR_INVALID_ARG_VALUE");
                goto failed;
            }
            escape_code_timeout = mal_ops_number_as_f64(roots[TEMP]);
        }
    }
    if (!mal_value_is_undefined(completer) && !mal_value_is_callable(completer)) {
        mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "The argument 'completer' is invalid. Received a non-function value", "ERR_INVALID_ARG_VALUE");
        goto failed;
    }
    if (mal_value_is_undefined(terminal) && !mal_value_is_nil(roots[OUTPUT])) {
        terminal = mal_value_new_boolean(rl_flag(vm, roots[OUTPUT], "isTTY"));
    }
    roots[SELF] = mal_value_from_object(mal_object_new(&vm->heap, mal_value_to_object(prototype)));
    MalCompletion init = mal_vm_call_value(vm, vm->intrinsics[MAL_INTRINSIC_NODE_EVENT_EMITTER_CONSTRUCTOR],
        roots[SELF], nullptr, 0);
    if (init.kind == MAL_COMPLETION_THROW) {
        vm->completion = init;
        goto failed;
    }
    MalValue slots[RL_SLOTS];
    for (usize i = 0; i < countof(slots); i++) slots[i] = mal_value_new_undefined();
    slots[RL_SELF] = roots[SELF];
    slots[RL_INPUT] = roots[INPUT];
    slots[RL_OUTPUT] = roots[OUTPUT];
    slots[RL_SAW_RETURN_AT] = mal_value_from_i32(0);
    slots[RL_CARRY] = mal_value_from_i32(0);
    slots[RL_QUEUE_HEAD] = mal_value_from_i32(0);
    slots[RL_PROMPT] = roots[PROMPT];
    slots[RL_CRLF_DELAY] = mal_value_from_f64(crlf_delay);
    slots[RL_ITER_FLAGS] = mal_value_from_i32(0);
    roots[STATE] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots_arity(
        &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_ascii(vm, (const byte *) ""), 0, rl_on_data, slots, RL_SLOTS));
    MalNativeFunctionObject *state = mal_value_to_native_function_object(roots[STATE]);
    rl_store(state, RL_QUEUE, mal_value_from_array_object(mal_intrinsic_new_dense_array(vm, 0)));
    MalPropertyDesc state_desc = mal_intrinsic_data_desc(roots[STATE], MAL_PROPERTY_NONE);
    mal_object_define_own(mal_value_to_object(roots[SELF]),
        mal_key_from_value(mal_node_registered_symbol(vm, RL_STATE_KEY)), &state_desc);
    rl_set(vm, roots[SELF], "terminal", mal_value_new_boolean(mal_value_is_truthy(terminal)));
    rl_set(vm, roots[SELF], "line", rl_ascii(vm, ""));
    rl_set(vm, roots[SELF], "cursor", mal_value_from_i32(0));
    rl_set(vm, roots[SELF], "history", mal_value_from_array_object(mal_intrinsic_new_dense_array(vm, 0)));
    rl_set(vm, roots[SELF], "historySize", mal_value_from_i32(30));
    rl_set(vm, roots[SELF], "crlfDelay", mal_value_from_f64(crlf_delay));
    rl_set(vm, roots[SELF], "escapeCodeTimeout", mal_value_from_f64(escape_code_timeout));
    rl_set(vm, roots[SELF], "completer", completer);
    rl_set(vm, roots[SELF], "input", roots[INPUT]);
    rl_set(vm, roots[SELF], "output", roots[OUTPUT]);
    rl_set(vm, roots[SELF], "paused", mal_value_new_boolean(false));
    if (!mal_value_is_nil(roots[INPUT])) {
        roots[TEMP] = rl_new_listener(vm, roots[STATE], rl_on_input_error);
        rl_store(state, RL_ERROR_LISTENER, roots[TEMP]);
        MalValue error_args[] = {rl_ascii(vm, "error"), roots[TEMP]};
        rl_call_method(vm, roots[INPUT], "on", error_args, 2);
        roots[TEMP] = rl_new_listener(vm, roots[STATE], rl_on_data);
        rl_store(state, RL_DATA_LISTENER, roots[TEMP]);
        MalValue data_args[] = {rl_ascii(vm, "data"), roots[TEMP]};
        rl_call_method(vm, roots[INPUT], "on", data_args, 2);
        roots[TEMP] = rl_new_listener(vm, roots[STATE], rl_on_end);
        rl_store(state, RL_END_LISTENER, roots[TEMP]);
        MalValue end_args[] = {rl_ascii(vm, "end"), roots[TEMP]};
        rl_call_method(vm, roots[INPUT], "on", end_args, 2);
        rl_call_method(vm, roots[INPUT], "resume", nullptr, 0);
        if (vm->completion.kind == MAL_COMPLETION_THROW) goto failed;
    }
    MalValue result = roots[SELF];
    mal_gc_unroot(&root);
    return result;
failed:
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static MalValue rl_interface_prototype(MalVm *vm, bool promises);

// The constructor's slot holds its own prototype, the fallback for a new.target without one.
static MalValue rl_interface_constructor(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver;
    MalValue target = mal_value_is_undefined(new_target) ? callee : new_target;
    MalValue prototype = mal_vm_function_prototype(vm, target);
    if (!mal_value_is_object(prototype)) {
        prototype = mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0);
    }
    return rl_construct(vm, prototype, args, argc);
}

static MalValue rl_create_interface(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver, (void) new_target;
    bool promises = mal_value_is_truthy(mal_native_function_object_get_slot(
        mal_value_to_native_function_object(callee), 0));
    return rl_construct(vm, rl_interface_prototype(vm, promises), args, argc);
}

static MalValue rl_method_pause(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args, (void) argc, (void) nt, (void) callee;
    MalNativeFunctionObject *state = rl_receiver_state(vm, self);
    return state == nullptr ? mal_value_new_undefined() : rl_pause(vm, self, state);
}

static MalValue rl_method_resume(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args, (void) argc, (void) nt, (void) callee;
    MalNativeFunctionObject *state = rl_receiver_state(vm, self);
    return state == nullptr ? mal_value_new_undefined() : rl_resume(vm, self, state);
}

static MalValue rl_method_close(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args, (void) argc, (void) nt, (void) callee;
    MalNativeFunctionObject *state = rl_receiver_state(vm, self);
    if (state != nullptr) rl_close(vm, self, state);
    return mal_value_new_undefined();
}

static MalValue rl_method_set_prompt(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) nt, (void) callee;
    MalNativeFunctionObject *state = rl_receiver_state(vm, self);
    if (state != nullptr) rl_store(state, RL_PROMPT, argc > 0 ? args[0] : mal_value_new_undefined());
    return mal_value_new_undefined();
}

static MalValue rl_method_get_prompt(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args, (void) argc, (void) nt, (void) callee;
    MalNativeFunctionObject *state = rl_receiver_state(vm, self);
    return state == nullptr ? mal_value_new_undefined() : rl_slot(state, RL_PROMPT);
}

static MalValue rl_method_prompt(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args, (void) argc, (void) nt, (void) callee;
    MalNativeFunctionObject *state = rl_receiver_state(vm, self);
    if (state == nullptr) return mal_value_new_undefined();
    if (rl_flag(vm, self, "closed")) {
        mal_node_throw_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "readline was closed", "ERR_USE_AFTER_CLOSE");
        return mal_value_new_undefined();
    }
    rl_resume(vm, self, state);
    if (vm->completion.kind != MAL_COMPLETION_THROW) rl_write_output(vm, state, rl_slot(state, RL_PROMPT));
    return mal_value_new_undefined();
}

static MalValue rl_method_write(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) nt, (void) callee;
    MalNativeFunctionObject *state = rl_receiver_state(vm, self);
    if (state == nullptr) return mal_value_new_undefined();
    if (rl_flag(vm, self, "closed")) {
        mal_node_throw_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "readline was closed", "ERR_USE_AFTER_CLOSE");
        return mal_value_new_undefined();
    }
    rl_resume(vm, self, state);
    MalValue data = argc > 0 ? args[0] : mal_value_new_undefined();
    if (vm->completion.kind == MAL_COMPLETION_THROW || mal_value_is_undefined(data)) return mal_value_new_undefined();
    MalValue callee_args[] = {data};
    MalValue listener = rl_slot(state, RL_DATA_LISTENER);
    if (mal_value_is_callable(listener)) mal_vm_call_value(vm, listener, mal_value_new_undefined(), callee_args, 1);
    return mal_value_new_undefined();
}

/* readline's question(query[, options], cb) and readline/promises' question(query[, options]). */
static MalValue rl_method_question(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) nt;
    bool promises = mal_value_is_truthy(mal_native_function_object_get_slot(
        mal_value_to_native_function_object(callee), 0));
    MalNativeFunctionObject *state = rl_receiver_state(vm, self);
    if (state == nullptr) return mal_value_new_undefined();
    MalValue roots[] = {argc > 0 ? args[0] : mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue result = mal_value_new_undefined();
    if (promises) {
        MalValue resolve, reject;
        mal_promise_new_direct_capability(vm, &roots[1], &resolve, &reject);
        result = roots[1];
    } else {
        roots[1] = argc > 2 ? args[2] : argc > 1 ? args[1] : mal_value_new_undefined();
    }
    if (rl_flag(vm, self, "closed")) {
        mal_node_throw_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "readline was closed", "ERR_USE_AFTER_CLOSE");
        if (promises) {
            roots[2] = vm->completion.value;
            vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
            mal_promise_settle_direct(vm, roots[1], vm->intrinsics[MAL_INTRINSIC_PROMISE_CONSTRUCTOR], true, roots[2]);
        }
        mal_gc_unroot(&root);
        return result;
    }
    if (!promises && !mal_value_is_callable(roots[1])) {
        mal_gc_unroot(&root);
        return mal_value_new_undefined();
    }
    if (mal_value_is_undefined(rl_slot(state, RL_QUESTION))) {
        rl_store(state, RL_OLD_PROMPT, rl_slot(state, RL_PROMPT));
        rl_store(state, RL_PROMPT, roots[0]);
        rl_store(state, RL_QUESTION, roots[1]);
    }
    rl_resume(vm, self, state);
    if (vm->completion.kind != MAL_COMPLETION_THROW) rl_write_output(vm, state, rl_slot(state, RL_PROMPT));
    mal_gc_unroot(&root);
    return result;
}

static MalNativeFunctionObject *rl_iterator_state(MalValue callee) {
    return mal_value_to_native_function_object(
        mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0));
}

static MalValue rl_iterator_next(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self, (void) args, (void) argc, (void) nt;
    MalNativeFunctionObject *state = rl_iterator_state(callee);
    MalValue roots[] = {mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue resolve, reject;
    mal_promise_new_direct_capability(vm, &roots[0], &resolve, &reject);
    if (rl_queued(state) > 0) {
        roots[1] = rl_dequeue(state);
        if (rl_iter_has(state, RL_ITER_PAUSED) && rl_queued(state) == 0) {
            rl_iter_flag(state, RL_ITER_PAUSED, false);
            rl_call_method(vm, rl_slot(state, RL_SELF), "resume", nullptr, 0);
        }
        if (vm->completion.kind != MAL_COMPLETION_THROW) rl_iterator_settle(vm, roots[0], roots[1], false);
    } else if (mal_value_is_truthy(roots[1] = rl_slot(state, RL_ITER_ERROR))) {
        // Only the first next() after an 'error' rejects.
        rl_store(state, RL_ITER_ERROR, mal_value_new_undefined());
        mal_promise_settle_direct(vm, roots[0], vm->intrinsics[MAL_INTRINSIC_PROMISE_CONSTRUCTOR], true, roots[1]);
    } else if (rl_iter_has(state, RL_ITER_FINISHED)) {
        rl_iterator_settle(vm, roots[0], mal_value_new_undefined(), true);
    } else {
        rl_store(state, RL_WAITING, roots[0]);
    }
    mal_gc_unroot(&root);
    return vm->completion.kind == MAL_COMPLETION_THROW ? mal_value_new_undefined() : roots[0];
}

// return() ends the iteration without closing the interface.
static MalValue rl_iterator_return(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self, (void) args, (void) argc, (void) nt;
    MalNativeFunctionObject *state = rl_iterator_state(callee);
    MalValue result = mal_value_new_undefined();
    MalRootSpan root;
    mal_gc_root(&root, &result, 1);
    rl_iterator_finish(vm, state);
    if (vm->completion.kind != MAL_COMPLETION_THROW) {
        MalValue resolve, reject;
        mal_promise_new_direct_capability(vm, &result, &resolve, &reject);
        rl_iterator_settle(vm, result, mal_value_new_undefined(), true);
    }
    mal_gc_unroot(&root);
    return result;
}

/* errorHandler: a waiting next() rejects, else the next one does, and the iteration ends.
 * Also the iterator's 'error' listener on the interface. */
static void rl_iterator_error(MalVm *vm, MalNativeFunctionObject *state, MalValue error) {
    MalValue roots[] = {error, rl_slot(state, RL_WAITING)};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (mal_value_is_promise_object(roots[1])) {
        rl_store(state, RL_WAITING, mal_value_new_undefined());
        mal_promise_settle_direct(vm, roots[1], vm->intrinsics[MAL_INTRINSIC_PROMISE_CONSTRUCTOR], true, roots[0]);
    } else {
        rl_store(state, RL_ITER_ERROR, roots[0]);
    }
    rl_iterator_finish(vm, state);
    mal_gc_unroot(&root);
}

static MalValue rl_iterator_on_error(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self, (void) nt;
    rl_iterator_error(vm, rl_iterator_state(callee), argc > 0 ? args[0] : mal_value_new_undefined());
    return mal_value_new_undefined();
}

// throw(error) takes only an Error, and returns nothing, as events.on's does.
static MalValue rl_iterator_throw(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self, (void) nt;
    MalValue error = argc > 0 ? args[0] : mal_value_new_undefined();
    if (!mal_value_is_truthy(error)
        || !mal_vm_ordinary_has_instance(vm, vm->intrinsics[MAL_INTRINSIC_ERROR_CONSTRUCTOR], error)) {
        if (vm->completion.kind != MAL_COMPLETION_THROW) {
            mal_node_throw_invalid_arg_type(vm, "EventEmitter.AsyncIterator", "an instance of Error", error);
        }
        return mal_value_new_undefined();
    }
    rl_iterator_error(vm, rl_iterator_state(callee), error);
    return mal_value_new_undefined();
}

// Every call returns the one iterator, which hears lines from its first call on.
static MalValue rl_method_async_iterator(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args, (void) argc, (void) nt, (void) callee;
    MalNativeFunctionObject *state = rl_receiver_state(vm, self);
    if (state == nullptr) return mal_value_new_undefined();
    if (!mal_value_is_undefined(rl_slot(state, RL_ITERATOR))) return rl_slot(state, RL_ITERATOR);
    MalValue roots[] = {mal_value_from_native_function_object(state), mal_value_from_object(mal_object_new(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ASYNC_ITERATOR_PROTOTYPE]))), mal_value_new_undefined(),
        mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    static const struct {
        const char *name;
        MalNativeFunctionCallback callback;
    } methods[] = {{"next", rl_iterator_next}, {"return", rl_iterator_return}, {"throw", rl_iterator_throw}};
    for (usize i = 0; i < countof(methods); i++) {
        roots[2] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots_arity(
            &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_ascii(vm, (const byte *) methods[i].name), i == 2 ? 1 : 0, methods[i].callback,
            &roots[0], 1));
        mal_intrinsic_define_data(vm, mal_value_to_object(roots[1]), (const byte *) methods[i].name, roots[2],
            MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE);
    }
    roots[2] = rl_new_listener(vm, roots[0], rl_iterator_on_error);
    rl_store(state, RL_ITER_ERROR_LISTENER, roots[2]);
    rl_store(state, RL_ITERATOR, roots[1]);
    rl_iter_flag(state, RL_ITER_LISTENING, true);
    roots[3] = rl_ascii(vm, "error");
    MalValue listen[] = {roots[3], roots[2]};
    rl_call_method(vm, self, "on", listen, 2);
    mal_gc_unroot(&root);
    return vm->completion.kind == MAL_COMPLETION_THROW ? mal_value_new_undefined() : roots[1];
}

static MalValue rl_method_get_cursor_pos(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args, (void) argc, (void) nt, (void) callee;
    if (rl_receiver_state(vm, self) == nullptr) return mal_value_new_undefined();
    MalValue result = mal_value_from_object(mal_intrinsic_new_object(vm));
    MalRootSpan root;
    mal_gc_root(&root, &result, 1);
    rl_set(vm, result, "rows", mal_value_from_i32(0));
    rl_set(vm, result, "cols", rl_get(vm, self, "cursor"));
    mal_gc_unroot(&root);
    return result;
}

static void rl_define(MalVm *vm, MalObject *target, const char *name, i32 length,
    MalNativeFunctionCallback callback, bool flag, u32 flags) {
    MalValue slot = mal_value_new_boolean(flag);
    MalValue function = mal_value_from_native_function_object(mal_native_function_object_new_with_slots_arity(
        &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_ascii(vm, (const byte *) name), length, callback, &slot, 1));
    MalRootSpan root;
    mal_gc_root(&root, &function, 1);
    mal_intrinsic_define_data(vm, target, (const byte *) name, function, flags);
    mal_gc_unroot(&root);
}

/* An Interface constructor for `prototype`, inheriting statics from `parent`. */
static MalValue rl_new_interface(MalVm *vm, i32 length, MalValue prototype, MalValue parent) {
    MalNativeFunctionObject *constructor = mal_native_function_object_new_with_slots_arity(&vm->heap,
        mal_value_to_object(parent), mal_intrinsic_ascii(vm, (const byte *) "Interface"), length,
        rl_interface_constructor, &prototype, 1);
    mal_native_function_object_set_constructor(constructor);
    mal_native_function_object_set_handles_new_target_prototype(constructor);
    MalValue result = mal_value_from_native_function_object(constructor);
    MalRootSpan root;
    mal_gc_root(&root, &result, 1);
    mal_intrinsic_define_data(vm, (MalObject *) constructor, (const byte *) "prototype", prototype,
        MAL_PROPERTY_NONE);
    mal_intrinsic_define_data(vm, mal_value_to_object(prototype), (const byte *) "constructor", result,
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    mal_gc_unroot(&root);
    return result;
}

static void rl_export_base_interface(MalVm *vm, MalObject *module) {
    mal_host_install_node_events(vm, nullptr, 0, nullptr);
    MalValue roots[] = {mal_value_from_object(mal_object_new(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_NODE_EVENT_EMITTER_PROTOTYPE]))),
        mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalObject *prototype = mal_value_to_object(roots[0]);
    rl_define(vm, prototype, "setPrompt", 1, rl_method_set_prompt, false, RL_HIDDEN);
    rl_define(vm, prototype, "getPrompt", 0, rl_method_get_prompt, false, RL_HIDDEN);
    rl_define(vm, prototype, "prompt", 1, rl_method_prompt, false, RL_HIDDEN);
    rl_define(vm, prototype, "close", 0, rl_method_close, false, RL_HIDDEN);
    rl_define(vm, prototype, "pause", 0, rl_method_pause, false, RL_HIDDEN);
    rl_define(vm, prototype, "resume", 0, rl_method_resume, false, RL_HIDDEN);
    rl_define(vm, prototype, "write", 2, rl_method_write, false, RL_HIDDEN);
    rl_define(vm, prototype, "getCursorPos", 0, rl_method_get_cursor_pos, false, RL_HIDDEN);
    roots[1] = mal_value_from_native_function_object(mal_native_function_object_new_arity(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_ascii(vm, (const byte *) "[Symbol.asyncIterator]"), 0, rl_method_async_iterator));
    MalPropertyDesc iterator_desc = mal_intrinsic_data_desc(roots[1], MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    mal_object_define_own(prototype, mal_intrinsic_symbol_key(vm, MAL_INTRINSIC_SYMBOL_ASYNC_ITERATOR), &iterator_desc);
    roots[1] = rl_new_interface(vm, 4, roots[0], vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]);
    mal_intrinsic_define_data(vm, module, (const byte *) "Interface", roots[1], MAL_PROPERTY_NONE);
    mal_gc_unroot(&root);
}

MalValue mal_node_readline_interface(MalVm *vm) {
    static const MalNodeExportInstaller exports[] = {rl_export_base_interface};
    mal_node_module_install_selected(vm, RL_BASE_ID, nullptr, 0, exports, countof(exports));
    if (vm->completion.kind == MAL_COMPLETION_THROW) return mal_value_new_undefined();
    return rl_get(vm, mal_node_module_get_cached(vm, RL_BASE_ID), "Interface");
}

/* Builds Interface for readline (false) or readline/promises (true), which add only their
 * question() to the base Interface, cached per module. */
static MalValue rl_build_interface(MalVm *vm, bool promises) {
    MalValue roots[] = {mal_node_readline_interface(vm), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue result = mal_value_new_undefined();
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
    roots[1] = rl_get(vm, roots[0], "prototype");
    roots[1] = mal_value_from_object(mal_object_new(&vm->heap, mal_value_to_object(roots[1])));
    rl_define(vm, mal_value_to_object(roots[1]), "question", promises ? 2 : 3, rl_method_question, promises, RL_HIDDEN);
    result = rl_new_interface(vm, promises ? 0 : 4, roots[1], roots[0]);
done:
    mal_gc_unroot(&root);
    return result;
}

static MalValue rl_interface_prototype(MalVm *vm, bool promises) {
    MalValue module = mal_node_module_get_cached(vm, promises ? "node:readline/promises" : "node:readline");
    MalValue interface = rl_get(vm, module, "Interface");
    return rl_get(vm, interface, "prototype");
}

static void rl_empty_write_done(MalVm *vm, void *data, MalValue callback, bool is_reject) {
    (void) data; (void) is_reject;
    MalValue error = mal_value_new_null();
    mal_vm_call_value(vm, callback, MAL_VALUE_UNDEFINED, &error, 1);
}

static MalValue rl_write_sequence(MalVm *vm, MalValue stream, const char *sequence, MalValue callback) {
    if (!mal_value_is_undefined(callback) && !mal_value_is_callable(callback)) {
        mal_node_throw_invalid_arg_type(vm, "callback", "of type function", callback);
        return mal_value_new_undefined();
    }
    if (mal_value_is_nil(stream) || sequence == nullptr) {
        if (mal_value_is_callable(callback)) {
            mal_vm_enqueue_next_tick_job(vm, rl_empty_write_done, nullptr, callback);
        }
        return mal_value_new_boolean(true);
    }
    MalValue args[] = {rl_ascii(vm, sequence), callback};
    MalRootSpan root;
    mal_gc_root(&root, args, countof(args));
    MalValue result = rl_call_method(vm, stream, "write", args, mal_value_is_undefined(callback) ? 1 : 2);
    mal_gc_unroot(&root);
    return result;
}

MalValue mal_node_readline_clear_line(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self, (void) nt, (void) callee;
    f64 dir = argc > 1 && mal_ops_is_number(args[1]) ? mal_ops_number_as_f64(args[1]) : 0;
    return rl_write_sequence(vm, argc > 0 ? args[0] : mal_value_new_undefined(),
        dir < 0 ? "\x1b[1K" : dir > 0 ? "\x1b[0K" : "\x1b[2K", argc > 2 ? args[2] : mal_value_new_undefined());
}

MalValue mal_node_readline_clear_screen_down(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self, (void) nt, (void) callee;
    return rl_write_sequence(vm, argc > 0 ? args[0] : mal_value_new_undefined(), "\x1b[0J",
        argc > 1 ? args[1] : mal_value_new_undefined());
}

static bool rl_number_is_nan(MalValue value) {
    return mal_ops_is_number(value) && isnan(mal_ops_number_as_f64(value));
}

MalValue mal_node_readline_cursor_to(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self, (void) nt, (void) callee;
    MalValue stream = argc > 0 ? args[0] : mal_value_new_undefined();
    MalValue x = argc > 1 ? args[1] : mal_value_new_undefined();
    MalValue y = argc > 2 ? args[2] : mal_value_new_undefined();
    MalValue callback = argc > 3 ? args[3] : mal_value_new_undefined();
    if (mal_value_is_callable(y)) {
        callback = y;
        y = mal_value_new_undefined();
    }
    if (rl_number_is_nan(x) || rl_number_is_nan(y)) {
        char message[96];
        snprintf(message, sizeof message, "The argument '%s' is invalid. Received NaN", rl_number_is_nan(x) ? "x" : "y");
        mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, message, "ERR_INVALID_ARG_VALUE");
        return mal_value_new_undefined();
    }
    if (mal_value_is_nil(stream) || (!mal_ops_is_number(x) && !mal_ops_is_number(y))) {
        return rl_write_sequence(vm, mal_value_new_undefined(), nullptr, callback);
    }
    if (!mal_ops_is_number(x)) {
        mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot set cursor row without setting its column",
            "ERR_INVALID_CURSOR_POS");
        return mal_value_new_undefined();
    }
    char sequence[64];
    if (mal_ops_is_number(y)) {
        snprintf(sequence, sizeof sequence, "\x1b[%.0f;%.0fH", mal_ops_number_as_f64(y) + 1, mal_ops_number_as_f64(x) + 1);
    } else {
        snprintf(sequence, sizeof sequence, "\x1b[%.0fG", mal_ops_number_as_f64(x) + 1);
    }
    return rl_write_sequence(vm, stream, sequence, callback);
}

MalValue mal_node_readline_move_cursor(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self, (void) nt, (void) callee;
    MalValue stream = argc > 0 ? args[0] : mal_value_new_undefined();
    f64 dx = argc > 1 && mal_ops_is_number(args[1]) ? mal_ops_number_as_f64(args[1]) : 0;
    f64 dy = argc > 2 && mal_ops_is_number(args[2]) ? mal_ops_number_as_f64(args[2]) : 0;
    MalValue callback = argc > 3 ? args[3] : mal_value_new_undefined();
    if (mal_value_is_nil(stream) || (dx == 0 && dy == 0) || isnan(dx) || isnan(dy)) {
        return rl_write_sequence(vm, mal_value_new_undefined(), nullptr, callback);
    }
    char sequence[64] = "";
    usize used = 0;
    if (dx != 0) used += (usize) snprintf(sequence + used, sizeof sequence - used, "\x1b[%.0f%c", dx < 0 ? -dx : dx, dx < 0 ? 'D' : 'C');
    if (dy != 0) snprintf(sequence + used, sizeof sequence - used, "\x1b[%.0f%c", dy < 0 ? -dy : dy, dy < 0 ? 'A' : 'B');
    return rl_write_sequence(vm, stream, sequence, callback);
}

/*
 * readline.emitKeypressEvents. Node decodes keys with its emitKeys generator, which
 * takes one character per yield; here a parser reruns over the characters of the key
 * in progress, which the generator would hold across its yields. A character is one
 * code point, as Node's string iterator yields them, and the timeout after a trailing
 * ESC adds Node's empty character, which ends any sequence.
 */
enum {
    RL_KEYS_STREAM,
    RL_KEYS_IFACE,
    // UTF-8 bytes of a character split across chunks, as rl_decode keeps them.
    RL_KEYS_CARRY,
    // The characters of the key in progress.
    RL_KEYS_PENDING,
    RL_KEYS_ESCAPE_TIMEOUT,
    // The id of the pending escape timer, or undefined.
    RL_KEYS_TIMER,
    RL_KEYS_NEW_LISTENER,
    RL_KEYS_SLOTS,
};

// The longest key, ESC ESC [ [ 1 2 3 ; 4 and one more, of surrogate pairs at worst.
#define RL_KEY_UNITS 24

typedef struct RlKey {
    c16 sequence[RL_KEY_UNITS];
    usize sequence_length;
    c16 code[RL_KEY_UNITS];
    usize code_length;
    bool has_code;
    // A static name, else `name_unit` when `name_is_unit`; neither means undefined.
    const char *name;
    bool name_is_unit;
    c16 name_unit;
    bool escaped;
    bool ctrl;
    bool meta;
    bool shift;
} RlKey;

typedef struct RlKeyReader {
    const c16 *units;
    usize length;
    usize at;
    // The escape timeout's empty character follows the units.
    bool timeout;
    RlKey *key;
} RlKeyReader;

/* One character of the input; `length` 0 is the escape timeout's empty one. */
typedef struct RlKeyChar {
    const c16 *units;
    usize length;
} RlKeyChar;

static bool rl_unit_is_digit(c16 unit) {
    return unit >= '0' && unit <= '9';
}

static bool rl_unit_is_letter(c16 unit) {
    return (unit >= 'A' && unit <= 'Z') || (unit >= 'a' && unit <= 'z');
}

static usize rl_char_length_at(const c16 *units, usize length, usize at) {
    return at + 1 < length && units[at] >= 0xd800 && units[at] <= 0xdbff
            && units[at + 1] >= 0xdc00 && units[at + 1] <= 0xdfff
        ? 2 : 1;
}

static bool rl_key_is(RlKeyChar ch, c16 unit) {
    return ch.length == 1 && ch.units[0] == unit;
}

static bool rl_key_is_digit(RlKeyChar ch) {
    return ch.length == 1 && rl_unit_is_digit(ch.units[0]);
}

static void rl_key_append(c16 *buffer, usize *length, const c16 *units, usize count) {
    for (usize i = 0; i < count && *length < RL_KEY_UNITS; i++) buffer[(*length)++] = units[i];
}

/* The generator's `s += (ch = yield)`: false once the input runs out. */
static bool rl_key_next(RlKeyReader *reader, RlKeyChar *ch) {
    if (reader->at == reader->length) {
        if (!reader->timeout) return false;
        reader->timeout = false;
        *ch = (RlKeyChar) {.units = reader->units + reader->at, .length = 0};
        return true;
    }
    usize width = rl_char_length_at(reader->units, reader->length, reader->at);
    *ch = (RlKeyChar) {.units = reader->units + reader->at, .length = width};
    reader->at += width;
    rl_key_append(reader->key->sequence, &reader->key->sequence_length, ch->units, width);
    return true;
}

#define RL_KEY_READ(reader, ch) \
    do { \
        if (!rl_key_next((reader), &(ch))) return false; \
    } while (0)

/* Node's two command patterns, /^(?:(\d\d?)(?:;(\d))?([~^$])|(\d{3}~))$/ and then
 * /^((\d;)?(\d))?([A-Za-z])$/, appending the code they give; returns the modifier. */
static i32 rl_key_command(RlKey *key, const c16 *command, usize length) {
    usize digits = 0;
    while (digits < 2 && digits < length && rl_unit_is_digit(command[digits])) digits++;
    if (digits > 0) {
        usize at = digits;
        i32 modifier = 0;
        if (at + 1 < length && command[at] == ';' && rl_unit_is_digit(command[at + 1])) {
            modifier = command[at + 1] - '0' - 1;
            at += 2;
        }
        if (at + 1 == length && (command[at] == '~' || command[at] == '^' || command[at] == '$')) {
            rl_key_append(key->code, &key->code_length, command, digits);
            rl_key_append(key->code, &key->code_length, command + at, 1);
            return modifier;
        }
    }
    if (length == 4 && rl_unit_is_digit(command[0]) && rl_unit_is_digit(command[1])
        && rl_unit_is_digit(command[2]) && command[3] == '~') {
        rl_key_append(key->code, &key->code_length, command, length);
        return 0;
    }
    if (length > 0 && rl_unit_is_letter(command[length - 1])) {
        const c16 *letter = command + length - 1;
        i32 modifier = -2;
        if (length == 1) modifier = 0;
        else if (length == 2 && rl_unit_is_digit(command[0])) modifier = command[0] - '0' - 1;
        else if (length == 4 && rl_unit_is_digit(command[0]) && command[1] == ';' && rl_unit_is_digit(command[2])) {
            modifier = command[2] - '0' - 1;
        }
        if (modifier != -2) {
            rl_key_append(key->code, &key->code_length, letter, 1);
            return modifier;
        }
    }
    rl_key_append(key->code, &key->code_length, command, length);
    return 0;
}

enum { RL_KEY_SHIFT = 1, RL_KEY_CTRL = 2 };

static void rl_key_name_code(RlKey *key) {
    static const struct {
        const char *code;
        const char *name;
        u8 flags;
    } codes[] = {
        {"[P", "f1", 0}, {"[Q", "f2", 0}, {"[R", "f3", 0}, {"[S", "f4", 0},
        {"OP", "f1", 0}, {"OQ", "f2", 0}, {"OR", "f3", 0}, {"OS", "f4", 0},
        {"[11~", "f1", 0}, {"[12~", "f2", 0}, {"[13~", "f3", 0}, {"[14~", "f4", 0},
        {"[200~", "paste-start", 0}, {"[201~", "paste-end", 0},
        {"[[A", "f1", 0}, {"[[B", "f2", 0}, {"[[C", "f3", 0}, {"[[D", "f4", 0}, {"[[E", "f5", 0},
        {"[15~", "f5", 0}, {"[17~", "f6", 0}, {"[18~", "f7", 0}, {"[19~", "f8", 0},
        {"[20~", "f9", 0}, {"[21~", "f10", 0}, {"[23~", "f11", 0}, {"[24~", "f12", 0},
        {"[A", "up", 0}, {"[B", "down", 0}, {"[C", "right", 0}, {"[D", "left", 0},
        {"[E", "clear", 0}, {"[F", "end", 0}, {"[H", "home", 0},
        {"OA", "up", 0}, {"OB", "down", 0}, {"OC", "right", 0}, {"OD", "left", 0},
        {"OE", "clear", 0}, {"OF", "end", 0}, {"OH", "home", 0},
        {"[1~", "home", 0}, {"[2~", "insert", 0}, {"[3~", "delete", 0}, {"[4~", "end", 0},
        {"[5~", "pageup", 0}, {"[6~", "pagedown", 0},
        {"[[5~", "pageup", 0}, {"[[6~", "pagedown", 0},
        {"[7~", "home", 0}, {"[8~", "end", 0},
        {"[a", "up", RL_KEY_SHIFT}, {"[b", "down", RL_KEY_SHIFT}, {"[c", "right", RL_KEY_SHIFT},
        {"[d", "left", RL_KEY_SHIFT}, {"[e", "clear", RL_KEY_SHIFT},
        {"[2$", "insert", RL_KEY_SHIFT}, {"[3$", "delete", RL_KEY_SHIFT}, {"[5$", "pageup", RL_KEY_SHIFT},
        {"[6$", "pagedown", RL_KEY_SHIFT}, {"[7$", "home", RL_KEY_SHIFT}, {"[8$", "end", RL_KEY_SHIFT},
        {"Oa", "up", RL_KEY_CTRL}, {"Ob", "down", RL_KEY_CTRL}, {"Oc", "right", RL_KEY_CTRL},
        {"Od", "left", RL_KEY_CTRL}, {"Oe", "clear", RL_KEY_CTRL},
        {"[2^", "insert", RL_KEY_CTRL}, {"[3^", "delete", RL_KEY_CTRL}, {"[5^", "pageup", RL_KEY_CTRL},
        {"[6^", "pagedown", RL_KEY_CTRL}, {"[7^", "home", RL_KEY_CTRL}, {"[8^", "end", RL_KEY_CTRL},
        {"[Z", "tab", RL_KEY_SHIFT},
    };
    for (usize i = 0; i < countof(codes); i++) {
        const char *code = codes[i].code;
        usize length = strlen(code);
        if (length != key->code_length) continue;
        usize at = 0;
        while (at < length && key->code[at] == (c16) code[at]) at++;
        if (at < length) continue;
        key->name = codes[i].name;
        if (codes[i].flags & RL_KEY_SHIFT) key->shift = true;
        if (codes[i].flags & RL_KEY_CTRL) key->ctrl = true;
        return;
    }
    // Node's switch defaults to the string, not the value.
    key->name = "undefined";
}

/* ESC O letter, ESC O modifier letter, or ESC [ with Node's command patterns. */
static bool rl_key_parse_sequence(RlKeyReader *reader, RlKeyChar ch) {
    RlKey *key = reader->key;
    i32 modifier = 0;
    key->has_code = true;
    rl_key_append(key->code, &key->code_length, ch.units, ch.length);
    if (rl_key_is(ch, 'O')) {
        RL_KEY_READ(reader, ch);
        if (rl_key_is_digit(ch)) {
            modifier = ch.units[0] - '0' - 1;
            RL_KEY_READ(reader, ch);
        }
        rl_key_append(key->code, &key->code_length, ch.units, ch.length);
    } else {
        RL_KEY_READ(reader, ch);
        if (rl_key_is(ch, '[')) {
            rl_key_append(key->code, &key->code_length, ch.units, ch.length);
            RL_KEY_READ(reader, ch);
        }
        // The command starts at the sequence's last code unit, even when an empty
        // character or a surrogate pair ended it.
        usize command = key->sequence_length - 1;
        if (rl_key_is_digit(ch)) {
            RL_KEY_READ(reader, ch);
            if (rl_key_is_digit(ch)) {
                RL_KEY_READ(reader, ch);
                if (rl_key_is_digit(ch)) RL_KEY_READ(reader, ch);
            }
        }
        if (rl_key_is(ch, ';')) {
            RL_KEY_READ(reader, ch);
            if (rl_key_is_digit(ch)) RL_KEY_READ(reader, ch);
        }
        modifier = rl_key_command(key, key->sequence + command, key->sequence_length - command);
    }
    key->ctrl = (modifier & 4) != 0;
    key->meta = (modifier & 10) != 0;
    key->shift = (modifier & 1) != 0;
    rl_key_name_code(key);
    return true;
}

static void rl_key_name_char(RlKey *key, RlKeyChar ch) {
    c16 unit = ch.length > 0 ? ch.units[0] : 0;
    const char *named = nullptr;
    if (ch.length == 1) {
        switch (unit) {
            case '\r': named = "return"; break;
            case '\n': named = "enter"; break;
            case '\t': named = "tab"; break;
            case '\b':
            case 0x7f: named = "backspace"; break;
            case 0x1b: named = "escape"; break;
            case ' ': named = "space"; break;
            default: break;
        }
    }
    if (named != nullptr) {
        key->name = named;
        key->meta = key->escaped;
    } else if (!key->escaped && (ch.length == 0 || (ch.length == 1 && unit <= 0x1a))) {
        // Ctrl and a letter; the empty character compares below "\x1a" too.
        key->name_is_unit = true;
        key->name_unit = ch.length == 0 ? 0 : (c16) (unit + 'a' - 1);
        key->ctrl = true;
    } else if (ch.length == 1 && (rl_unit_is_digit(unit) || rl_unit_is_letter(unit))) {
        bool upper = unit >= 'A' && unit <= 'Z';
        key->name_is_unit = true;
        key->name_unit = upper ? (c16) (unit + 'a' - 'A') : unit;
        key->shift = upper;
        key->meta = key->escaped;
    } else if (key->escaped) {
        // The escape timeout ended a lone ESC.
        key->name = ch.length == 0 ? "escape" : nullptr;
        key->meta = true;
    }
}

/* Node's emitKeys loop body; false while the key needs more input. */
static bool rl_key_parse(RlKeyReader *reader) {
    RlKey *key = reader->key;
    RlKeyChar ch;
    RL_KEY_READ(reader, ch);
    if (rl_key_is(ch, 0x1b)) {
        key->escaped = true;
        RL_KEY_READ(reader, ch);
        if (rl_key_is(ch, 0x1b)) RL_KEY_READ(reader, ch);
    }
    if (key->escaped && (rl_key_is(ch, 'O') || rl_key_is(ch, '['))) return rl_key_parse_sequence(reader, ch);
    rl_key_name_char(key, ch);
    return true;
}

#undef RL_KEY_READ

static MalValue rl_key_units_value(MalVm *vm, const c16 *units, usize length) {
    MalString *string = mal_string_new_copy(&vm->heap, units, length);
    if (string == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    return mal_value_from_string(string);
}

/* Emits 'keypress' for a parsed key as Node does: a named key or any escape sequence
 * with the text only when not escaped, a single unnamed character with its text, and
 * nothing for a broken sequence. */
static void rl_key_emit(MalVm *vm, MalValue stream, const RlKey *key) {
    bool named = key->name != nullptr || key->name_is_unit;
    bool with_text;
    if (key->sequence_length != 0 && (named || key->escaped)) {
        with_text = !key->escaped;
    } else if (rl_char_length_at(key->sequence, key->sequence_length, 0) == key->sequence_length) {
        with_text = true;
    } else {
        return;
    }
    enum { STREAM, EVENT, TEXT, KEY, VALUE, ROOT_COUNT };
    MalValue roots[ROOT_COUNT] = {stream, mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[EVENT] = rl_ascii(vm, "keypress");
    roots[KEY] = mal_value_from_object(mal_intrinsic_new_object(vm));
    roots[VALUE] = rl_key_units_value(vm, key->sequence, key->sequence_length);
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
    if (with_text) roots[TEXT] = roots[VALUE];
    rl_set(vm, roots[KEY], "sequence", roots[VALUE]);
    roots[VALUE] = key->name_is_unit ? rl_key_units_value(vm, &key->name_unit, 1)
        : key->name != nullptr ? rl_ascii(vm, key->name) : mal_value_new_undefined();
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
    rl_set(vm, roots[KEY], "name", roots[VALUE]);
    rl_set(vm, roots[KEY], "ctrl", mal_value_new_boolean(key->ctrl));
    rl_set(vm, roots[KEY], "meta", mal_value_new_boolean(key->meta));
    rl_set(vm, roots[KEY], "shift", mal_value_new_boolean(key->shift));
    if (key->has_code) {
        roots[VALUE] = rl_key_units_value(vm, key->code, key->code_length);
        if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
        rl_set(vm, roots[KEY], "code", roots[VALUE]);
    }
    rl_call_method(vm, roots[STREAM], "emit", roots + EVENT, 3);
done:
    mal_gc_unroot(&root);
}

/* Feeds one character to the key in progress, or the escape timeout's empty one when
 * `units` is null, and emits the key it completes. */
static void rl_keys_feed(MalVm *vm, MalNativeFunctionObject *state, const c16 *units, usize length) {
    MalString *pending = mal_value_to_string(rl_slot(state, RL_KEYS_PENDING));
    usize held = mal_string_length(pending);
    c16 input[RL_KEY_UNITS];
    if (held + length > countof(input)) held = 0;
    for (usize i = 0; i < held; i++) input[i] = mal_string_code_unit_at(pending, i);
    for (usize i = 0; i < length; i++) input[held + i] = units[i];
    RlKey key = {0};
    RlKeyReader reader = {.units = input, .length = held + length, .timeout = units == nullptr, .key = &key};
    if (!rl_key_parse(&reader)) {
        MalValue rest = rl_key_units_value(vm, input, held + length);
        if (vm->completion.kind != MAL_COMPLETION_THROW) rl_store(state, RL_KEYS_PENDING, rest);
        return;
    }
    // The next key starts afresh, also when a 'keypress' listener throws, as Node then
    // restarts its generator.
    rl_store(state, RL_KEYS_PENDING, mal_value_from_string(mal_intrinsic_static_ascii(vm, (const byte *) "")));
    rl_key_emit(vm, rl_slot(state, RL_KEYS_STREAM), &key);
}

static void rl_keys_clear_timer(MalVm *vm, MalNativeFunctionObject *state) {
    MalValue timer = rl_slot(state, RL_KEYS_TIMER);
    if (mal_value_is_undefined(timer)) return;
    rl_store(state, RL_KEYS_TIMER, mal_value_new_undefined());
    mal_host_clear_timeout(vm, (i64) mal_ops_number_as_f64(timer));
}

static MalValue rl_keys_on_escape_timeout(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver, (void) args, (void) argc, (void) new_target;
    MalNativeFunctionObject *state = mal_value_to_native_function_object(
        mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0));
    rl_store(state, RL_KEYS_TIMER, mal_value_new_undefined());
    rl_keys_feed(vm, state, nullptr, 0);
    return mal_value_new_undefined();
}

static void rl_keys_arm_timer(MalVm *vm, MalValue data_listener) {
    MalNativeFunctionObject *state = mal_value_to_native_function_object(data_listener);
    if (mal_host(vm) == nullptr) return;
    f64 delay = mal_ops_number_as_f64(rl_slot(state, RL_KEYS_ESCAPE_TIMEOUT));
    // setTimeout's own clamp.
    if (!(delay >= 1 && delay <= 2147483647.0)) delay = 1;
    MalValue callback = rl_new_listener(vm, data_listener, rl_keys_on_escape_timeout);
    MalRootSpan root;
    mal_gc_root(&root, &callback, 1);
    i64 id = mal_host_set_timeout(vm, callback, (i64) delay, nullptr, 0);
    if (id != 0) rl_store(state, RL_KEYS_TIMER, mal_value_from_f64((f64) id));
    mal_gc_unroot(&root);
}

static MalValue rl_keys_on_data(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver, (void) new_target;
    MalNativeFunctionObject *state = mal_value_to_native_function_object(callee);
    enum { CALLEE, STREAM, TEXT, TEMP, ROOT_COUNT };
    MalValue roots[ROOT_COUNT] = {callee, rl_slot(state, RL_KEYS_STREAM), mal_value_new_undefined(),
        mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (mal_node_events_listener_count(vm, roots[STREAM], "keypress") == 0) {
        // Nobody listens: stop decoding until a 'keypress' listener arrives.
        roots[TEMP] = rl_ascii(vm, "data");
        MalValue data_args[] = {roots[TEMP], roots[CALLEE]};
        rl_call_method(vm, roots[STREAM], "removeListener", data_args, 2);
        if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
        roots[TEMP] = rl_ascii(vm, "newListener");
        MalValue listen_args[] = {roots[TEMP], rl_slot(state, RL_KEYS_NEW_LISTENER)};
        rl_call_method(vm, roots[STREAM], "on", listen_args, 2);
        goto done;
    }
    MalString *text = rl_chunk_text(vm, state, RL_KEYS_CARRY, argc > 0 ? args[0] : mal_value_new_undefined());
    if (text == nullptr || mal_string_length(text) == 0) goto done;
    roots[TEXT] = mal_value_from_string(text);
    rl_keys_clear_timer(vm, state);
    MalValue iface = rl_slot(state, RL_KEYS_IFACE);
    if (mal_value_is_object(iface)) rl_set(vm, iface, "isCompletionEnabled", mal_value_new_boolean(false));
    usize length = mal_string_length(text);
    for (usize at = 0; at < length && vm->completion.kind != MAL_COMPLETION_THROW;) {
        c16 units[2] = {mal_string_code_unit_at(text, at), 0};
        if (at + 1 < length) units[1] = mal_string_code_unit_at(text, at + 1);
        usize width = rl_char_length_at(units, at + 1 < length ? 2 : 1, 0);
        bool last = at + width == length;
        at += width;
        iface = rl_slot(state, RL_KEYS_IFACE);
        if (last && mal_value_is_object(iface)) rl_set(vm, iface, "isCompletionEnabled", mal_value_new_boolean(true));
        rl_keys_feed(vm, state, units, width);
        if (last && width == 1 && units[0] == 0x1b && vm->completion.kind != MAL_COMPLETION_THROW) {
            rl_keys_arm_timer(vm, roots[CALLEE]);
        }
    }
done:
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static MalValue rl_keys_on_new_listener(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver, (void) new_target;
    if (argc == 0 || !mal_value_is_string(args[0]) || !mal_string_equals_ascii(mal_value_to_string(args[0]), "keypress")) {
        return mal_value_new_undefined();
    }
    enum { CALLEE, DATA, STREAM, EVENT, ROOT_COUNT };
    MalValue roots[ROOT_COUNT] = {callee, mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0),
        mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[STREAM] = rl_slot(mal_value_to_native_function_object(roots[DATA]), RL_KEYS_STREAM);
    roots[EVENT] = rl_ascii(vm, "data");
    MalValue data_args[] = {roots[EVENT], roots[DATA]};
    rl_call_method(vm, roots[STREAM], "on", data_args, 2);
    if (vm->completion.kind != MAL_COMPLETION_THROW) {
        roots[EVENT] = rl_ascii(vm, "newListener");
        MalValue listen_args[] = {roots[EVENT], roots[CALLEE]};
        rl_call_method(vm, roots[STREAM], "removeListener", listen_args, 2);
    }
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static MalValue rl_emit_keypress_events(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self, (void) nt, (void) callee;
    enum { STREAM, IFACE, STATE, TEMP, ROOT_COUNT };
    MalValue roots[ROOT_COUNT] = {argc > 0 ? args[0] : mal_value_new_undefined(),
        argc > 1 ? args[1] : mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalKey decoder = mal_key_from_value(mal_node_registered_symbol(vm, RL_KEYPRESS_KEY));
    if (!mal_vm_get_property(vm, roots[STREAM], decoder, &roots[TEMP]) || mal_value_is_truthy(roots[TEMP])) goto done;
    f64 escape_code_timeout = RL_ESCAPE_CODE_TIMEOUT;
    if (!mal_value_is_undefined(roots[IFACE])) {
        if (!mal_vm_get_property(vm, roots[IFACE],
                mal_intrinsic_string_key(vm, (const byte *) "escapeCodeTimeout"), &roots[TEMP])) goto done;
        if (mal_ops_is_number(roots[TEMP])) escape_code_timeout = mal_ops_number_as_f64(roots[TEMP]);
    }
    MalValue slots[RL_KEYS_SLOTS];
    for (usize i = 0; i < countof(slots); i++) slots[i] = mal_value_new_undefined();
    slots[RL_KEYS_STREAM] = roots[STREAM];
    slots[RL_KEYS_IFACE] = roots[IFACE];
    slots[RL_KEYS_CARRY] = mal_value_from_i32(0);
    slots[RL_KEYS_PENDING] = mal_value_from_string(mal_intrinsic_static_ascii(vm, (const byte *) ""));
    slots[RL_KEYS_ESCAPE_TIMEOUT] = mal_value_from_f64(escape_code_timeout);
    roots[STATE] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots_arity(
        &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_ascii(vm, (const byte *) "onData"), 1, rl_keys_on_data, slots, RL_KEYS_SLOTS));
    roots[TEMP] = rl_new_listener(vm, roots[STATE], rl_keys_on_new_listener);
    rl_store(mal_value_to_native_function_object(roots[STATE]), RL_KEYS_NEW_LISTENER, roots[TEMP]);
    if (!mal_vm_set_property(vm, roots[STREAM], decoder, roots[STATE], roots[STREAM])) goto done;
    bool listening = mal_node_events_listener_count(vm, roots[STREAM], "keypress") > 0;
    roots[TEMP] = rl_ascii(vm, listening ? "data" : "newListener");
    MalValue listen_args[] = {roots[TEMP], listening ? roots[STATE]
        : rl_slot(mal_value_to_native_function_object(roots[STATE]), RL_KEYS_NEW_LISTENER)};
    rl_call_method(vm, roots[STREAM], "on", listen_args, 2);
done:
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static MalValue rl_build_module(MalVm *vm, bool promises) {
    MalValue roots[] = {mal_value_from_object(mal_intrinsic_new_object(vm)), rl_build_interface(vm, promises)};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalObject *module = mal_value_to_object(roots[0]);
    mal_intrinsic_define_data(vm, module, (const byte *) "Interface", roots[1], RL_VISIBLE);
    rl_define(vm, module, "createInterface", 4, rl_create_interface, promises, RL_VISIBLE);
    if (!promises) {
        mal_intrinsic_define_visible_method_n(vm, module, (const byte *) "clearLine", 3, mal_node_readline_clear_line);
        mal_intrinsic_define_visible_method_n(vm, module, (const byte *) "clearScreenDown", 2, mal_node_readline_clear_screen_down);
        mal_intrinsic_define_visible_method_n(vm, module, (const byte *) "cursorTo", 4, mal_node_readline_cursor_to);
        mal_intrinsic_define_visible_method_n(vm, module, (const byte *) "moveCursor", 4, mal_node_readline_move_cursor);
        mal_intrinsic_define_visible_method_n(vm, module, (const byte *) "emitKeypressEvents", 1, rl_emit_keypress_events);
    }
    mal_gc_unroot(&root);
    return roots[0];
}

static MalValue rl_promises_module(MalVm *vm) {
    MalValue cached = mal_node_module_get_cached(vm, "node:readline/promises");
    if (!mal_value_is_undefined(cached)) return cached;
    MalValue module = rl_build_module(vm, true);
    MalRootSpan root;
    mal_gc_root(&root, &module, 1);
    MAL_NODE_MODULE_PUBLISH(vm, "node:readline/promises", nullptr, 0, module, node_readline_promises);
    mal_gc_unroot(&root);
    return module;
}

void mal_host_install_node_readline(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count,
    const MalHostLaunchContext *launch) {
    (void) launch;
    if (mal_node_module_install_cached(vm, "node:readline", slots, count)) return;
    MalValue roots[] = {rl_build_module(vm, false), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[1] = rl_promises_module(vm);
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[0]), (const byte *) "promises", roots[1], RL_VISIBLE);
    mal_node_module_publish(vm, "node:readline", slots, count, roots[0]);
    mal_gc_unroot(&root);
}

void mal_host_install_node_readline_promises(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count,
    const MalHostLaunchContext *launch) {
    (void) launch;
    if (mal_node_module_install_cached(vm, "node:readline/promises", slots, count)) return;
    MalValue module = rl_promises_module(vm);
    MalRootSpan root;
    mal_gc_root(&root, &module, 1);
    MAL_NODE_MODULE_PUBLISH(vm, "node:readline/promises", slots, count, module, node_readline_promises);
    mal_gc_unroot(&root);
}

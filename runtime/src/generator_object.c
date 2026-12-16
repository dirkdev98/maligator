#include "./generator_object.h"

#include <stdlib.h>

#include "gc.h"
#include "heap.h"

static MalGeneratorObject *mal_generator_object_alloc(
    MalHeap *heap, MalObject *prototype, bool with_async_data, i32 register_count) {
    usize snapshot_offset = sizeof(MalGeneratorObject);
    if (with_async_data) {
        snapshot_offset += sizeof(MalGeneratorAsyncData);
        snapshot_offset = (snapshot_offset + alignof(MalValue) - 1) & ~(usize) (alignof(MalValue) - 1);
    }
    static_assert(alignof(MalGeneratorObject) >= alignof(MalValue) &&
                  alignof(MalValue) >= alignof(MalGeneratorAsyncData),
                  "generator tail storage requires compatible alignment");
    // A compact snapshot may use the 256-byte cell class without needing a pooled buffer.
    i32 inline_count = (usize) register_count <= (256 - snapshot_offset) / sizeof(MalValue)
        ? register_count : 0;
    usize alloc_size = snapshot_offset + (usize) inline_count * sizeof(MalValue);
    // Every traced field is initialized before publication or another allocation.
    MalGeneratorObject *generator = mal_heap_alloc_uninitialized(
        heap, alloc_size, MAL_HEAP_GENERATOR_OBJECT);
    mal_object_init_deferred(heap, &generator->object, prototype);

    // An unpopulated frame must trace and finalize without reading stale cell bytes.
    generator->activation.frame = (MalVmFrame) {
        .function = nullptr,
        .registers = nullptr,
        .arguments = nullptr,
        .argument_count = 0,
        .env = nullptr,
        .this_value = mal_value_new_undefined(),
        .arguments_object = mal_value_new_undefined(),
        .callee = mal_value_new_undefined(),
        .new_target = mal_value_new_undefined(),
    };

    generator->activation.state = MAL_GENERATOR_SUSPENDED_START;
    generator->activation.resume_value_register = -1;
    generator->activation.resume_mode_register = -1;
    generator->activation.yielded_value = mal_value_new_undefined();
    generator->activation.async_data = nullptr;
    generator->activation.is_async_generator = with_async_data;
    generator->activation.agen_running = false;
    generator->activation.terminal_yield_pending = false;
    generator->activation.yielded_result = false;
    generator->activation.await_yields = false;

    if (with_async_data) {
        // Pad before the metadata so its end is the snapshot address on every target.
        generator->activation.async_data = (MalGeneratorAsyncData *)
            ((byte *) generator + snapshot_offset - sizeof(MalGeneratorAsyncData));
        *generator->activation.async_data = (MalGeneratorAsyncData) {
            .awaited_by = nullptr,
            .queue_head = nullptr,
            .queue_tail = nullptr,
#if !MAL_REALMS
            .bound_next = MAL_VALUE_UNDEFINED,
#endif
        };
    }

    if (inline_count > 0) {
        MalValue *registers = (MalValue *) ((byte *) generator + snapshot_offset);
        for (i32 i = 0; i < inline_count; i++) registers[i] = MAL_VALUE_UNDEFINED;
        generator->activation.frame.registers = registers;
    }
    return generator;
}

MalGeneratorObject *mal_generator_object_new(MalHeap *heap, MalObject *prototype, i32 register_count) {
    return mal_generator_object_alloc(heap, prototype, false, register_count);
}

MalGeneratorObject *mal_generator_object_new_async(
    MalHeap *heap, MalObject *prototype, i32 register_count) {
    return mal_generator_object_alloc(heap, prototype, true, register_count);
}

void mal_generator_release_frame(MalVm *vm, MalGeneratorObject *generator) {
    MalVmFrame *frame = &generator->activation.frame;
    if (mal_gc_marking_active && frame->function != nullptr) {
        // Runtime eval may have reallocated the live function table since this
        // suspended/compiled frame last resumed. Refresh before SATB reads its
        // register count; the index remains the stable frame identity.
        frame->function = &vm->live_runtime_image.functions[frame->function_index];
        mal_gc_satb_shade_frame(frame);
    }
    if (mal_generator_owns_register_buffer(generator)) {
        mal_vm_release_shaded_coroutine_buffer(vm, frame->registers);
    }
    mal_vm_release_shaded_coroutine_buffer(vm, frame->arguments);
    frame->registers = nullptr;
    frame->arguments = nullptr;
    frame->argument_count = 0;
}

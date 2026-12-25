#pragma once

#include <stdint.h>

typedef struct MalFrameDescriptor {
    int32_t function_index;
    int32_t slot_count;
    /*
     * With MAL_FRAME_LISTED_SLOTS as its function: the live slots, in place of a
     * frame's first `slot_count`, its environment and its arguments. An activation
     * that changes them often then publishes each set as one pointer.
     */
    uint32_t listed[];
} MalFrameDescriptor;

#define MAL_FRAME_LISTED_SLOTS (-2)
/* A listed slot that stands for the frame's whole argument buffer. */
#define MAL_FRAME_LISTED_ARGUMENTS UINT32_MAX

typedef struct MalEnv MalEnv;

/* A published activation's collector-owned view of its live tagged values. */
typedef struct MalRootFrame {
    struct MalRootFrame *prev;
    const MalFrameDescriptor *desc;
    /* slot_count MalValues, owned by the compiled frame (a stack local there). */
    MalValue *slots;
    /* Uncovered slots remain active, including runtime-owned slots after the
     * compiler's root set. Tail words have static storage across suspension. */
    uint64_t inactive_slots;
    const uint64_t *inactive_slot_words;
    int32_t inactive_slot_word_count;
    /* This activation's own captured-slot env (the compiled analogue of the
     * interpreter frame's env), or null when the function captures nothing. Its
     * slots hold values not yet reachable through any live closure, so the
     * collector must trace it while the function runs. */
    MalEnv *env;
    /* The invocation's argument buffer when this activation can still read it. */
    const MalValue *arguments;
    int32_t argument_count;
} MalRootFrame;

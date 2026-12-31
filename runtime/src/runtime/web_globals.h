#pragma once

#include "object.h"

typedef struct MalVm MalVm;

/* Install the TextEncoder/TextDecoder globals shared by web and Node hosts. */
void mal_text_encoding_globals_install(MalVm *vm, MalObject *global_this);

/*
 * A TextDecoder's encoding, options and streaming state in one word. Runtime decoders
 * such as TextDecoderStream run on their own state instead of a TextDecoder object, so
 * patching TextDecoder.prototype cannot change them.
 */
typedef u32 MalTextDecoderState;

/* The TextDecoder constructor's label and options steps. False with a pending throw. */
bool mal_text_decoder_state_init(
    MalVm *vm, MalValue label, MalValue options, MalTextDecoderState *out);

/*
 * TextDecoder's decode steps: decodes the BufferSource `input`, or nothing when it is
 * undefined, keeping an incomplete trailing sequence for the next call while `stream`
 * holds. Returns the string, or undefined with a pending throw.
 */
MalValue mal_text_decoder_state_decode(
    MalVm *vm, MalTextDecoderState *state, MalValue input, bool stream);

MalValue mal_text_decoder_state_encoding(MalVm *vm, MalTextDecoderState state);
bool mal_text_decoder_state_fatal(MalTextDecoderState state);
bool mal_text_decoder_state_ignore_bom(MalTextDecoderState state);

/* Install structuredClone, which is global in both web and Node hosts. */
void mal_structured_clone_global_install(MalVm *vm, MalObject *global_this);
MalValue mal_web_structured_clone(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee);
void mal_navigator_global_install(MalVm *vm, MalObject *global_this);
void mal_base64_globals_install(MalVm *vm, MalObject *global_this);
void mal_microtask_global_install(MalVm *vm, MalObject *global_this);

/* performance (now / timeOrigin); the first install in an isolate fixes its time origin. */
void mal_web_performance_install(MalVm *vm, MalObject *global_this);
/* The origin of performance.now() on the monotonic clock, or 0 before the install. */
u64 mal_web_performance_origin_ns(void);

/* crypto (randomUUID / getRandomValues) over the engine-neutral host entropy API. */
void mal_web_crypto_install(MalVm *vm, MalObject *global_this);

#ifndef MAL_OPERATION_SCOPE_H
#define MAL_OPERATION_SCOPE_H

#ifndef __has_feature
#define __has_feature(feature) 0
#endif

#ifndef MAL_OPERATION_ASSERTIONS
#if __has_feature(address_sanitizer) || __has_feature(undefined_behavior_sanitizer) || __has_feature(thread_sanitizer)
#define MAL_OPERATION_ASSERTIONS 1
#else
#define MAL_OPERATION_ASSERTIONS 0
#endif
#endif

#if MAL_OPERATION_ASSERTIONS

#include <stdbool.h>
#include <stdint.h>

typedef struct MalVm MalVm;

typedef enum {
    MAL_OPERATION_NO_COLLECTION = 1,
    MAL_OPERATION_NO_REENTRY = 2,
    MAL_OPERATION_NO_EXCEPTION = 4,
    MAL_OPERATION_ALWAYS_THROWS = 8,
} MalOperationAssertion;

typedef enum {
    MAL_OPERATION_CONVERTS = 1,
    MAL_OPERATION_RETURNS = 2,
    MAL_OPERATION_CALLS = 4,
} MalOperationUseBit;

typedef struct {
    unsigned prefix;
    unsigned repeat;
    const uint8_t *bits;
} MalOperationUses;

typedef struct {
    const char *name;
    unsigned flags;
    MalOperationUses use;
    bool fresh;
    bool has_receiver;
    bool refines;
    unsigned primitive_flags;
    MalOperationUses primitive_use;
} MalOperationClaim;

typedef struct MalOperationScope {
    MalVm *vm;
    const MalOperationClaim *claim;
    struct MalOperationScope **head;
    struct MalOperationScope *parent;
    const uint64_t *operands;
    int32_t count;
    const uint64_t *receiver;
    uint64_t allocation_epoch;
    unsigned flags;
    MalOperationUses use;
    unsigned program_entries;
    bool primitive;
} MalOperationScope;

void mal_operation_scope_begin(
    MalOperationScope *scope, MalVm *vm, const MalOperationClaim *claim,
    const uint64_t *operands, int32_t count, const uint64_t *receiver);
void mal_operation_scope_end(MalOperationScope *scope);
uint64_t mal_operation_scope_result(const MalOperationScope *scope, uint64_t result);
void mal_operation_assert_allowed(MalVm *vm, MalOperationAssertion action);
void mal_operation_convert(MalVm *vm, uint64_t value);
MalOperationScope *mal_operation_program_enter(MalVm *vm, uint64_t callee, bool script);
void mal_operation_program_leave(MalOperationScope **boundary);

#define MAL_OPERATION_SCOPE(vm, claim, operands, count, receiver) \
    __attribute__((cleanup(mal_operation_scope_end))) MalOperationScope mal_operation_scope; \
    mal_operation_scope_begin(&mal_operation_scope, vm, claim, operands, count, receiver)

#define MAL_OPERATION_RESULT(value) mal_operation_scope_result(&mal_operation_scope, (value))
#define MAL_OPERATION_CHECK_RESULT(value) ((void) MAL_OPERATION_RESULT(value))
#define MAL_OPERATION_CONVERT(vm, value) mal_operation_convert(vm, value)
#define MAL_OPERATION_ENTRY(vm, callee, script) \
    __attribute__((cleanup(mal_operation_program_leave), unused)) \
    MalOperationScope *mal_operation_entry = mal_operation_program_enter(vm, callee, script)
#define MAL_OPERATION_PROGRAM_ENTRY(vm, callee) MAL_OPERATION_ENTRY(vm, callee, true)
#define MAL_OPERATION_NATIVE_ENTRY(vm, callee) MAL_OPERATION_ENTRY(vm, callee, false)
#define MAL_OPERATION_PROGRAM_CALL(vm, callee, call) \
    ({ MAL_OPERATION_ENTRY(vm, callee, true); (call); })
#define MAL_OPERATION_NATIVE_CALL(vm, callee, call) \
    ({ MAL_OPERATION_ENTRY(vm, callee, false); (call); })
#define MAL_OPERATION_COLLECTION(vm) mal_operation_assert_allowed(vm, MAL_OPERATION_NO_COLLECTION)

// The cleanup must run after the called helper returns.
#define MAL_SCOPED_TAIL_RETURN(value) return MAL_OPERATION_RESULT(value)
#define MAL_SCOPED_COMPILED_RETURN(vm, value) MAL_COMPILED_RETURN(vm, MAL_OPERATION_RESULT(value))

#else

#define MAL_OPERATION_SCOPE(vm, claim, operands, count, receiver) ((void) 0)
#define MAL_OPERATION_RESULT(value) (value)
#define MAL_OPERATION_CHECK_RESULT(value) ((void) 0)
#define MAL_OPERATION_CONVERT(vm, value) ((void) 0)
#define MAL_OPERATION_PROGRAM_ENTRY(vm, callee) ((void) 0)
#define MAL_OPERATION_NATIVE_ENTRY(vm, callee) ((void) 0)
#define MAL_OPERATION_PROGRAM_CALL(vm, callee, call) (call)
#define MAL_OPERATION_NATIVE_CALL(vm, callee, call) (call)
#define MAL_OPERATION_COLLECTION(vm) ((void) 0)
#define MAL_SCOPED_TAIL_RETURN(value) MAL_TAIL_RETURN value
#define MAL_SCOPED_COMPILED_RETURN(vm, value) MAL_COMPILED_TAIL_RETURN(vm, value)

#endif
#endif

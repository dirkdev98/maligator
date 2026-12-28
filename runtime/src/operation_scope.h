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

typedef struct MalVm MalVm;

typedef enum {
    MAL_OPERATION_NO_COLLECTION = 1,
    MAL_OPERATION_NO_REENTRY = 2,
    MAL_OPERATION_NO_EXCEPTION = 4,
    MAL_OPERATION_ALWAYS_THROWS = 8,
} MalOperationAssertion;

typedef struct {
    const char *name;
    unsigned flags;
} MalOperationClaim;

typedef struct MalOperationScope {
    MalVm *vm;
    MalOperationClaim claim;
    struct MalOperationScope **head;
    struct MalOperationScope *parent;
} MalOperationScope;

void mal_operation_scope_begin(MalOperationScope *scope, MalVm *vm, MalOperationClaim claim);
void mal_operation_scope_end(MalOperationScope *scope);
void mal_operation_assert_allowed(MalVm *vm, MalOperationAssertion action);

#define MAL_OPERATION_SCOPE(vm, claim) \
    __attribute__((cleanup(mal_operation_scope_end))) MalOperationScope mal_operation_scope; \
    mal_operation_scope_begin(&mal_operation_scope, vm, claim)

#define MAL_OPERATION_PROGRAM_ENTRY(vm) mal_operation_assert_allowed(vm, MAL_OPERATION_NO_REENTRY)
#define MAL_OPERATION_COLLECTION(vm) mal_operation_assert_allowed(vm, MAL_OPERATION_NO_COLLECTION)

// The cleanup must run after the called helper returns.
#define MAL_SCOPED_TAIL_RETURN return

#else

#define MAL_OPERATION_SCOPE(vm, claim) ((void) 0)
#define MAL_OPERATION_PROGRAM_ENTRY(vm) ((void) 0)
#define MAL_OPERATION_COLLECTION(vm) ((void) 0)
#define MAL_SCOPED_TAIL_RETURN MAL_TAIL_RETURN

#endif
#endif

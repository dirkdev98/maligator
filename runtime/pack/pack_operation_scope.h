#ifndef MAL_POC_OPERATION_SCOPE_H
#define MAL_POC_OPERATION_SCOPE_H

#include <stdint.h>

#include "operation_scope.h"

#if MAL_OPERATION_ASSERTIONS

typedef enum {
    MAL_POC_ASSERT_RUNTIME,
    MAL_POC_ASSERT_SPREAD,
    MAL_POC_ASSERT_SPREAD_REST,
    MAL_POC_ASSERT_PORTABLE_SPECIAL,
} MalPocAssertionPath;

MalOperationClaim mal_poc_operation_claim(MalPocAssertionPath path, int32_t operation);

#define MAL_POC_OPERATION_SCOPE(vm, path, operation) \
    MAL_OPERATION_SCOPE(vm, mal_poc_operation_claim(path, operation))
#define MAL_POC_HELPER_SCOPE(vm, role) \
    MAL_OPERATION_SCOPE(vm, ((MalOperationClaim) {#role, MAL_POC_ASSERT_HELPER_##role}))
#define MAL_POC_BUILTIN_SCOPE(vm, builtin) \
    MAL_OPERATION_SCOPE(vm, builtin_claims[builtin])

#else

#define MAL_POC_OPERATION_SCOPE(vm, path, operation) ((void) 0)
#define MAL_POC_HELPER_SCOPE(vm, role) ((void) 0)
#define MAL_POC_BUILTIN_SCOPE(vm, builtin) ((void) 0)

#endif
#endif

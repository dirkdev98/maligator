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

const MalOperationClaim *mal_poc_operation_claim(MalPocAssertionPath path, int32_t operation);

#define MAL_POC_OPERATION_SCOPE(vm, path, operation, operands, count) \
    MAL_OPERATION_SCOPE(vm, mal_poc_operation_claim(path, operation), operands, count, nullptr)
#define MAL_POC_HELPER_SCOPE(vm, role) \
    MAL_OPERATION_SCOPE(vm, &operation_claim_##role, nullptr, 0, nullptr)
#define MAL_POC_HELPER_VECTOR(vm, role, operands, count) \
    MAL_OPERATION_SCOPE(vm, &operation_claim_##role, operands, count, nullptr)
#define MAL_POC_HELPER_VALUES(vm, role, ...) \
    const uint64_t mal_operation_operands[] = {__VA_ARGS__}; \
    MAL_POC_HELPER_VECTOR(vm, role, mal_operation_operands, countof(mal_operation_operands))
#define MAL_POC_BUILTIN_SCOPE(vm, builtin, receiver, args, count) \
    MAL_OPERATION_SCOPE(vm, &builtin_claims[builtin], args, count, \
        builtin_claims[builtin].has_receiver ? &receiver : nullptr)

#else

#define MAL_POC_OPERATION_SCOPE(vm, path, operation, operands, count) ((void) 0)
#define MAL_POC_HELPER_SCOPE(vm, role) ((void) 0)
#define MAL_POC_HELPER_VECTOR(vm, role, operands, count) ((void) 0)
#define MAL_POC_HELPER_VALUES(vm, role, ...) ((void) 0)
#define MAL_POC_BUILTIN_SCOPE(vm, builtin, receiver, args, count) ((void) 0)

#endif
#endif

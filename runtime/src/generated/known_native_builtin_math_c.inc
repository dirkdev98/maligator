#include "vm.h"
MalValue mal_known_native_mal_builtin_math_sqrt(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_math_sqrt(vm, receiver, args, count, target, callee);
}
const MalNativeFunctionCallback mal_identity_mal_builtin_math_sqrt =
    mal_builtin_math_sqrt;
MalValue mal_known_native_mal_builtin_math_floor(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_math_floor(vm, receiver, args, count, target, callee);
}
const MalNativeFunctionCallback mal_identity_mal_builtin_math_floor =
    mal_builtin_math_floor;
MalValue mal_known_native_mal_builtin_math_ceil(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_math_ceil(vm, receiver, args, count, target, callee);
}
const MalNativeFunctionCallback mal_identity_mal_builtin_math_ceil =
    mal_builtin_math_ceil;
MalValue mal_known_native_mal_builtin_math_trunc(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_math_trunc(vm, receiver, args, count, target, callee);
}
const MalNativeFunctionCallback mal_identity_mal_builtin_math_trunc =
    mal_builtin_math_trunc;
MalValue mal_known_native_mal_builtin_math_round(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_math_round(vm, receiver, args, count, target, callee);
}
const MalNativeFunctionCallback mal_identity_mal_builtin_math_round =
    mal_builtin_math_round;
MalValue mal_known_native_mal_builtin_math_abs(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_math_abs(vm, receiver, args, count, target, callee);
}
const MalNativeFunctionCallback mal_identity_mal_builtin_math_abs =
    mal_builtin_math_abs;
MalValue mal_known_native_mal_builtin_math_sign(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_math_sign(vm, receiver, args, count, target, callee);
}
const MalNativeFunctionCallback mal_identity_mal_builtin_math_sign =
    mal_builtin_math_sign;
MalValue mal_known_native_mal_builtin_math_imul(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_math_imul(vm, receiver, args, count, target, callee);
}
const MalNativeFunctionCallback mal_identity_mal_builtin_math_imul =
    mal_builtin_math_imul;
MalValue mal_known_native_mal_builtin_math_max(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_math_max(vm, receiver, args, count, target, callee);
}
const MalNativeFunctionCallback mal_identity_mal_builtin_math_max =
    mal_builtin_math_max;
MalValue mal_known_native_mal_builtin_math_min(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_math_min(vm, receiver, args, count, target, callee);
}
const MalNativeFunctionCallback mal_identity_mal_builtin_math_min =
    mal_builtin_math_min;
MalValue mal_known_native_mal_builtin_math_fround(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_math_fround(vm, receiver, args, count, target, callee);
}
const MalNativeFunctionCallback mal_identity_mal_builtin_math_fround =
    mal_builtin_math_fround;
MalValue mal_known_native_mal_builtin_math_clz32(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_math_clz32(vm, receiver, args, count, target, callee);
}
const MalNativeFunctionCallback mal_identity_mal_builtin_math_clz32 =
    mal_builtin_math_clz32;
MalValue mal_known_native_mal_builtin_math_f16round(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_math_f16round(vm, receiver, args, count, target, callee);
}
const MalNativeFunctionCallback mal_identity_mal_builtin_math_f16round =
    mal_builtin_math_f16round;
MalValue mal_known_native_mal_builtin_math_pow(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_math_pow(vm, receiver, args, count, target, callee);
}
const MalNativeFunctionCallback mal_identity_mal_builtin_math_pow =
    mal_builtin_math_pow;
MalValue mal_known_native_mal_builtin_math_hypot(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_math_hypot(vm, receiver, args, count, target, callee);
}
const MalNativeFunctionCallback mal_identity_mal_builtin_math_hypot =
    mal_builtin_math_hypot;
MalValue mal_known_native_mal_builtin_math_atan2(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_math_atan2(vm, receiver, args, count, target, callee);
}
const MalNativeFunctionCallback mal_identity_mal_builtin_math_atan2 =
    mal_builtin_math_atan2;
MalValue mal_known_native_mal_builtin_math_cbrt(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_math_cbrt(vm, receiver, args, count, target, callee);
}
const MalNativeFunctionCallback mal_identity_mal_builtin_math_cbrt =
    mal_builtin_math_cbrt;
MalValue mal_known_native_mal_builtin_math_exp(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_math_exp(vm, receiver, args, count, target, callee);
}
const MalNativeFunctionCallback mal_identity_mal_builtin_math_exp =
    mal_builtin_math_exp;
MalValue mal_known_native_mal_builtin_math_expm1(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_math_expm1(vm, receiver, args, count, target, callee);
}
const MalNativeFunctionCallback mal_identity_mal_builtin_math_expm1 =
    mal_builtin_math_expm1;
MalValue mal_known_native_mal_builtin_math_log(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_math_log(vm, receiver, args, count, target, callee);
}
const MalNativeFunctionCallback mal_identity_mal_builtin_math_log =
    mal_builtin_math_log;
MalValue mal_known_native_mal_builtin_math_log1p(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_math_log1p(vm, receiver, args, count, target, callee);
}
const MalNativeFunctionCallback mal_identity_mal_builtin_math_log1p =
    mal_builtin_math_log1p;
MalValue mal_known_native_mal_builtin_math_log10(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_math_log10(vm, receiver, args, count, target, callee);
}
const MalNativeFunctionCallback mal_identity_mal_builtin_math_log10 =
    mal_builtin_math_log10;
MalValue mal_known_native_mal_builtin_math_log2(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_math_log2(vm, receiver, args, count, target, callee);
}
const MalNativeFunctionCallback mal_identity_mal_builtin_math_log2 =
    mal_builtin_math_log2;
MalValue mal_known_native_mal_builtin_math_sin(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_math_sin(vm, receiver, args, count, target, callee);
}
const MalNativeFunctionCallback mal_identity_mal_builtin_math_sin =
    mal_builtin_math_sin;
MalValue mal_known_native_mal_builtin_math_cos(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_math_cos(vm, receiver, args, count, target, callee);
}
const MalNativeFunctionCallback mal_identity_mal_builtin_math_cos =
    mal_builtin_math_cos;
MalValue mal_known_native_mal_builtin_math_tan(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_math_tan(vm, receiver, args, count, target, callee);
}
const MalNativeFunctionCallback mal_identity_mal_builtin_math_tan =
    mal_builtin_math_tan;
MalValue mal_known_native_mal_builtin_math_asin(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_math_asin(vm, receiver, args, count, target, callee);
}
const MalNativeFunctionCallback mal_identity_mal_builtin_math_asin =
    mal_builtin_math_asin;
MalValue mal_known_native_mal_builtin_math_acos(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_math_acos(vm, receiver, args, count, target, callee);
}
const MalNativeFunctionCallback mal_identity_mal_builtin_math_acos =
    mal_builtin_math_acos;
MalValue mal_known_native_mal_builtin_math_atan(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_math_atan(vm, receiver, args, count, target, callee);
}
const MalNativeFunctionCallback mal_identity_mal_builtin_math_atan =
    mal_builtin_math_atan;
MalValue mal_known_native_mal_builtin_math_sinh(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_math_sinh(vm, receiver, args, count, target, callee);
}
const MalNativeFunctionCallback mal_identity_mal_builtin_math_sinh =
    mal_builtin_math_sinh;
MalValue mal_known_native_mal_builtin_math_cosh(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_math_cosh(vm, receiver, args, count, target, callee);
}
const MalNativeFunctionCallback mal_identity_mal_builtin_math_cosh =
    mal_builtin_math_cosh;
MalValue mal_known_native_mal_builtin_math_tanh(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_math_tanh(vm, receiver, args, count, target, callee);
}
const MalNativeFunctionCallback mal_identity_mal_builtin_math_tanh =
    mal_builtin_math_tanh;
MalValue mal_known_native_mal_builtin_math_asinh(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_math_asinh(vm, receiver, args, count, target, callee);
}
const MalNativeFunctionCallback mal_identity_mal_builtin_math_asinh =
    mal_builtin_math_asinh;
MalValue mal_known_native_mal_builtin_math_acosh(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_math_acosh(vm, receiver, args, count, target, callee);
}
const MalNativeFunctionCallback mal_identity_mal_builtin_math_acosh =
    mal_builtin_math_acosh;
MalValue mal_known_native_mal_builtin_math_atanh(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_math_atanh(vm, receiver, args, count, target, callee);
}
const MalNativeFunctionCallback mal_identity_mal_builtin_math_atanh =
    mal_builtin_math_atanh;

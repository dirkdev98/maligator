#include "vm.h"
MalValue mal_known_native_mal_builtin_string_constructor(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_string_constructor(vm, receiver, args, count, target, callee);
}
const MalNativeFunctionCallback mal_identity_mal_builtin_string_constructor =
    mal_builtin_string_constructor;
MalValue mal_known_native_mal_builtin_string_prototype_at(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_string_prototype_at(vm, receiver, args, count, target, callee);
}
const MalNativeFunctionCallback mal_identity_mal_builtin_string_prototype_at =
    mal_builtin_string_prototype_at;
MalValue mal_known_native_mal_builtin_string_prototype_char_at(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_string_prototype_char_at(vm, receiver, args, count, target, callee);
}
const MalNativeFunctionCallback mal_identity_mal_builtin_string_prototype_char_at =
    mal_builtin_string_prototype_char_at;
MalValue mal_known_native_mal_builtin_string_prototype_char_code_at(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_string_prototype_char_code_at(vm, receiver, args, count, target, callee);
}
const MalNativeFunctionCallback mal_identity_mal_builtin_string_prototype_char_code_at =
    mal_builtin_string_prototype_char_code_at;
MalValue mal_known_native_mal_builtin_string_prototype_code_point_at(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_string_prototype_code_point_at(vm, receiver, args, count, target, callee);
}
const MalNativeFunctionCallback mal_identity_mal_builtin_string_prototype_code_point_at =
    mal_builtin_string_prototype_code_point_at;
MalValue mal_known_native_mal_builtin_string_prototype_concat(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_string_prototype_concat(vm, receiver, args, count, target, callee);
}
const MalNativeFunctionCallback mal_identity_mal_builtin_string_prototype_concat =
    mal_builtin_string_prototype_concat;
MalValue mal_known_native_mal_builtin_string_prototype_ends_with(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_string_prototype_ends_with(vm, receiver, args, count, target, callee);
}
const MalNativeFunctionCallback mal_identity_mal_builtin_string_prototype_ends_with =
    mal_builtin_string_prototype_ends_with;
MalValue mal_known_native_mal_builtin_string_prototype_includes(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_string_prototype_includes(vm, receiver, args, count, target, callee);
}
const MalNativeFunctionCallback mal_identity_mal_builtin_string_prototype_includes =
    mal_builtin_string_prototype_includes;
MalValue mal_known_native_mal_builtin_string_prototype_index_of(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_string_prototype_index_of(vm, receiver, args, count, target, callee);
}
const MalNativeFunctionCallback mal_identity_mal_builtin_string_prototype_index_of =
    mal_builtin_string_prototype_index_of;
MalValue mal_known_native_mal_builtin_string_prototype_last_index_of(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_string_prototype_last_index_of(vm, receiver, args, count, target, callee);
}
const MalNativeFunctionCallback mal_identity_mal_builtin_string_prototype_last_index_of =
    mal_builtin_string_prototype_last_index_of;
MalValue mal_known_native_mal_builtin_string_prototype_locale_compare(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_string_prototype_locale_compare(vm, receiver, args, count, target, callee);
}
const MalNativeFunctionCallback mal_identity_mal_builtin_string_prototype_locale_compare =
    mal_builtin_string_prototype_locale_compare;
MalValue mal_known_native_mal_builtin_string_prototype_match(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_string_prototype_match(vm, receiver, args, count, target, callee);
}
const MalNativeFunctionCallback mal_identity_mal_builtin_string_prototype_match =
    mal_builtin_string_prototype_match;
MalValue mal_known_native_mal_builtin_string_prototype_match_all(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_string_prototype_match_all(vm, receiver, args, count, target, callee);
}
const MalNativeFunctionCallback mal_identity_mal_builtin_string_prototype_match_all =
    mal_builtin_string_prototype_match_all;
MalValue mal_known_native_mal_builtin_string_prototype_normalize(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_string_prototype_normalize(vm, receiver, args, count, target, callee);
}
const MalNativeFunctionCallback mal_identity_mal_builtin_string_prototype_normalize =
    mal_builtin_string_prototype_normalize;
MalValue mal_known_native_mal_builtin_string_prototype_pad_end(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_string_prototype_pad_end(vm, receiver, args, count, target, callee);
}
const MalNativeFunctionCallback mal_identity_mal_builtin_string_prototype_pad_end =
    mal_builtin_string_prototype_pad_end;
MalValue mal_known_native_mal_builtin_string_prototype_pad_start(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_string_prototype_pad_start(vm, receiver, args, count, target, callee);
}
const MalNativeFunctionCallback mal_identity_mal_builtin_string_prototype_pad_start =
    mal_builtin_string_prototype_pad_start;
MalValue mal_known_native_mal_builtin_string_prototype_repeat(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_string_prototype_repeat(vm, receiver, args, count, target, callee);
}
const MalNativeFunctionCallback mal_identity_mal_builtin_string_prototype_repeat =
    mal_builtin_string_prototype_repeat;
MalValue mal_known_native_mal_builtin_string_prototype_replace(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_string_prototype_replace(vm, receiver, args, count, target, callee);
}
const MalNativeFunctionCallback mal_identity_mal_builtin_string_prototype_replace =
    mal_builtin_string_prototype_replace;
MalValue mal_known_native_mal_builtin_string_prototype_replace_all(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_string_prototype_replace_all(vm, receiver, args, count, target, callee);
}
const MalNativeFunctionCallback mal_identity_mal_builtin_string_prototype_replace_all =
    mal_builtin_string_prototype_replace_all;
MalValue mal_known_native_mal_builtin_string_prototype_search(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_string_prototype_search(vm, receiver, args, count, target, callee);
}
const MalNativeFunctionCallback mal_identity_mal_builtin_string_prototype_search =
    mal_builtin_string_prototype_search;
MalValue mal_known_native_mal_builtin_string_prototype_slice(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_string_prototype_slice(vm, receiver, args, count, target, callee);
}
const MalNativeFunctionCallback mal_identity_mal_builtin_string_prototype_slice =
    mal_builtin_string_prototype_slice;
MalValue mal_known_native_mal_builtin_string_prototype_split(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_string_prototype_split(vm, receiver, args, count, target, callee);
}
const MalNativeFunctionCallback mal_identity_mal_builtin_string_prototype_split =
    mal_builtin_string_prototype_split;
MalValue mal_known_native_mal_builtin_string_prototype_starts_with(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_string_prototype_starts_with(vm, receiver, args, count, target, callee);
}
const MalNativeFunctionCallback mal_identity_mal_builtin_string_prototype_starts_with =
    mal_builtin_string_prototype_starts_with;
MalValue mal_known_native_mal_builtin_string_prototype_substring(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_string_prototype_substring(vm, receiver, args, count, target, callee);
}
const MalNativeFunctionCallback mal_identity_mal_builtin_string_prototype_substring =
    mal_builtin_string_prototype_substring;
MalValue mal_known_native_mal_builtin_string_prototype_to_lower_case(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_string_prototype_to_lower_case(vm, receiver, args, count, target, callee);
}
const MalNativeFunctionCallback mal_identity_mal_builtin_string_prototype_to_lower_case =
    mal_builtin_string_prototype_to_lower_case;
MalValue mal_known_native_mal_builtin_string_prototype_to_string(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_string_prototype_to_string(vm, receiver, args, count, target, callee);
}
const MalNativeFunctionCallback mal_identity_mal_builtin_string_prototype_to_string =
    mal_builtin_string_prototype_to_string;
MalValue mal_known_native_mal_builtin_string_prototype_to_upper_case(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_string_prototype_to_upper_case(vm, receiver, args, count, target, callee);
}
const MalNativeFunctionCallback mal_identity_mal_builtin_string_prototype_to_upper_case =
    mal_builtin_string_prototype_to_upper_case;
MalValue mal_known_native_mal_builtin_string_prototype_trim(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_string_prototype_trim(vm, receiver, args, count, target, callee);
}
const MalNativeFunctionCallback mal_identity_mal_builtin_string_prototype_trim =
    mal_builtin_string_prototype_trim;
MalValue mal_known_native_mal_builtin_string_prototype_trim_end(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_string_prototype_trim_end(vm, receiver, args, count, target, callee);
}
const MalNativeFunctionCallback mal_identity_mal_builtin_string_prototype_trim_end =
    mal_builtin_string_prototype_trim_end;
MalValue mal_known_native_mal_builtin_string_prototype_trim_start(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_string_prototype_trim_start(vm, receiver, args, count, target, callee);
}
const MalNativeFunctionCallback mal_identity_mal_builtin_string_prototype_trim_start =
    mal_builtin_string_prototype_trim_start;
MalValue mal_known_native_mal_builtin_string_from_char_code(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_string_from_char_code(vm, receiver, args, count, target, callee);
}
const MalNativeFunctionCallback mal_identity_mal_builtin_string_from_char_code =
    mal_builtin_string_from_char_code;
MalValue mal_known_native_mal_builtin_string_from_code_point(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_string_from_code_point(vm, receiver, args, count, target, callee);
}
const MalNativeFunctionCallback mal_identity_mal_builtin_string_from_code_point =
    mal_builtin_string_from_code_point;

#include "vm.h"
MalValue mal_known_native_mal_builtin_string_constructor(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_string_constructor(vm, receiver, args, count, target, callee);
}
MalValue mal_known_native_mal_builtin_string_prototype_at(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_string_prototype_at(vm, receiver, args, count, target, callee);
}
MalValue mal_known_native_mal_builtin_string_prototype_char_at(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_string_prototype_char_at(vm, receiver, args, count, target, callee);
}
MalValue mal_known_native_mal_builtin_string_prototype_char_code_at(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_string_prototype_char_code_at(vm, receiver, args, count, target, callee);
}
MalValue mal_known_native_mal_builtin_string_prototype_code_point_at(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_string_prototype_code_point_at(vm, receiver, args, count, target, callee);
}
MalValue mal_known_native_mal_builtin_string_prototype_concat(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_string_prototype_concat(vm, receiver, args, count, target, callee);
}
MalValue mal_known_native_mal_builtin_string_prototype_ends_with(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_string_prototype_ends_with(vm, receiver, args, count, target, callee);
}
MalValue mal_known_native_mal_builtin_string_prototype_includes(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_string_prototype_includes(vm, receiver, args, count, target, callee);
}
MalValue mal_known_native_mal_builtin_string_prototype_index_of(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_string_prototype_index_of(vm, receiver, args, count, target, callee);
}
MalValue mal_known_native_mal_builtin_string_prototype_last_index_of(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_string_prototype_last_index_of(vm, receiver, args, count, target, callee);
}
MalValue mal_known_native_mal_builtin_string_prototype_locale_compare(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_string_prototype_locale_compare(vm, receiver, args, count, target, callee);
}
MalValue mal_known_native_mal_builtin_string_prototype_match(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_string_prototype_match(vm, receiver, args, count, target, callee);
}
MalValue mal_known_native_mal_builtin_string_prototype_match_all(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_string_prototype_match_all(vm, receiver, args, count, target, callee);
}
MalValue mal_known_native_mal_builtin_string_prototype_normalize(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_string_prototype_normalize(vm, receiver, args, count, target, callee);
}
MalValue mal_known_native_mal_builtin_string_prototype_pad_end(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_string_prototype_pad_end(vm, receiver, args, count, target, callee);
}
MalValue mal_known_native_mal_builtin_string_prototype_pad_start(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_string_prototype_pad_start(vm, receiver, args, count, target, callee);
}
MalValue mal_known_native_mal_builtin_string_prototype_repeat(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_string_prototype_repeat(vm, receiver, args, count, target, callee);
}
MalValue mal_known_native_mal_builtin_string_prototype_replace(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_string_prototype_replace(vm, receiver, args, count, target, callee);
}
MalValue mal_known_native_mal_builtin_string_prototype_replace_all(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_string_prototype_replace_all(vm, receiver, args, count, target, callee);
}
MalValue mal_known_native_mal_builtin_string_prototype_search(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_string_prototype_search(vm, receiver, args, count, target, callee);
}
MalValue mal_known_native_mal_builtin_string_prototype_slice(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_string_prototype_slice(vm, receiver, args, count, target, callee);
}
MalValue mal_known_native_mal_builtin_string_prototype_split(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_string_prototype_split(vm, receiver, args, count, target, callee);
}
MalValue mal_known_native_mal_builtin_string_prototype_starts_with(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_string_prototype_starts_with(vm, receiver, args, count, target, callee);
}
MalValue mal_known_native_mal_builtin_string_prototype_substring(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_string_prototype_substring(vm, receiver, args, count, target, callee);
}
MalValue mal_known_native_mal_builtin_string_prototype_to_lower_case(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_string_prototype_to_lower_case(vm, receiver, args, count, target, callee);
}
MalValue mal_known_native_mal_builtin_string_prototype_to_string(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_string_prototype_to_string(vm, receiver, args, count, target, callee);
}
MalValue mal_known_native_mal_builtin_string_prototype_to_upper_case(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_string_prototype_to_upper_case(vm, receiver, args, count, target, callee);
}
MalValue mal_known_native_mal_builtin_string_prototype_trim(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_string_prototype_trim(vm, receiver, args, count, target, callee);
}
MalValue mal_known_native_mal_builtin_string_prototype_trim_end(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_string_prototype_trim_end(vm, receiver, args, count, target, callee);
}
MalValue mal_known_native_mal_builtin_string_prototype_trim_start(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_string_prototype_trim_start(vm, receiver, args, count, target, callee);
}

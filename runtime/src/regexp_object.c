#include "./regexp_object.h"

#include <stdio.h>

#include "regexp_engine.h"
#include "intrinsics.h"
#include "vm.h"

_Atomic(const MalRegExpEngine *) mal_regexp_engine;

[[noreturn]] void mal_regexp_missing_engine(void) {
    fputs("Maligator internal error: RegExp engine was not retained\n", stderr);
    abort();
}

static bool regexp_policy_refuses(MalVm *vm) {
    if ((vm->engine_policy & MAL_ENGINE_POLICY_NO_REGEXP) == 0) return false;
    mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
        "RegExp is disabled (engine.regexp is false)");
    return true;
}

MalValue mal_regexp_create_optional(MalVm *vm, MalString *pattern, MalString *flags) {
    if (regexp_policy_refuses(vm)) return mal_value_new_undefined();
    return mal_regexp_require_engine()->create(vm, pattern, flags);
}

MalValue mal_regexp_shared_optional(MalVm *vm, MalString *pattern, MalString *flags) {
    if (regexp_policy_refuses(vm)) return mal_value_new_undefined();
    return mal_regexp_require_engine()->shared(vm, pattern, flags);
}

usize mal_regexp_release_matcher(void *matcher) {
    if (matcher == nullptr) return 0;
    return mal_regexp_require_engine()->release(matcher);
}

void mal_regexp_object_init(MalHeap *heap, MalRegExpObject *regexp, MalObject *prototype) {
    static_assert(offsetof(MalRegExpObject, fields) == sizeof(MalObject) + sizeof(void *));
    mal_heap_header_retype(&regexp->object.header, MAL_HEAP_REGEXP_OBJECT);
    mal_heap_copy_payload(&regexp->object, &(MalObject) {
        .extensible = true,
        .storage_kind = MAL_OBJECT_COMPACT,
        // The state of the pattern follows, which growth must never reach.
        .inline_payload_eights = countof(regexp->fields),
        .shape_word = mal_object_shape_word(mal_shape_root(heap), MAL_OBJECT_COMPACT),
    }, sizeof(MalObject));
    regexp->prototype = prototype;
    mal_object_mark_as_prototype(prototype);
    regexp->matcher = nullptr;
    regexp->source = nullptr;
    regexp->flags = nullptr;
    regexp->flag_bits = 0;
    regexp->legacy_features = true;
    regexp->matcher_borrowed = false;
    regexp->source_plain = false;
    // Concurrent helpers may read spare slots, which must not hold stale heap bytes.
    for (usize slot = 0; slot < countof(regexp->fields); slot++) regexp->fields[slot] = MAL_VALUE_UNDEFINED;
    regexp->group_layout = nullptr;
#if MAL_REALMS
    regexp->realm = heap->current_realm;
#endif
}

void mal_regexp_object_clear_group_layout(MalRegExpObject *regexp) {
    MalRegExpGroupLayout *layout = regexp->group_layout;
    if (layout != nullptr && layout->count != 0 && --layout->refs == 0) free(layout);
    regexp->group_layout = nullptr;
}

MalRegExpObject *mal_regexp_object_new(MalHeap *heap, MalObject *prototype) {
    MalRegExpObject *regexp = mal_heap_alloc(heap, sizeof(MalRegExpObject), MAL_HEAP_REGEXP_OBJECT);
    mal_regexp_object_init(heap, regexp, prototype);
    return regexp;
}

void mal_regexp_string_iterator_object_init(
    MalHeap *heap, MalRegExpStringIteratorObject *iterator, MalObject *prototype, MalValue regexp, MalString *string,
    bool global, bool unicode
) {
    mal_object_init_deferred(heap, &iterator->object, prototype);
    iterator->regexp = regexp;
    iterator->string = string;
    iterator->global = global;
    iterator->unicode = unicode;
    iterator->done = false;
}

MalRegExpStringIteratorObject *mal_regexp_string_iterator_object_new(
    MalHeap *heap, MalObject *prototype, MalValue regexp, MalString *string, bool global, bool unicode
) {
    MalRegExpStringIteratorObject *iterator =
        mal_heap_alloc(heap, sizeof(MalRegExpStringIteratorObject), MAL_HEAP_REGEXP_STRING_ITERATOR_OBJECT);
    mal_regexp_string_iterator_object_init(heap, iterator, prototype, regexp, string, global, unicode);
    return iterator;
}

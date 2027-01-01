#include "layout.h"

#include "./heap_string.h"
#include "./heap_symbol.h"
#include "./object.h"

__attribute__((weak, visibility("hidden"))) const MalLayouts mal_layouts = {0};

static const MalLayoutNode *mal_layout_node(u32 number) {
    const u32 place = number >= MAL_LAYOUT_FIRST_KEPT
        ? mal_layouts.count + (number - MAL_LAYOUT_FIRST_KEPT) : number - 1;
    return &mal_layouts.nodes[place];
}

const MalLayoutType *mal_layout_types(u32 number) {
    if (number < MAL_LAYOUT_FIRST_KEPT) return nullptr;
    const MalLayoutNode *node = mal_layout_node(number);
    if (node->types == 0) return nullptr;
    const void *types = &mal_layouts.nodes[mal_layouts.count + mal_layouts.kept_count];
    return (const MalLayoutType *) types + (node->types - 1);
}

bool mal_layout_admits(const MalLayoutType *type, MalValue value) {
    if (!mal_value_is_object(value)) return type->optional || value == MAL_VALUE_VACANT;
    if (mal_value_heap_type(value) != MAL_HEAP_OBJECT) return false;
    // Its own number goes when it gets an accessor, but the slots in its cell stay what they are.
    const MalShape *shape = mal_object_shape(mal_value_to_object(value));
    const MalShape *root = shape == nullptr ? nullptr : shape->tree_root;
    return root != nullptr && (u32) root->layout - type->first < type->count;
}

const MalLayoutType *mal_layout_type_of(const MalShape *shape, u32 slot) {
    const MalLayoutType *type = shape->tree_root == nullptr ? nullptr : mal_layout_types(shape->tree_root->layout);
    if (type == nullptr) return nullptr;
    while (type->slot != MAL_LAYOUT_NO_SLOT && type->slot != slot) type++;
    return type->slot == slot ? type : nullptr;
}

bool mal_layout_types_slot(const MalShape *shape, u32 slot) {
    return mal_layout_type_of(shape, slot) != nullptr;
}

/*
 * The name of a key as a layout has it, or null for one that none has. The names of private
 * fields start with what no string does that a layout has.
 */
static MalString *mal_layout_name_of(MalValue key) {
    if (!mal_value_is_string(key)) return mal_symbol_private_text(mal_value_to_symbol(key));
    MalString *name = mal_value_to_string(key);
    const bool is_private = mal_string_length(name) != 0 && mal_string_code_unit_at(name, 0) == MAL_LAYOUT_PRIVATE;
    return is_private ? nullptr : name;
}

static bool mal_layout_names(const MalLayoutNode *node, MalString *name) {
    if (mal_string_length(name) != node->length) return false;
    const u8 *expected = (const u8 *) &mal_layouts + node->name;
    for (u32 index = 0; index < node->length; index++) {
        if (mal_string_code_unit_at(name, index) != expected[index]) return false;
    }
    return true;
}

static bool mal_layout_has(const MalLayoutNode *node, const MalShapeProp *prop) {
    if (node->length == 0)
        return mal_value_is_symbol(prop->key) && mal_symbol_is_private(mal_value_to_symbol(prop->key));
    MalString *name = mal_shape_row_is_plain(prop) ? mal_layout_name_of(prop->key) : nullptr;
    return name != nullptr && mal_layout_names(node, name);
}

u16 mal_layout_after(const MalShape *shape, u32 number) {
    const MalLayoutNode *known = number == 0 ? nullptr : mal_layout_node(number);
    // A property only goes on with a layout from the slot after those of that.
    if ((known == nullptr ? 0 : known->field_count) != mal_shape_last_slot(shape)) return (u16) number;
    // Slots that are kept for names can have been filled before the one at hand.
    for (;;) {
        const MalShapeProp *prop = mal_shape_prop_in(shape, known == nullptr ? 0 : known->field_count);
        if (prop == nullptr) return (u16) number;
        const u32 end = known == nullptr ? mal_layouts.count + 1 : known->end;
        u32 next = number + 1;
        while (next < end && !mal_layout_has(mal_layout_node(next), prop)) next = mal_layout_node(next)->end;
        if (next >= end) return (u16) number;
        number = next;
        known = mal_layout_node(number);
    }
}

/*
 * Where `name` comes relative to what a layout of kept slots has from byte `at` of its text on:
 * zero when that is this name, whatever follows. A comma is before anything that a name has.
 */
static i32 mal_layout_compare_name(const MalLayoutNode *node, u32 at, MalString *name) {
    const u8 *text = (const u8 *) &mal_layouts + node->name;
    const u32 length = mal_string_length(name);
    for (u32 index = 0; index < length; index++, at++) {
        if (at >= node->length || text[at] == ',') return 1;
        const u32 unit = mal_string_code_unit_at(name, index);
        if (unit != text[at]) return unit < text[at] ? -1 : 1;
    }
    return at == node->length || text[at] == ',' ? 0 : -1;
}

/* The first from `low` up to `high` that doesn't come before `name`, or that comes behind it. */
static MAL_RARELY_RUN u32 mal_layout_bound(u32 low, u32 high, u32 at, MalString *name, bool is_behind) {
    while (low < high) {
        const u32 middle = (low + high) / 2;
        const i32 order = mal_layout_compare_name(mal_layout_node(middle), at, name);
        if (order > 0 || (order == 0 && is_behind)) low = middle + 1;
        else high = middle;
    }
    return low;
}

static MAL_RARELY_RUN void mal_layout_search_name(MalLayoutSearch *search, MalValue key) {
    if (search->first >= search->end) return;
    MalString *name = mal_layout_name_of(key);
    if (name == nullptr) {
        search->first = search->end;
        return;
    }
    const u32 at = search->length + 1;
    search->first = mal_layout_bound(search->first, search->end, at, name, false);
    search->length = at + mal_string_length(name);
    if (search->first == search->end) return;
    const MalLayoutNode *node = mal_layout_node(search->first);
    if (mal_layout_compare_name(node, at, name) != 0) {
        search->end = search->first;
    } else if (node->length == search->length) {
        search->number = search->first++;
        search->end = node->end;
    } else {
        search->end = mal_layout_bound(search->first + 1, search->end, at, name, true);
    }
}

/* The search with the names that the empty `shape` keeps slots for. */
static MalLayoutSearch mal_layout_search(const MalShape *shape) {
    const u32 number = shape->layout == 0 ? MAL_LAYOUT_FIRST_KEPT : shape->layout;
    const MalLayoutNode *node = mal_layout_node(number);
    MalLayoutSearch search = {
        .number = shape->layout, .first = number + 1, .end = node->end,
        .length = shape->layout == 0 ? 0 : node->length,
    };
    for (u32 slot = node->field_count; slot < shape->slot_end; slot++)
        mal_layout_search_name(&search, shape->props[slot].key);
    return search;
}

MAL_RARELY_RUN u16 mal_layout_keeping(
    MalLayoutSearch *search, const MalShape *shape, MalValue key, const MalShape *next
) {
    if (mal_layouts.kept_count == 0) return 0;
    if (search->shape != shape) *search = mal_layout_search(shape);
    mal_layout_search_name(search, key);
    // Behind types that no layout has, the names alone can still lead to one.
    const bool is_closed_for_nothing = next->slot_end == shape->slot_end && search->number == shape->layout;
    search->shape = is_closed_for_nothing ? nullptr : next;
    return (u16) search->number;
}

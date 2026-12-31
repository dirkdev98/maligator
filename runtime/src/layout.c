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

static bool mal_layout_names(const MalLayoutNode *node, MalValue key) {
    MalString *name = mal_value_to_string(key);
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
    if (!mal_value_is_string(prop->key) || !mal_shape_attrs_are_default(prop->attrs)) return false;
    return mal_layout_names(node, prop->key);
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
 * Where the names from slot `from` on, and `closing` behind them, come relative to a layout of
 * kept slots, from byte `at` of its text on. A comma is before anything that a name has.
 */
static i32 mal_layout_compare(
    const MalLayoutNode *node, u32 at, const MalShapeProp *kept, u32 from, u32 count, MalValue closing
) {
    const u8 *text = (const u8 *) &mal_layouts + node->name;
    for (u32 slot = from; slot <= count; slot++) {
        const MalValue key = slot < count ? kept[slot].key : closing;
        if (key == 0) break;
        if (at == node->length) return 1;
        if (text[at++] != ',') return -1;
        MalString *name = mal_value_to_string(key);
        const u32 length = mal_string_length(name);
        for (u32 index = 0; index < length; index++, at++) {
            if (at == node->length || text[at] == ',') return 1;
            const u32 unit = mal_string_code_unit_at(name, index);
            if (unit != text[at]) return unit < text[at] ? -1 : 1;
        }
    }
    return at == node->length ? 0 : -1;
}

u16 mal_layout_keeping(u32 number, const MalShapeProp *kept, u32 count, MalValue closing) {
    if (mal_layouts.kept_count == 0) return 0;
    const u32 before = number == 0 ? MAL_LAYOUT_FIRST_KEPT : number;
    const MalLayoutNode *known = mal_layout_node(before);
    const u32 at = number == 0 ? 0 : known->length;
    u32 low = before + 1;
    for (u32 high = known->end; low < high;) {
        const u32 middle = (low + high) / 2;
        const i32 order = mal_layout_compare(mal_layout_node(middle), at, kept, known->field_count, count, closing);
        if (order == 0) return (u16) middle;
        if (order > 0) low = middle + 1;
        else high = middle;
    }
    return (u16) number;
}

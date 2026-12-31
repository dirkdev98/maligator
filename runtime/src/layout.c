#include "layout.h"

#include "./heap_string.h"
#include "./heap_symbol.h"

__attribute__((weak, visibility("hidden"))) const MalLayouts mal_layouts = {0};

static const MalLayoutNode *mal_layout_node(u32 number) {
    return &mal_layouts.nodes[number - 1];
}

static bool mal_layout_has(const MalLayoutNode *node, const MalShapeProp *prop) {
    if (node->length == 0)
        return mal_value_is_symbol(prop->key) && mal_symbol_is_private(mal_value_to_symbol(prop->key));
    if (!mal_value_is_string(prop->key) || !mal_shape_attrs_are_default(prop->attrs)) return false;
    const MalString *name = mal_value_to_string(prop->key);
    if (mal_string_length(name) != node->length) return false;
    const u8 *expected = (const u8 *) &mal_layouts + node->name;
    for (u32 index = 0; index < node->length; index++) {
        if (mal_string_code_unit_at(name, index) != expected[index]) return false;
    }
    return true;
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

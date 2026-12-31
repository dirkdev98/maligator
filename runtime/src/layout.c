#include "layout.h"

#include "./heap_string.h"
#include "./heap_symbol.h"

__attribute__((weak, visibility("hidden"))) const MalLayouts mal_layouts = {0};

static const MalLayoutNode *mal_layout_node(u32 number) {
    return &mal_layouts.nodes[number - 1];
}

static bool mal_layout_adds(const MalLayoutNode *node, MalKey key, u8 attrs) {
    if (node->length == 0)
        return mal_value_is_symbol(key.value) && mal_symbol_is_private(mal_value_to_symbol(key.value));
    if (key.kind != MAL_KEY_STRING || !mal_shape_attrs_are_default(attrs)) return false;
    const MalString *name = mal_value_to_string(key.value);
    if (mal_string_length(name) != node->length) return false;
    const u8 *expected = (const u8 *) &mal_layouts + node->name;
    for (u32 index = 0; index < node->length; index++) {
        if (mal_string_code_unit_at(name, index) != expected[index]) return false;
    }
    return true;
}

u16 mal_layout_after(const MalShape *shape, MalKey key, u8 attrs) {
    const u32 number = shape->layout;
    const MalLayoutNode *known = number == 0 ? nullptr : mal_layout_node(number);
    // Once a shape has a property that no layout goes on with, it stays with the last one.
    if ((known == nullptr ? 0 : known->field_count) != shape->inline_count) return (u16) number;
    const u32 end = known == nullptr ? mal_layouts.count + 1 : known->end;
    for (u32 next = number + 1; next < end; next = mal_layout_node(next)->end)
        if (mal_layout_adds(mal_layout_node(next), key, attrs)) return (u16) next;
    return (u16) number;
}

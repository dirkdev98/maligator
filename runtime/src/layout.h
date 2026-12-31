#pragma once

#include "./defaults.h"
#include "shape.h"

/**
 * One of the orders of fields that the compiled code of a program looks for: the names of a
 * shorter one, or of none, and one more. Its number is its place in the table, from one. The
 * layouts that go on with it have the numbers right after its own. So one comparison of a
 * range with the number of an object tells whether that has the fields of a layout, each as
 * plain data and where the layout has it, whatever other fields the object has. A private name
 * only takes its place, since no code reads one by a layout.
 */
typedef struct MalLayoutNode {
    /** ASCII, this many bytes from the start of the table. */
    u32 name;
    /** Zero stands for any private name. */
    u16 length;
    /** The number after those of the layouts that go on with this one. */
    u16 end;
    u16 field_count;
    u16 reserved;
} MalLayoutNode;

typedef struct MalLayouts {
    u32 count;
    MalLayoutNode nodes[];
} MalLayouts;

/** The layouts of the program, which defines this when it has any. */
extern __attribute__((visibility("hidden"))) const MalLayouts mal_layouts;

/** The number of the layout that `shape` starts with, when that was `number` before its last property. */
u16 mal_layout_after(const MalShape *shape, u32 number);

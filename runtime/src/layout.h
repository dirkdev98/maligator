#pragma once

#include "./defaults.h"
#include "shape.h"

/**
 * One of the orders of fields that the compiled code of a program looks for: the names of a
 * shorter one, or of none, and one more. Its number is its place in the table, from one. The
 * layouts that go on with it have the numbers right after its own. So one comparison of a
 * range with the number of an object tells whether that has the fields of a layout, each as
 * plain data and where the layout has it, whatever other fields the object has. A private name
 * that has no text only takes its place, since no code reads one by a layout.
 */
typedef struct MalLayoutNode {
    /**
     * ASCII, this many bytes from the start of the table. A layout of kept slots has all of its
     * names there, each behind a comma, since only what objects are made with has a number then.
     */
    u32 name;
    /** Zero stands for any private name without a text, and `MAL_LAYOUT_KEPT` for no name. */
    u16 length;
    /** The number after those of the layouts that go on with this one. */
    u16 end;
    u16 field_count;
    /** The place of the first of its types, from one, or zero when it has none. */
    u16 types;
} MalLayoutNode;

/**
 * What a kept slot can hold: an object with a layout from `first` on, of which there are
 * `count`. See `mal_object_check_types`.
 */
typedef struct MalLayoutType {
    /** `MAL_LAYOUT_NO_SLOT` behind the last type of a layout. */
    u16 slot;
    u16 first;
    u16 count;
    /** Whether it can also hold what is no object. */
    u16 optional;
} MalLayoutType;

#define MAL_LAYOUT_NO_SLOT UINT16_MAX

/**
 * The length of the node without a name that comes before the layouts of kept slots. An object
 * has such a number for the slots that it keeps, whether it has all of the names or not, and
 * for as long as it lives. See `mal_object_kept_slots`.
 */
#define MAL_LAYOUT_KEPT UINT16_MAX

typedef struct MalLayouts {
    /** How many have the numbers from one on, and how many those from `MAL_LAYOUT_FIRST_KEPT`. */
    u32 count;
    u32 kept_count;
    /** The latter come behind the others, and the types behind all of them. */
    MalLayoutNode nodes[];
} MalLayouts;

/** The layouts of the program, which defines this when it has any. */
extern __attribute__((visibility("hidden"))) const MalLayouts mal_layouts;

/** The number of the layout that `shape` starts with, when that was `number` before its last property. */
u16 mal_layout_after(const MalShape *shape, u32 number);

/**
 * The layouts of kept slots that start with the names of an empty shape, while it gets one
 * after another. Each name only narrows them down, however many came before it. Zeroed, it
 * stands for no shape yet.
 */
typedef struct MalLayoutSearch {
    const MalShape *shape;
    /** The longest layout that has nothing but the names so far, or zero. */
    u32 number;
    /** The range of numbers of those that go on. */
    u32 first;
    u32 end;
    /** How much of the text of a layout the names so far are. */
    u32 length;
} MalLayoutSearch;

/**
 * The number of `next`, which is the empty `shape` with a slot for the name `key`, or with the
 * types in it that close a layout. The search goes on from there, and starts over when it
 * stands for another shape than `shape`.
 */
u16 mal_layout_keeping(MalLayoutSearch *search, const MalShape *shape, MalValue key, const MalShape *next);

/** The types of the slots that an object with this number keeps, or null. */
const MalLayoutType *mal_layout_types(u32 number);

/** The type of what objects of `shape` have in `slot`, or null. */
const MalLayoutType *mal_layout_type_of(const MalShape *shape, u32 slot);

/** Whether a slot of this type can hold `value`. */
bool mal_layout_admits(const MalLayoutType *type, MalValue value);

/**
 * Whether what objects of `shape` have in `slot` has a type. Compiled code writes a field that a
 * site remembers without a look at the value, so no store remembers one of those.
 */
bool mal_layout_types_slot(const MalShape *shape, u32 slot);

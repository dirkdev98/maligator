#pragma once

#include "./defaults.h"
#include "heap.h"

typedef struct MalString MalString;

typedef struct MalSymbol {
    MalHeapHeader header;

    /**
     * Set for symbols created through the Symbol.for registry: keyFor
     * answers with the description, and CanBeHeldWeakly excludes them.
     */
    u32 registered : 1;

    /**
     * Set for the synthetic symbols that back private class members. They key
     * own properties just like ordinary symbols but stay hidden from
     * reflection (getOwnPropertySymbols / getOwnPropertyDescriptors).
     */
    u32 is_private : 1;

    /**
     * Set once a full shape evicted this private name: its class outgrows shape
     * slots, so later instances install it straight into their private table.
     */
    u32 private_table_resident : 1;

    /**
     * Set for the well-known symbols. The VM's intrinsics keep them alive for its
     * lifetime, so untraced property cache rows may key on them as on atoms.
     */
    u32 well_known : 1;

    /**
     * Set once this public symbol keys a shape transition. The heap's transition tree
     * keeps its keys for the heap's lifetime, so untraced property cache rows may key
     * on it as on atoms, and a symbol without it is in no shape.
     */
    u32 shape_resident : 1;

    // A truncated 1-based shape slot or table entry index, validated against each receiver.
    u32 private_entry_hint : 27;

    union {
        /** Of a symbol that is no private name. */
        MalString *description;

        /**
         * Of a private name: a shape whose property `private_entry_hint - 1` it keys, or null.
         * Whoever sets the hint sets this with it, and machine code goes by the pair. A
         * shape lives as long as its heap.
         */
        const struct MalShape *private_shape;
    };
} MalSymbol;

static_assert(sizeof(MalSymbol) <= 16, "MalSymbol outgrew its 16-byte size class");

/**
 * Allocate and initialize a new symbol.
 */
MalSymbol *mal_symbol_new(MalHeap *heap, MalString *description);

/**
 * Return the symbol description, or NULL when absent.
 */
MalString *mal_symbol_description(const MalSymbol *symbol);

/**
 * Allocate a fresh private-member symbol (no description, hidden from
 * reflection). Each call yields a distinct identity.
 */
MalSymbol *mal_symbol_new_private(MalHeap *heap);

/** Remembers where a private name was found: in `shape`, or in a table without one. */
static inline void mal_symbol_set_private_hint(
    MalSymbol *symbol, const struct MalShape *shape, u32 hint
) {
    symbol->private_entry_hint = hint;
    symbol->private_shape = shape;
}

/**
 * Return whether the symbol backs a private class member.
 */
bool mal_symbol_is_private(const MalSymbol *symbol);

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

    /** Set for the private name that a text of the program stands for, see `MalNamedSymbol`. */
    u32 is_named : 1;

    // A truncated 1-based shape slot or table entry index, validated against each receiver.
    u32 private_entry_hint : 26;

    union {
        /** Of a symbol that is no private name. */
        MalString *description;

        /**
         * Of a private name: the word of a shape whose property `private_entry_hint - 1` it keys, or zero.
         * Whoever sets the hint sets this with it, and machine code goes by the pair. A
         * shape lives as long as its heap.
         */
        uptr private_shape;
    };
} MalSymbol;

static_assert(sizeof(MalSymbol) <= 16, "MalSymbol outgrew its 16-byte size class");

/** Whether the symbol lives as long as the VM for a reason of its own, so that an untraced row can know it by its address. */
static inline bool mal_symbol_stays(const MalSymbol *symbol) {
    return symbol->well_known || symbol->registered || symbol->shape_resident;
}

/** A private name with the atom that the program has for it, which lives as long as the heap. */
typedef struct MalNamedSymbol {
    MalSymbol symbol;
    MalString *text;
} MalNamedSymbol;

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

/** The same for a private name that `text` stands for, which the layouts of a program go by. */
MalSymbol *mal_symbol_new_private_named(MalHeap *heap, MalString *text);

/** That text, or null for any other symbol. */
static inline MalString *mal_symbol_private_text(const MalSymbol *symbol) {
    return symbol->is_named ? ((const MalNamedSymbol *) symbol)->text : nullptr;
}

/** Remembers where a private name was found: in the shape of `shape_word`, or in a table without one. */
static inline void mal_symbol_set_private_hint(MalSymbol *symbol, uptr shape_word, u32 hint) {
    symbol->private_entry_hint = hint;
    symbol->private_shape = shape_word;
}

/**
 * Return whether the symbol backs a private class member.
 */
bool mal_symbol_is_private(const MalSymbol *symbol);

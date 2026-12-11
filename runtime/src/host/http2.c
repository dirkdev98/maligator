#include "http2.h"

#include <stdlib.h>
#include <string.h>

#include "hpack_tables.h"
#include "monotonic_clock.h"

#define H2_FRAME_HEADER 9
#define H2_PREFACE "PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n"
#define H2_PREFACE_LENGTH 24
#define H2_INITIAL_BUCKETS 64
#define HPACK_ENTRY_OVERHEAD 32

/*
 * Fixed limits on what a peer can make the session do, from nghttp2's defaults, which
 * Node and undici inherit; MalH2Options carries the ones Node lets callers tune. Each
 * failure sends the GOAWAY code Node sends for it.
 */
/* Acknowledgements and resets the peer's frames demanded that are still unwritten
 * (nghttp2 max_outbound_ack). A peer that keeps asking without reading the output
 * would otherwise grow it without bound: CVE-2019-9512, 9514 and 9515. */
#define H2_MAX_REACTIVE_FRAMES 1000u
/* nghttp2 max_continuations. Empty CONTINUATION frames cost the peer nothing and
 * otherwise hold the header block open forever (CVE-2024-27316). */
#define H2_MAX_CONTINUATIONS 8u
/* What a stream costs against max_memory. Node charges its native stream state, about
 * 0.75 KiB, so a flat 1 KiB admits a similar number of streams for the same budget. */
#define H2_STREAM_MEMORY 1024u

enum {
    H2_DATA = 0x0,
    H2_HEADERS = 0x1,
    H2_PRIORITY = 0x2,
    H2_RST_STREAM = 0x3,
    H2_SETTINGS = 0x4,
    H2_PUSH_PROMISE = 0x5,
    H2_PING = 0x6,
    H2_GOAWAY = 0x7,
    H2_WINDOW_UPDATE = 0x8,
    H2_CONTINUATION = 0x9,
};

enum {
    H2_FLAG_END_STREAM = 0x1,
    H2_FLAG_ACK = 0x1,
    H2_FLAG_END_HEADERS = 0x4,
    H2_FLAG_PADDED = 0x8,
    H2_FLAG_PRIORITY = 0x20,
};

/* ---------------------------------------------------------------------------
 * HPACK
 * --------------------------------------------------------------------------- */

typedef struct HpackEntry {
    byte *name;
    byte *value;
    u32 name_length;
    u32 value_length;
} HpackEntry;

/* Newest entry first: index 0 of the ring is HPACK dynamic index 62. */
typedef struct HpackTable {
    HpackEntry *entries;
    usize capacity;
    usize head;
    usize count;
    usize size;
    usize max_size;
} HpackTable;

struct MalHpackDecoder {
    HpackTable table;
    /* The bound our SETTINGS_HEADER_TABLE_SIZE allows a size update to reach. */
    usize protocol_max;
};

struct MalHpackEncoder {
    HpackTable table;
    /* The smallest size the peer allowed since the last block, which a size
     * update must announce before any larger one (RFC 7541 section 4.2). */
    usize pending_min;
    usize pending_max;
    bool update_pending;
    /* Never grow beyond this, even when the peer allows more. */
    usize cap;
};

static usize hpack_entry_size(u32 name_length, u32 value_length) {
    return (usize) name_length + value_length + HPACK_ENTRY_OVERHEAD;
}

static HpackEntry *hpack_table_at(HpackTable *table, usize index) {
    return &table->entries[(table->head + index) % table->capacity];
}

static void hpack_table_evict_one(HpackTable *table) {
    HpackEntry *last = hpack_table_at(table, table->count - 1);
    table->size -= hpack_entry_size(last->name_length, last->value_length);
    free(last->name);
    last->name = last->value = nullptr;
    table->count--;
}

static void hpack_table_resize(HpackTable *table, usize max_size) {
    table->max_size = max_size;
    while (table->count > 0 && table->size > table->max_size) hpack_table_evict_one(table);
}

/* Inserts a copy; an entry larger than the table empties it (section 4.4). */
static bool hpack_table_add(HpackTable *table, const byte *name, u32 name_length, const byte *value,
    u32 value_length) {
    usize entry_size = hpack_entry_size(name_length, value_length);
    while (table->count > 0 && table->size + entry_size > table->max_size) hpack_table_evict_one(table);
    if (entry_size > table->max_size) return true;
    if (table->count == table->capacity) {
        usize capacity = table->capacity == 0 ? 16 : table->capacity * 2;
        HpackEntry *entries = calloc(capacity, sizeof(*entries));
        if (entries == nullptr) return false;
        for (usize i = 0; i < table->count; i++) entries[i] = *hpack_table_at(table, i);
        free(table->entries);
        table->entries = entries;
        table->capacity = capacity;
        table->head = 0;
    }
    byte *storage = malloc((usize) name_length + value_length + 1);
    if (storage == nullptr) return false;
    if (name_length) memcpy(storage, name, name_length);
    if (value_length) memcpy(storage + name_length, value, value_length);
    table->head = (table->head + table->capacity - 1) % table->capacity;
    *hpack_table_at(table, 0) = (HpackEntry) {
        .name = storage, .value = storage + name_length, .name_length = name_length, .value_length = value_length};
    table->count++;
    table->size += entry_size;
    return true;
}

static void hpack_table_free(HpackTable *table) {
    while (table->count > 0) hpack_table_evict_one(table);
    free(table->entries);
    table->entries = nullptr;
    table->capacity = 0;
}

/* Index 1..61 is static, 62.. dynamic. */
static bool hpack_lookup(HpackTable *table, u64 index, const byte **name, u32 *name_length, const byte **value,
    u32 *value_length) {
    if (index == 0) return false;
    if (index <= countof(HPACK_STATIC)) {
        *name = HPACK_STATIC[index - 1].name;
        *name_length = HPACK_STATIC[index - 1].name_length;
        *value = HPACK_STATIC[index - 1].value;
        *value_length = HPACK_STATIC[index - 1].value_length;
        return true;
    }
    index -= countof(HPACK_STATIC) + 1;
    if (index >= table->count) return false;
    HpackEntry *entry = hpack_table_at(table, (usize) index);
    *name = entry->name;
    *name_length = entry->name_length;
    *value = entry->value;
    *value_length = entry->value_length;
    return true;
}

static bool hpack_read_integer(const u8 **cursor, const u8 *end, u8 prefix_bits, u64 *out) {
    if (*cursor >= end) return false;
    u8 mask = (u8) ((1u << prefix_bits) - 1);
    u64 value = **cursor & mask;
    (*cursor)++;
    if (value < mask) {
        *out = value;
        return true;
    }
    for (u32 shift = 0; shift <= 28; shift += 7) {
        if (*cursor >= end) return false;
        u8 octet = *(*cursor)++;
        value += (u64) (octet & 0x7f) << shift;
        if ((octet & 0x80) == 0) {
            *out = value;
            return true;
        }
    }
    return false;
}

static bool hpack_huffman_decode(const u8 *input, usize length, byte *output, usize *written) {
    u32 code = 0;
    u32 bits = 0;
    usize out = 0;
    for (usize i = 0; i < length; i++) {
        for (i32 bit = 7; bit >= 0; bit--) {
            code = (code << 1) | ((input[i] >> bit) & 1u);
            bits++;
            if (bits > 30) return false;
            u32 count = HPACK_HUFFMAN_COUNT[bits];
            if (count == 0 || code < HPACK_HUFFMAN_FIRST[bits] || code - HPACK_HUFFMAN_FIRST[bits] >= count) continue;
            u16 symbol = HPACK_HUFFMAN_SORTED[HPACK_HUFFMAN_OFFSET[bits] + (code - HPACK_HUFFMAN_FIRST[bits])];
            // A decoded EOS is an error (section 5.2).
            if (symbol == 256) return false;
            output[out++] = (byte) symbol;
            code = 0;
            bits = 0;
        }
    }
    // Padding is a prefix of EOS (all ones) shorter than eight bits.
    if (bits > 7 || code != (1u << bits) - 1) return false;
    *written = out;
    return true;
}

static usize hpack_huffman_length(const byte *input, usize length) {
    u64 bits = 0;
    for (usize i = 0; i < length; i++) bits += HPACK_HUFFMAN_LENGTH[(u8) input[i]];
    return (usize) ((bits + 7) / 8);
}

static void hpack_huffman_encode(const byte *input, usize length, u8 *output) {
    u64 buffer = 0;
    u32 bits = 0;
    usize out = 0;
    for (usize i = 0; i < length; i++) {
        u8 symbol = (u8) input[i];
        buffer = (buffer << HPACK_HUFFMAN_LENGTH[symbol]) | HPACK_HUFFMAN_CODE[symbol];
        bits += HPACK_HUFFMAN_LENGTH[symbol];
        while (bits >= 8) {
            bits -= 8;
            output[out++] = (u8) (buffer >> bits);
        }
    }
    if (bits > 0) output[out] = (u8) ((buffer << (8 - bits)) | (0xffu >> bits));
}

/* A string literal; a Huffman string decodes into `scratch`, which holds at
 * least 8/5 of the remaining block (the shortest code is five bits). */
static bool hpack_read_string(const u8 **cursor, const u8 *end, byte *scratch, const byte **out, u32 *out_length) {
    if (*cursor >= end) return false;
    bool huffman = (**cursor & 0x80) != 0;
    u64 length;
    if (!hpack_read_integer(cursor, end, 7, &length) || length > (u64) (end - *cursor)) return false;
    if (!huffman) {
        *out = (const byte *) *cursor;
        *out_length = (u32) length;
        *cursor += length;
        return true;
    }
    usize written = 0;
    if (!hpack_huffman_decode(*cursor, (usize) length, scratch, &written)) return false;
    *cursor += length;
    *out = scratch;
    *out_length = (u32) written;
    return true;
}

MalHpackDecoder *mal_hpack_decoder_new(u32 max_table_size) {
    MalHpackDecoder *decoder = calloc(1, sizeof(*decoder));
    if (decoder == nullptr) return nullptr;
    decoder->table.max_size = max_table_size;
    decoder->protocol_max = max_table_size;
    return decoder;
}

void mal_hpack_decoder_free(MalHpackDecoder *decoder) {
    if (decoder == nullptr) return;
    hpack_table_free(&decoder->table);
    free(decoder);
}

typedef struct HpackFieldList {
    MalH2Field *fields;
    usize count;
    usize capacity;
    byte *bytes;
    usize length;
    usize bytes_capacity;
} HpackFieldList;

static bool hpack_list_push(HpackFieldList *list, const byte *name, u32 name_length, const byte *value,
    u32 value_length, bool sensitive) {
    if (list->count == list->capacity) {
        usize capacity = list->capacity == 0 ? 16 : list->capacity * 2;
        MalH2Field *fields = realloc(list->fields, capacity * sizeof(*fields));
        if (fields == nullptr) return false;
        list->fields = fields;
        list->capacity = capacity;
    }
    usize needed = (usize) name_length + value_length;
    if (list->length + needed > list->bytes_capacity) {
        usize capacity = list->bytes_capacity == 0 ? 256 : list->bytes_capacity;
        while (capacity < list->length + needed) capacity *= 2;
        byte *bytes = realloc(list->bytes, capacity);
        if (bytes == nullptr) return false;
        list->bytes = bytes;
        list->bytes_capacity = capacity;
    }
    // Offsets for now; rebased onto one allocation once the block is decoded.
    list->fields[list->count++] = (MalH2Field) {
        .name = (const byte *) (uptr) list->length, .name_length = name_length,
        .value = (const byte *) (uptr) (list->length + name_length), .value_length = value_length,
        .sensitive = sensitive};
    if (name_length) memcpy(list->bytes + list->length, name, name_length);
    if (value_length) memcpy(list->bytes + list->length + name_length, value, value_length);
    list->length += needed;
    return true;
}

/* Packs fields and their bytes into one allocation so a single free releases both. */
static MalH2Field *hpack_list_finish(HpackFieldList *list) {
    usize fields_size = list->count * sizeof(MalH2Field);
    MalH2Field *packed = malloc(fields_size + list->length + 1);
    if (packed == nullptr) return nullptr;
    byte *bytes = (byte *) packed + fields_size;
    if (list->length) memcpy(bytes, list->bytes, list->length);
    for (usize i = 0; i < list->count; i++) {
        packed[i] = list->fields[i];
        packed[i].name = bytes + (uptr) list->fields[i].name;
        packed[i].value = bytes + (uptr) list->fields[i].value;
    }
    return packed;
}

typedef enum HpackLimit {
    HPACK_WITHIN_LIMITS,
    HPACK_LIST_TOO_LARGE,
    HPACK_TOO_MANY_FIELDS,
} HpackLimit;

/* A list past either limit keeps decoding, so the dynamic table stays in sync, but
 * collects nothing more: a block of one-byte references to a large table entry would
 * otherwise expand to gigabytes. `*exceeded` names the limit it broke first. */
static bool hpack_decode(MalHpackDecoder *decoder, const byte *block, usize length, u32 max_list_size,
    u32 max_fields, MalH2Field **fields, usize *count, HpackLimit *exceeded) {
    const u8 *cursor = (const u8 *) block;
    const u8 *end = cursor + length;
    HpackFieldList list = {0};
    byte *name_scratch = malloc(length * 8 / 5 + 8);
    byte *value_scratch = malloc(length * 8 / 5 + 8);
    bool ok = name_scratch != nullptr && value_scratch != nullptr;
    bool fields_seen = false;
    u64 list_size = 0;
    *exceeded = HPACK_WITHIN_LIMITS;
    while (ok && cursor < end) {
        u8 first = *cursor;
        const byte *name = nullptr;
        const byte *value = nullptr;
        u32 name_length = 0;
        u32 value_length = 0;
        bool indexing = false;
        bool sensitive = false;
        if (first & 0x80) {
            u64 index;
            ok = hpack_read_integer(&cursor, end, 7, &index)
                && hpack_lookup(&decoder->table, index, &name, &name_length, &value, &value_length);
            if (!ok) break;
        } else if ((first & 0xe0) == 0x20) {
            u64 table_size;
            // Size updates may only open a block (section 4.2).
            ok = !fields_seen && hpack_read_integer(&cursor, end, 5, &table_size) && table_size <= decoder->protocol_max;
            if (ok) hpack_table_resize(&decoder->table, (usize) table_size);
            continue;
        } else {
            indexing = (first & 0xc0) == 0x40;
            sensitive = (first & 0xf0) == 0x10;
            u64 index;
            ok = hpack_read_integer(&cursor, end, indexing ? 6 : 4, &index);
            if (!ok) break;
            if (index == 0) {
                ok = hpack_read_string(&cursor, end, name_scratch, &name, &name_length);
            } else {
                const byte *unused;
                u32 unused_length;
                ok = hpack_lookup(&decoder->table, index, &name, &name_length, &unused, &unused_length);
            }
            if (ok) ok = hpack_read_string(&cursor, end, value_scratch, &value, &value_length);
            if (!ok) break;
        }
        fields_seen = true;
        list_size += hpack_entry_size(name_length, value_length);
        if (*exceeded == HPACK_WITHIN_LIMITS) {
            if (list_size > max_list_size) *exceeded = HPACK_LIST_TOO_LARGE;
            else if (list.count >= max_fields) *exceeded = HPACK_TOO_MANY_FIELDS;
            else ok = hpack_list_push(&list, name, name_length, value, value_length, sensitive);
        }
        // The name may point into the table; copy before an insertion can evict it.
        if (ok && indexing) {
            byte *copy = malloc((usize) name_length + 1);
            ok = copy != nullptr;
            if (ok) {
                if (name_length) memcpy(copy, name, name_length);
                ok = hpack_table_add(&decoder->table, copy, name_length, value, value_length);
                free(copy);
            }
        }
    }
    free(name_scratch);
    free(value_scratch);
    if (ok) {
        *fields = hpack_list_finish(&list);
        *count = list.count;
        ok = *fields != nullptr;
    }
    free(list.fields);
    free(list.bytes);
    return ok;
}

bool mal_hpack_decode(MalHpackDecoder *decoder, const byte *block, usize length, u32 max_list_size,
    MalH2Field **fields, usize *count, bool *oversized) {
    HpackLimit exceeded;
    bool ok = hpack_decode(decoder, block, length, max_list_size, MAL_H2_UNLIMITED, fields, count, &exceeded);
    *oversized = exceeded != HPACK_WITHIN_LIMITS;
    return ok;
}

MalHpackEncoder *mal_hpack_encoder_new(u32 max_table_size) {
    MalHpackEncoder *encoder = calloc(1, sizeof(*encoder));
    if (encoder == nullptr) return nullptr;
    encoder->cap = max_table_size;
    encoder->table.max_size = max_table_size;
    return encoder;
}

void mal_hpack_encoder_free(MalHpackEncoder *encoder) {
    if (encoder == nullptr) return;
    hpack_table_free(&encoder->table);
    free(encoder);
}

void mal_hpack_encoder_set_max_table_size(MalHpackEncoder *encoder, u32 table_size) {
    usize effective = table_size < encoder->cap ? table_size : encoder->cap;
    if (!encoder->update_pending) {
        encoder->update_pending = true;
        encoder->pending_min = effective;
    } else if (effective < encoder->pending_min) {
        encoder->pending_min = effective;
    }
    encoder->pending_max = effective;
}

typedef struct HpackOutput {
    byte **bytes;
    usize *length;
    usize *capacity;
} HpackOutput;

static bool hpack_reserve(HpackOutput *out, usize extra) {
    if (*out->length + extra <= *out->capacity) return true;
    usize capacity = *out->capacity == 0 ? 256 : *out->capacity;
    while (capacity < *out->length + extra) capacity *= 2;
    byte *grown = realloc(*out->bytes, capacity);
    if (grown == nullptr) return false;
    *out->bytes = grown;
    *out->capacity = capacity;
    return true;
}

static bool hpack_write_integer(HpackOutput *out, u8 flags, u8 prefix_bits, u64 value) {
    if (!hpack_reserve(out, 11)) return false;
    u8 *cursor = (u8 *) *out->bytes + *out->length;
    u8 mask = (u8) ((1u << prefix_bits) - 1);
    if (value < mask) {
        *cursor++ = flags | (u8) value;
    } else {
        *cursor++ = flags | mask;
        value -= mask;
        while (value >= 0x80) {
            *cursor++ = (u8) ((value & 0x7f) | 0x80);
            value >>= 7;
        }
        *cursor++ = (u8) value;
    }
    *out->length = (usize) (cursor - (u8 *) *out->bytes);
    return true;
}

static bool hpack_write_string(HpackOutput *out, const byte *bytes, u32 length) {
    usize huffman = hpack_huffman_length(bytes, length);
    bool use_huffman = huffman < length;
    usize encoded = use_huffman ? huffman : length;
    if (!hpack_write_integer(out, use_huffman ? 0x80 : 0, 7, encoded) || !hpack_reserve(out, encoded)) return false;
    if (use_huffman) {
        memset(*out->bytes + *out->length, 0, encoded);
        hpack_huffman_encode(bytes, length, (u8 *) *out->bytes + *out->length);
    } else if (length) {
        memcpy(*out->bytes + *out->length, bytes, length);
    }
    *out->length += encoded;
    return true;
}

static bool hpack_bytes_equal(const byte *a, u32 a_length, const byte *b, u32 b_length) {
    return a_length == b_length && (a_length == 0 || memcmp(a, b, a_length) == 0);
}

static bool hpack_name_is(const MalH2Field *field, const char *name) {
    return hpack_bytes_equal(field->name, field->name_length, name, (u32) strlen(name));
}

/* Values that change per request gain nothing from the table and would evict
 * entries that do repeat. Short credentials stay out to resist guessing through
 * compression (RFC 7541 section 7.1.3). */
static bool hpack_should_index(const MalH2Field *field, usize table_max) {
    static const char *const VOLATILE[] = {":path", "content-length", "date", "etag", "if-modified-since",
        "if-none-match", "last-modified", "location", "set-cookie", "age", "content-range", "range"};
    if (hpack_entry_size(field->name_length, field->value_length) > table_max * 3 / 4) return false;
    for (usize i = 0; i < countof(VOLATILE); i++) {
        if (hpack_name_is(field, VOLATILE[i])) return false;
    }
    if ((hpack_name_is(field, "authorization") || hpack_name_is(field, "cookie")) && field->value_length < 20)
        return false;
    return true;
}

bool mal_hpack_encode(MalHpackEncoder *encoder, const MalH2Field *fields, usize count,
    byte **bytes, usize *length, usize *capacity) {
    HpackOutput out = {.bytes = bytes, .length = length, .capacity = capacity};
    if (encoder->update_pending) {
        encoder->update_pending = false;
        if (encoder->pending_min < encoder->table.max_size || encoder->pending_min != encoder->pending_max) {
            hpack_table_resize(&encoder->table, encoder->pending_min);
            if (!hpack_write_integer(&out, 0x20, 5, encoder->pending_min)) return false;
        }
        if (encoder->pending_max != encoder->table.max_size) {
            hpack_table_resize(&encoder->table, encoder->pending_max);
            if (!hpack_write_integer(&out, 0x20, 5, encoder->pending_max)) return false;
        }
    }
    for (usize i = 0; i < count; i++) {
        const MalH2Field *field = &fields[i];
        u64 exact = 0;
        u64 named = 0;
        for (usize s = 0; s < countof(HPACK_STATIC) && exact == 0; s++) {
            if (!hpack_bytes_equal(HPACK_STATIC[s].name, HPACK_STATIC[s].name_length, field->name, field->name_length))
                continue;
            if (named == 0) named = s + 1;
            if (hpack_bytes_equal(HPACK_STATIC[s].value, HPACK_STATIC[s].value_length, field->value,
                    field->value_length)) exact = s + 1;
        }
        for (usize d = 0; d < encoder->table.count && exact == 0; d++) {
            HpackEntry *entry = hpack_table_at(&encoder->table, d);
            if (!hpack_bytes_equal(entry->name, entry->name_length, field->name, field->name_length)) continue;
            if (named == 0) named = countof(HPACK_STATIC) + 1 + d;
            if (hpack_bytes_equal(entry->value, entry->value_length, field->value, field->value_length))
                exact = countof(HPACK_STATIC) + 1 + d;
        }
        if (exact != 0 && !field->sensitive) {
            if (!hpack_write_integer(&out, 0x80, 7, exact)) return false;
            continue;
        }
        bool index = !field->sensitive && hpack_should_index(field, encoder->table.max_size);
        u8 flags = field->sensitive ? 0x10 : index ? 0x40 : 0x00;
        u8 prefix = index ? 6 : 4;
        if (!hpack_write_integer(&out, flags, prefix, named)) return false;
        if (named == 0 && !hpack_write_string(&out, field->name, field->name_length)) return false;
        if (!hpack_write_string(&out, field->value, field->value_length)) return false;
        if (index && !hpack_table_add(&encoder->table, field->name, field->name_length, field->value,
                field->value_length)) return false;
    }
    return true;
}

/* ---------------------------------------------------------------------------
 * Session
 * --------------------------------------------------------------------------- */

typedef enum H2StreamState {
    H2_STREAM_OPEN,
    H2_STREAM_RESERVED_LOCAL,
    H2_STREAM_RESERVED_REMOTE,
    H2_STREAM_HALF_CLOSED_LOCAL,
    H2_STREAM_HALF_CLOSED_REMOTE,
} H2StreamState;

typedef struct H2Stream {
    u32 id;
    H2StreamState state;
    /* Each window as its distance from that side's INITIAL_WINDOW_SIZE, so a SETTINGS
     * change moves every stream's window at once (RFC 9113 6.9.2). */
    i64 send_offset;
    i64 receive_offset;
    /* Consumed bytes not yet returned through WINDOW_UPDATE. */
    u32 unacknowledged;
    /* One past this stream's slot in the session's surplus heap, or 0 outside it. */
    u32 surplus_slot;
    bool counted;
    /* The peer sent its request or final response head; only trailers may follow. */
    bool final_head;
    struct H2Stream *next;
} H2Stream;

typedef struct H2PendingSettings {
    MalH2Settings settings;
    MalH2SettingsMask mask;
    struct H2PendingSettings *next;
} H2PendingSettings;

struct MalH2Session {
    bool server;
    bool borrow_data;
    bool failed;
    bool preface_received;
    bool settings_received;
    bool goaway_sent;
    bool goaway_received;
    MalH2Settings local;
    MalH2Settings remote;
    H2PendingSettings *pending_settings;
    MalHpackDecoder *decoder;
    MalHpackEncoder *encoder;
    /* The fewest peer streams any SETTINGS we sent allow, enforced before the peer
     * acknowledges it as nghttp2 does. */
    u32 peer_stream_limit;
    /* Reactive frames queued and not yet written, and the output offset just past the
     * newest; nothing before an offset moves until the output drains completely. */
    u32 reactive_frames;
    usize reactive_end;
    u32 continuations;
    u64 invalid_frames;
    u64 rejected_streams;
    u32 reset_tokens;
    u64 reset_refilled_ns;
    u32 max_settings;
    u32 max_invalid_frames;
    u32 max_rejected_streams;
    u64 max_memory;
    u32 reset_burst;
    u32 reset_rate;
    u32 max_header_block;
    u32 max_header_fields;
    /* The last header list limit we stated, or the unadvertised default. */
    u32 max_header_list;
    bool header_list_advertised;

    /* Each side's stream ids share a parity, so buckets are chosen by `id >> 1`. */
    H2Stream **buckets;
    usize bucket_mask;
    usize stream_count;
    /* Open streams that count against each side's concurrency limit. */
    usize local_streams;
    usize peer_streams;
    /* Streams the peer granted more than INITIAL_WINDOW_SIZE, in a max-heap by
     * `send_offset`. Only they can pass the window maximum when the peer raises
     * INITIAL_WINDOW_SIZE, so the top one answers for all of them. */
    H2Stream **surplus;
    u32 surplus_count;
    u32 surplus_capacity;
    u32 next_stream_id;
    u32 last_peer_stream;
    u32 goaway_last_stream;

    i64 send_window;
    i64 receive_window;
    u32 receive_target;
    u32 unacknowledged;

    /* An incomplete frame and what followed it. Bytes before `input_start` were parsed
     * and stay in place until the next receive, since DATA events may borrow them. */
    byte *input;
    usize input_start;
    usize input_length;
    usize input_capacity;

    /* An open header block awaiting CONTINUATION. */
    u32 block_stream;
    u32 block_promised;
    u8 block_type;
    bool block_end_stream;
    bool block_self_dependent;
    byte *block;
    usize block_length;
    usize block_capacity;

    byte *output;
    usize output_offset;
    usize output_length;
    usize output_capacity;
    byte *scratch;
    usize scratch_length;
    usize scratch_capacity;

    MalH2Event *events;
    MalH2Event *events_tail;
};

MalH2Settings mal_h2_default_settings(void) {
    return (MalH2Settings) {
        .header_table_size = 4096,
        .enable_push = 1,
        .max_concurrent_streams = MAL_H2_UNLIMITED,
        .initial_window_size = MAL_H2_DEFAULT_WINDOW,
        .max_frame_size = MAL_H2_MIN_FRAME_SIZE,
        .max_header_list_size = MAL_H2_UNLIMITED,
        .enable_connect_protocol = 0,
    };
}

MalH2Options mal_h2_default_options(bool server) {
    MalH2Settings settings = mal_h2_default_settings();
    settings.enable_push = 0;
    settings.max_concurrent_streams = server ? 100 : MAL_H2_UNLIMITED;
    return (MalH2Options) {
        .server = server,
        .settings = settings,
        .connection_window = MAL_H2_DEFAULT_WINDOW,
        .max_header_block = 256 * 1024,
        .max_header_list = 64 * 1024,
        // Node's defaults for the options of the same purpose.
        .max_header_fields = 128,
        .max_settings = 32,
        .max_invalid_frames = 1000,
        .max_rejected_streams = 100,
        .max_memory = 10 * 1000 * 1000,
        .reset_burst = 1000,
        .reset_rate = 33,
    };
}

static H2Stream **h2_bucket(const MalH2Session *session, u32 id) {
    return &session->buckets[(id >> 1) & session->bucket_mask];
}

static H2Stream *h2_stream(const MalH2Session *session, u32 id) {
    for (H2Stream *stream = *h2_bucket(session, id); stream != nullptr; stream = stream->next) {
        if (stream->id == id) return stream;
    }
    return nullptr;
}

/* Doubles the table once it holds a stream per bucket, so lookups stay short however
 * many streams the memory budget admits. */
static void h2_grow_buckets(MalH2Session *session) {
    usize count = (session->bucket_mask + 1) * 2;
    H2Stream **buckets = calloc(count, sizeof(*buckets));
    // Without memory the chains only grow longer, which stays correct.
    if (buckets == nullptr) return;
    for (usize i = 0; i <= session->bucket_mask; i++) {
        for (H2Stream *stream = session->buckets[i], *next; stream != nullptr; stream = next) {
            next = stream->next;
            H2Stream **bucket = &buckets[(stream->id >> 1) & (count - 1)];
            stream->next = *bucket;
            *bucket = stream;
        }
    }
    free(session->buckets);
    session->buckets = buckets;
    session->bucket_mask = count - 1;
}

static bool h2_locally_initiated(const MalH2Session *session, u32 id) {
    return (id % 2 == 1) != session->server;
}

static i64 h2_stream_send_window(const MalH2Session *session, const H2Stream *stream) {
    return (i64) session->remote.initial_window_size + stream->send_offset;
}

static i64 h2_stream_receive_window(const MalH2Session *session, const H2Stream *stream) {
    return (i64) session->local.initial_window_size + stream->receive_offset;
}

static void h2_surplus_place(MalH2Session *session, u32 slot, H2Stream *stream) {
    session->surplus[slot] = stream;
    stream->surplus_slot = slot + 1;
}

/* Moves the stream at `slot` up or down until the heap is ordered again. */
static void h2_surplus_sift(MalH2Session *session, u32 slot) {
    H2Stream **heap = session->surplus;
    H2Stream *stream = heap[slot];
    while (slot > 0 && heap[(slot - 1) / 2]->send_offset < stream->send_offset) {
        h2_surplus_place(session, slot, heap[(slot - 1) / 2]);
        slot = (slot - 1) / 2;
    }
    for (;;) {
        u32 child = 2 * slot + 1;
        if (child >= session->surplus_count) break;
        if (child + 1 < session->surplus_count && heap[child + 1]->send_offset > heap[child]->send_offset) child++;
        if (heap[child]->send_offset <= stream->send_offset) break;
        h2_surplus_place(session, slot, heap[child]);
        slot = child;
    }
    h2_surplus_place(session, slot, stream);
}

static void h2_surplus_remove(MalH2Session *session, H2Stream *stream) {
    u32 slot = stream->surplus_slot - 1;
    stream->surplus_slot = 0;
    H2Stream *last = session->surplus[--session->surplus_count];
    if (last == stream) return;
    session->surplus[slot] = last;
    h2_surplus_sift(session, slot);
}

/* Files a stream by its changed `send_offset`; false when out of memory. */
static bool h2_surplus_update(MalH2Session *session, H2Stream *stream) {
    if (stream->send_offset <= 0) {
        if (stream->surplus_slot != 0) h2_surplus_remove(session, stream);
        return true;
    }
    if (stream->surplus_slot == 0) {
        if (session->surplus_count == session->surplus_capacity) {
            u32 capacity = session->surplus_capacity > 0 ? session->surplus_capacity * 2 : 8;
            H2Stream **grown = realloc(session->surplus, capacity * sizeof(*grown));
            if (grown == nullptr) return false;
            session->surplus = grown;
            session->surplus_capacity = capacity;
        }
        h2_surplus_place(session, session->surplus_count++, stream);
    }
    h2_surplus_sift(session, stream->surplus_slot - 1);
    return true;
}

static H2Stream *h2_stream_new(MalH2Session *session, u32 id, H2StreamState state) {
    H2Stream *stream = calloc(1, sizeof(*stream));
    if (stream == nullptr) return nullptr;
    stream->id = id;
    stream->state = state;
    if (session->stream_count > session->bucket_mask) h2_grow_buckets(session);
    H2Stream **bucket = h2_bucket(session, id);
    stream->next = *bucket;
    *bucket = stream;
    session->stream_count++;
    if (state == H2_STREAM_OPEN) {
        stream->counted = true;
        if (h2_locally_initiated(session, id)) session->local_streams++;
        else session->peer_streams++;
    }
    return stream;
}

static void h2_stream_count(MalH2Session *session, H2Stream *stream) {
    if (stream->counted) return;
    stream->counted = true;
    if (h2_locally_initiated(session, stream->id)) session->local_streams++;
    else session->peer_streams++;
}

static void h2_stream_remove(MalH2Session *session, H2Stream *stream) {
    H2Stream **link = h2_bucket(session, stream->id);
    while (*link != stream) link = &(*link)->next;
    *link = stream->next;
    session->stream_count--;
    if (stream->surplus_slot != 0) h2_surplus_remove(session, stream);
    if (stream->counted) {
        if (h2_locally_initiated(session, stream->id)) session->local_streams--;
        else session->peer_streams--;
    }
    free(stream);
}

/* Streams below the highest id each side used are closed once absent. */
static bool h2_stream_was_used(const MalH2Session *session, u32 id) {
    if (h2_locally_initiated(session, id)) return id < session->next_stream_id;
    return id <= session->last_peer_stream;
}

static bool h2_reserve(byte **bytes, usize length, usize *capacity, usize extra) {
    if (length + extra <= *capacity) return true;
    usize grown = *capacity == 0 ? 1024 : *capacity;
    while (grown < length + extra) grown *= 2;
    byte *next = realloc(*bytes, grown);
    if (next == nullptr) return false;
    *bytes = next;
    *capacity = grown;
    return true;
}

static bool h2_output_reserve(MalH2Session *session, usize extra) {
    if (session->output_offset > 0 && session->output_offset == session->output_length) {
        session->output_offset = session->output_length = 0;
        session->reactive_frames = 0;
        session->reactive_end = 0;
    }
    return h2_reserve(&session->output, session->output_length, &session->output_capacity, extra);
}

static void h2_put_u32(u8 *at, u32 value) {
    at[0] = (u8) (value >> 24);
    at[1] = (u8) (value >> 16);
    at[2] = (u8) (value >> 8);
    at[3] = (u8) value;
}

static u32 h2_get_u32(const u8 *at) {
    return ((u32) at[0] << 24) | ((u32) at[1] << 16) | ((u32) at[2] << 8) | at[3];
}

static bool h2_frame(MalH2Session *session, u8 type, u8 flags, u32 stream_id, const void *payload, usize length) {
    if (!h2_output_reserve(session, H2_FRAME_HEADER + length)) return false;
    u8 *at = (u8 *) session->output + session->output_length;
    at[0] = (u8) (length >> 16);
    at[1] = (u8) (length >> 8);
    at[2] = (u8) length;
    at[3] = type;
    at[4] = flags;
    h2_put_u32(at + 5, stream_id & MAL_H2_MAX_WINDOW);
    if (length) memcpy(at + H2_FRAME_HEADER, payload, length);
    session->output_length += H2_FRAME_HEADER + length;
    return true;
}

static void h2_queue_event(MalH2Session *session, MalH2Event *event) {
    if (session->events_tail == nullptr) session->events = event;
    else session->events_tail->next = event;
    session->events_tail = event;
}

static MalH2Event *h2_event(MalH2Session *session, MalH2EventKind kind, u32 stream_id) {
    MalH2Event *event = calloc(1, sizeof(*event));
    if (event == nullptr) return nullptr;
    event->kind = kind;
    event->stream_id = stream_id;
    h2_queue_event(session, event);
    return event;
}

static bool h2_event_bytes(MalH2Session *session, MalH2EventKind kind, u32 stream_id, const u8 *bytes,
    usize length) {
    MalH2Event *event = h2_event(session, kind, stream_id);
    if (event == nullptr) return false;
    event->bytes = malloc(length > 0 ? length : 1);
    if (event->bytes == nullptr) return false;
    if (length) memcpy(event->bytes, bytes, length);
    event->length = length;
    return true;
}

static bool h2_connection_error(MalH2Session *session, u32 code, const char *message) {
    if (session->failed) return false;
    session->failed = true;
    if (!session->goaway_sent) {
        u8 payload[8];
        h2_put_u32(payload, session->last_peer_stream);
        h2_put_u32(payload + 4, code);
        (void) h2_frame(session, H2_GOAWAY, 0, 0, payload, sizeof(payload));
        session->goaway_sent = true;
    }
    MalH2Event *event = h2_event(session, MAL_H2_EVENT_CONNECTION_ERROR, 0);
    if (event != nullptr) {
        event->error_code = code;
        event->message = message;
    }
    return false;
}

/* Queues a frame that answers the peer's own frames; false after a connection error. */
static bool h2_reactive_frame(MalH2Session *session, u8 type, u8 flags, u32 stream_id, const void *payload,
    usize length) {
    if (session->reactive_frames >= H2_MAX_REACTIVE_FRAMES)
        return h2_connection_error(session, MAL_H2_INTERNAL_ERROR, "too many unwritten control frames");
    if (!h2_frame(session, type, flags, stream_id, payload, length))
        return h2_connection_error(session, MAL_H2_INTERNAL_ERROR, "out of memory");
    session->reactive_frames++;
    session->reactive_end = session->output_length;
    return true;
}

static bool h2_send_reset(MalH2Session *session, u32 stream_id, u32 code) {
    u8 payload[4];
    h2_put_u32(payload, code);
    return h2_frame(session, H2_RST_STREAM, 0, stream_id, payload, sizeof(payload));
}

static bool h2_reactive_reset(MalH2Session *session, u32 stream_id, u32 code) {
    u8 payload[4];
    h2_put_u32(payload, code);
    return h2_reactive_frame(session, H2_RST_STREAM, 0, stream_id, payload, sizeof(payload));
}

/* Node fails the session once the count before this frame exceeds the limit. The
 * message is Node's, which gives this failure its own error code. */
static bool h2_invalid_frame(MalH2Session *session) {
    return session->invalid_frames++ <= session->max_invalid_frames
        || h2_connection_error(session, MAL_H2_INTERNAL_ERROR, "Too many invalid HTTP/2 frames");
}

/* Resets a stream and tells the consumer, keeping the connection. */
static bool h2_reset_stream(MalH2Session *session, u32 stream_id, u32 code, const char *message) {
    H2Stream *stream = h2_stream(session, stream_id);
    if (stream != nullptr) h2_stream_remove(session, stream);
    if (!h2_reactive_reset(session, stream_id, code)) return false;
    MalH2Event *event = h2_event(session, MAL_H2_EVENT_STREAM_ERROR, stream_id);
    if (event == nullptr) return h2_connection_error(session, MAL_H2_INTERNAL_ERROR, "out of memory");
    event->error_code = code;
    event->message = message;
    return true;
}

/* A stream error the peer caused, which also counts as an invalid frame. */
static bool h2_stream_error(MalH2Session *session, u32 stream_id, u32 code, const char *message) {
    return h2_invalid_frame(session) && h2_reset_stream(session, stream_id, code, message);
}

/* What counts against max_memory, as Node's maxSessionMemory counts its streams, header
 * compression state and data waiting to be sent. */
static u64 h2_memory(const MalH2Session *session) {
    return (u64) session->stream_count * H2_STREAM_MEMORY + session->decoder->table.size
        + session->encoder->table.size + (session->output_length - session->output_offset)
        + (session->input_length - session->input_start)
        + session->block_length;
}

/* Charges a new peer stream against the memory budget. One that does not fit is reset;
 * false then means rejected, or failed once rejections exceed max_rejected_streams.
 * A stream that fits ends the run of rejections, as in Node. */
static bool h2_memory_admits(MalH2Session *session, u32 stream_id) {
    if (h2_memory(session) + H2_STREAM_MEMORY <= session->max_memory) {
        session->rejected_streams = 0;
        return true;
    }
    if (session->rejected_streams++ > session->max_rejected_streams)
        (void) h2_connection_error(session, MAL_H2_INTERNAL_ERROR, "too many rejected streams");
    else
        (void) h2_reactive_reset(session, stream_id, MAL_H2_ENHANCE_YOUR_CALM);
    return false;
}

static void h2_close_local(MalH2Session *session, H2Stream *stream) {
    if (stream->state == H2_STREAM_HALF_CLOSED_REMOTE) {
        u32 id = stream->id;
        h2_stream_remove(session, stream);
        (void) h2_event(session, MAL_H2_EVENT_STREAM_CLOSED, id);
    } else {
        stream->state = H2_STREAM_HALF_CLOSED_LOCAL;
    }
}

static void h2_close_remote(MalH2Session *session, H2Stream *stream) {
    if (stream->state == H2_STREAM_HALF_CLOSED_LOCAL) {
        u32 id = stream->id;
        h2_stream_remove(session, stream);
        (void) h2_event(session, MAL_H2_EVENT_STREAM_CLOSED, id);
    } else {
        stream->state = H2_STREAM_HALF_CLOSED_REMOTE;
    }
}

static bool h2_write_settings(MalH2Session *session, const MalH2Settings *settings, MalH2SettingsMask mask) {
    u8 payload[7 * 6];
    usize length = 0;
    const struct { u16 id; u32 value; } entries[] = {
        {MAL_H2_SETTING_HEADER_TABLE_SIZE, settings->header_table_size},
        {MAL_H2_SETTING_ENABLE_PUSH, settings->enable_push},
        {MAL_H2_SETTING_MAX_CONCURRENT_STREAMS, settings->max_concurrent_streams},
        {MAL_H2_SETTING_INITIAL_WINDOW_SIZE, settings->initial_window_size},
        {MAL_H2_SETTING_MAX_FRAME_SIZE, settings->max_frame_size},
        {MAL_H2_SETTING_MAX_HEADER_LIST_SIZE, settings->max_header_list_size},
        {MAL_H2_SETTING_ENABLE_CONNECT_PROTOCOL, settings->enable_connect_protocol},
    };
    for (usize i = 0; i < countof(entries); i++) {
        if ((mask & (1u << entries[i].id)) == 0) continue;
        payload[length] = (u8) (entries[i].id >> 8);
        payload[length + 1] = (u8) entries[i].id;
        h2_put_u32(payload + length + 2, entries[i].value);
        length += 6;
    }
    if (!h2_frame(session, H2_SETTINGS, 0, 0, payload, length)) return false;
    // The stated limits bind our own decoding and stream accounting at once, so a
    // lowered limit never waits for the peer's acknowledgement.
    if (mask & (1u << MAL_H2_SETTING_MAX_HEADER_LIST_SIZE)) {
        session->max_header_list = settings->max_header_list_size;
        session->header_list_advertised = true;
    }
    if (mask & (1u << MAL_H2_SETTING_MAX_CONCURRENT_STREAMS))
        session->peer_stream_limit = settings->max_concurrent_streams;
    H2PendingSettings *pending = calloc(1, sizeof(*pending));
    if (pending == nullptr) return false;
    pending->settings = *settings;
    pending->mask = mask;
    H2PendingSettings **link = &session->pending_settings;
    while (*link != nullptr) link = &(*link)->next;
    *link = pending;
    return true;
}

static bool h2_validate_settings(const MalH2Settings *settings, MalH2SettingsMask mask) {
    if ((mask & (1u << MAL_H2_SETTING_ENABLE_PUSH)) && settings->enable_push > 1) return false;
    if ((mask & (1u << MAL_H2_SETTING_INITIAL_WINDOW_SIZE)) && settings->initial_window_size > MAL_H2_MAX_WINDOW)
        return false;
    if ((mask & (1u << MAL_H2_SETTING_MAX_FRAME_SIZE))
        && (settings->max_frame_size < MAL_H2_MIN_FRAME_SIZE || settings->max_frame_size > MAL_H2_MAX_FRAME_SIZE))
        return false;
    if ((mask & (1u << MAL_H2_SETTING_ENABLE_CONNECT_PROTOCOL)) && settings->enable_connect_protocol > 1)
        return false;
    return true;
}

static MalH2SettingsMask h2_settings_differences(const MalH2Settings *settings) {
    MalH2Settings defaults = mal_h2_default_settings();
    MalH2SettingsMask mask = 0;
    if (settings->header_table_size != defaults.header_table_size) mask |= 1u << MAL_H2_SETTING_HEADER_TABLE_SIZE;
    // Servers must not send ENABLE_PUSH; clients state it whenever it differs.
    if (settings->enable_push != defaults.enable_push) mask |= 1u << MAL_H2_SETTING_ENABLE_PUSH;
    if (settings->max_concurrent_streams != MAL_H2_UNLIMITED) mask |= 1u << MAL_H2_SETTING_MAX_CONCURRENT_STREAMS;
    if (settings->initial_window_size != defaults.initial_window_size) mask |= 1u << MAL_H2_SETTING_INITIAL_WINDOW_SIZE;
    if (settings->max_frame_size != defaults.max_frame_size) mask |= 1u << MAL_H2_SETTING_MAX_FRAME_SIZE;
    if (settings->max_header_list_size != MAL_H2_UNLIMITED) mask |= 1u << MAL_H2_SETTING_MAX_HEADER_LIST_SIZE;
    if (settings->enable_connect_protocol != 0) mask |= 1u << MAL_H2_SETTING_ENABLE_CONNECT_PROTOCOL;
    return mask;
}

static bool h2_window_update(MalH2Session *session, u32 stream_id, u32 increment) {
    u8 payload[4];
    h2_put_u32(payload, increment);
    return h2_frame(session, H2_WINDOW_UPDATE, 0, stream_id, payload, sizeof(payload));
}

MalH2Session *mal_h2_session_new(const MalH2Options *options) {
    MalH2Session *session = calloc(1, sizeof(*session));
    if (session == nullptr) return nullptr;
    session->server = options->server;
    session->borrow_data = options->borrow_data;
    session->local = mal_h2_default_settings();
    session->remote = mal_h2_default_settings();
    session->next_stream_id = options->server ? 2 : 1;
    session->send_window = MAL_H2_DEFAULT_WINDOW;
    session->receive_window = MAL_H2_DEFAULT_WINDOW;
    session->receive_target = options->connection_window < MAL_H2_DEFAULT_WINDOW
        ? MAL_H2_DEFAULT_WINDOW : options->connection_window;
    session->max_header_block = options->max_header_block;
    session->max_header_list = options->max_header_list;
    session->max_header_fields = options->max_header_fields;
    session->max_settings = options->max_settings;
    session->max_invalid_frames = options->max_invalid_frames;
    session->max_rejected_streams = options->max_rejected_streams;
    session->max_memory = options->max_memory;
    session->reset_burst = options->reset_burst;
    session->reset_rate = options->reset_rate;
    session->peer_stream_limit = MAL_H2_UNLIMITED;
    session->reset_tokens = options->reset_burst;
    session->reset_refilled_ns = mal_monotonic_now_ns();
    session->buckets = calloc(H2_INITIAL_BUCKETS, sizeof(*session->buckets));
    session->bucket_mask = H2_INITIAL_BUCKETS - 1;
    session->decoder = mal_hpack_decoder_new(options->settings.header_table_size);
    session->encoder = mal_hpack_encoder_new(4096);
    MalH2Settings settings = options->settings;
    if (options->server) settings.enable_push = 1;
    MalH2SettingsMask mask = h2_settings_differences(&settings);
    if (options->server) mask &= ~(1u << MAL_H2_SETTING_ENABLE_PUSH);
    bool ok = session->buckets != nullptr && session->decoder != nullptr && session->encoder != nullptr
        && h2_validate_settings(&settings, mask);
    if (ok && !options->server) {
        ok = h2_output_reserve(session, H2_PREFACE_LENGTH);
        if (ok) {
            memcpy(session->output, H2_PREFACE, H2_PREFACE_LENGTH);
            session->output_length = H2_PREFACE_LENGTH;
        }
    }
    if (ok) ok = h2_write_settings(session, &settings, mask);
    if (ok && session->receive_target > MAL_H2_DEFAULT_WINDOW) {
        ok = h2_window_update(session, 0, session->receive_target - MAL_H2_DEFAULT_WINDOW);
        session->receive_window = session->receive_target;
    }
    // A local setting binds only once acknowledged, except that the client magic
    // must precede everything; the advertised values apply to frames we send now.
    session->local.enable_push = options->server ? 0 : settings.enable_push;
    session->preface_received = !options->server;
    if (!ok) {
        mal_h2_session_free(session);
        return nullptr;
    }
    return session;
}

void mal_h2_event_free(MalH2Event *event) {
    if (event == nullptr) return;
    free(event->fields);
    if (!event->borrowed) free(event->bytes);
    free(event);
}

void mal_h2_session_free(MalH2Session *session) {
    if (session == nullptr) return;
    for (usize i = 0; session->buckets != nullptr && i <= session->bucket_mask; i++) {
        while (session->buckets[i] != nullptr) {
            H2Stream *stream = session->buckets[i];
            session->buckets[i] = stream->next;
            free(stream);
        }
    }
    free(session->buckets);
    free(session->surplus);
    while (session->pending_settings != nullptr) {
        H2PendingSettings *pending = session->pending_settings;
        session->pending_settings = pending->next;
        free(pending);
    }
    while (session->events != nullptr) {
        MalH2Event *event = session->events;
        session->events = event->next;
        mal_h2_event_free(event);
    }
    mal_hpack_decoder_free(session->decoder);
    mal_hpack_encoder_free(session->encoder);
    free(session->input);
    free(session->block);
    free(session->output);
    free(session->scratch);
    free(session);
}

MalH2Event *mal_h2_session_next_event(MalH2Session *session) {
    MalH2Event *event = session->events;
    if (event == nullptr) return nullptr;
    session->events = event->next;
    if (session->events == nullptr) session->events_tail = nullptr;
    event->next = nullptr;
    return event;
}

const byte *mal_h2_session_output(MalH2Session *session, usize *length) {
    *length = session->output_length - session->output_offset;
    return session->output + session->output_offset;
}

void mal_h2_session_wrote(MalH2Session *session, usize length) {
    session->output_offset += length;
    if (session->output_offset >= session->reactive_end) session->reactive_frames = 0;
    if (session->output_offset >= session->output_length) {
        session->output_offset = session->output_length = 0;
        session->reactive_end = 0;
    }
}

byte *mal_h2_session_take_output(MalH2Session *session, usize *length) {
    *length = session->output_length - session->output_offset;
    if (*length == 0) return nullptr;
    byte *taken;
    if (session->output_offset == 0 && *length >= session->output_capacity / 2) {
        // A mostly full buffer goes to the caller instead of a copy of it, and the session
        // starts a fresh one at the same capacity so the next turn's frames don't regrow
        // it. Small output, such as a WINDOW_UPDATE after a burst, is copied instead of
        // pinning a large buffer.
        taken = session->output;
        session->output = malloc(session->output_capacity);
        if (session->output == nullptr) session->output_capacity = 0;
    } else {
        taken = malloc(*length);
        if (taken == nullptr) return nullptr;
        memcpy(taken, session->output + session->output_offset, *length);
    }
    mal_h2_session_wrote(session, *length);
    return taken;
}

usize mal_h2_session_output_pending(const MalH2Session *session) {
    return session->output_length - session->output_offset;
}

static void h2_apply_local_settings(MalH2Session *session, const MalH2Settings *settings, MalH2SettingsMask mask) {
    if (mask & (1u << MAL_H2_SETTING_HEADER_TABLE_SIZE)) {
        session->local.header_table_size = settings->header_table_size;
        session->decoder->protocol_max = settings->header_table_size;
    }
    if (mask & (1u << MAL_H2_SETTING_ENABLE_PUSH)) session->local.enable_push = settings->enable_push;
    if (mask & (1u << MAL_H2_SETTING_MAX_CONCURRENT_STREAMS))
        session->local.max_concurrent_streams = settings->max_concurrent_streams;
    // A receive window never exceeds INITIAL_WINDOW_SIZE: credit only returns bytes received.
    if (mask & (1u << MAL_H2_SETTING_INITIAL_WINDOW_SIZE))
        session->local.initial_window_size = settings->initial_window_size;
    if (mask & (1u << MAL_H2_SETTING_MAX_FRAME_SIZE)) session->local.max_frame_size = settings->max_frame_size;
    if (mask & (1u << MAL_H2_SETTING_MAX_HEADER_LIST_SIZE))
        session->local.max_header_list_size = settings->max_header_list_size;
    if (mask & (1u << MAL_H2_SETTING_ENABLE_CONNECT_PROTOCOL))
        session->local.enable_connect_protocol = settings->enable_connect_protocol;
}

static bool h2_on_settings(MalH2Session *session, u8 flags, const u8 *payload, usize length) {
    if (flags & H2_FLAG_ACK) {
        if (length != 0) return h2_connection_error(session, MAL_H2_FRAME_SIZE_ERROR, "SETTINGS ACK with payload");
        H2PendingSettings *pending = session->pending_settings;
        if (pending != nullptr) {
            session->pending_settings = pending->next;
            h2_apply_local_settings(session, &pending->settings, pending->mask);
            free(pending);
        }
        return h2_event(session, MAL_H2_EVENT_SETTINGS_ACK, 0) != nullptr
            || h2_connection_error(session, MAL_H2_INTERNAL_ERROR, "out of memory");
    }
    if (length % 6 != 0) return h2_connection_error(session, MAL_H2_FRAME_SIZE_ERROR, "SETTINGS length");
    if (length / 6 > session->max_settings)
        return h2_connection_error(session, MAL_H2_ENHANCE_YOUR_CALM, "too many SETTINGS entries");
    for (usize offset = 0; offset < length; offset += 6) {
        u16 id = (u16) ((payload[offset] << 8) | payload[offset + 1]);
        u32 value = h2_get_u32(payload + offset + 2);
        switch (id) {
            case MAL_H2_SETTING_HEADER_TABLE_SIZE:
                session->remote.header_table_size = value;
                mal_hpack_encoder_set_max_table_size(session->encoder, value);
                break;
            case MAL_H2_SETTING_ENABLE_PUSH:
                if (value > 1 || (session->server == false && value != 0))
                    return h2_connection_error(session, MAL_H2_PROTOCOL_ERROR, "invalid ENABLE_PUSH");
                session->remote.enable_push = value;
                break;
            case MAL_H2_SETTING_MAX_CONCURRENT_STREAMS:
                session->remote.max_concurrent_streams = value;
                break;
            case MAL_H2_SETTING_INITIAL_WINDOW_SIZE:
                if (value > MAL_H2_MAX_WINDOW)
                    return h2_connection_error(session, MAL_H2_FLOW_CONTROL_ERROR, "invalid INITIAL_WINDOW_SIZE");
                if (session->surplus_count > 0 && (i64) value + session->surplus[0]->send_offset > MAL_H2_MAX_WINDOW)
                    return h2_connection_error(session, MAL_H2_FLOW_CONTROL_ERROR, "window overflow");
                session->remote.initial_window_size = value;
                break;
            case MAL_H2_SETTING_MAX_FRAME_SIZE:
                if (value < MAL_H2_MIN_FRAME_SIZE || value > MAL_H2_MAX_FRAME_SIZE)
                    return h2_connection_error(session, MAL_H2_PROTOCOL_ERROR, "invalid MAX_FRAME_SIZE");
                session->remote.max_frame_size = value;
                break;
            case MAL_H2_SETTING_MAX_HEADER_LIST_SIZE:
                session->remote.max_header_list_size = value;
                break;
            case MAL_H2_SETTING_ENABLE_CONNECT_PROTOCOL:
                if (value > 1) return h2_connection_error(session, MAL_H2_PROTOCOL_ERROR, "invalid ENABLE_CONNECT_PROTOCOL");
                session->remote.enable_connect_protocol = value;
                break;
            default:
                // Unknown settings must be ignored (section 6.5.2).
                break;
        }
    }
    session->settings_received = true;
    if (!h2_reactive_frame(session, H2_SETTINGS, H2_FLAG_ACK, 0, nullptr, 0)) return false;
    return h2_event(session, MAL_H2_EVENT_SETTINGS, 0) != nullptr
        || h2_connection_error(session, MAL_H2_INTERNAL_ERROR, "out of memory");
}

/* Connection credit returns as DATA arrives, batched until half the window is
 * used. Each stream's own window bounds what its consumer leaves unread, so a
 * stalled stream cannot starve its siblings of the connection window. */
static bool h2_connection_credit(MalH2Session *session, usize length) {
    if (length == 0) return true;
    session->unacknowledged += (u32) length;
    if (session->unacknowledged >= session->receive_target / 2) {
        if (!h2_window_update(session, 0, session->unacknowledged)) return false;
        session->receive_window += session->unacknowledged;
        session->unacknowledged = 0;
    }
    return true;
}

/* Stream credit returns once the application consumed the bytes, batched until
 * half the stream window is used. */
static bool h2_stream_credit(MalH2Session *session, H2Stream *stream, usize length) {
    if (length == 0 || stream == nullptr || stream->state == H2_STREAM_HALF_CLOSED_REMOTE) return true;
    stream->unacknowledged += (u32) length;
    if (stream->unacknowledged >= session->local.initial_window_size / 2) {
        if (!h2_window_update(session, stream->id, stream->unacknowledged)) return false;
        stream->receive_offset += stream->unacknowledged;
        stream->unacknowledged = 0;
    }
    return true;
}

static bool h2_strip_padding(MalH2Session *session, u8 flags, const u8 **payload, usize *length) {
    if ((flags & H2_FLAG_PADDED) == 0) return true;
    if (*length < 1) return h2_connection_error(session, MAL_H2_FRAME_SIZE_ERROR, "padded frame too short");
    usize padding = (*payload)[0];
    if (padding >= *length) return h2_connection_error(session, MAL_H2_PROTOCOL_ERROR, "padding exceeds payload");
    *payload += 1;
    *length -= 1 + padding;
    return true;
}

static bool h2_on_data(MalH2Session *session, u32 stream_id, u8 flags, const u8 *payload, usize length) {
    if (stream_id == 0) return h2_connection_error(session, MAL_H2_PROTOCOL_ERROR, "DATA on stream 0");
    usize flow = length;
    session->receive_window -= (i64) flow;
    if (session->receive_window < 0)
        return h2_connection_error(session, MAL_H2_FLOW_CONTROL_ERROR, "connection window exceeded");
    if (!h2_connection_credit(session, flow)) return h2_connection_error(session, MAL_H2_INTERNAL_ERROR, "out of memory");
    if (!h2_strip_padding(session, flags, &payload, &length)) return false;
    H2Stream *stream = h2_stream(session, stream_id);
    if (stream == nullptr || stream->state == H2_STREAM_HALF_CLOSED_REMOTE
        || stream->state == H2_STREAM_RESERVED_LOCAL || stream->state == H2_STREAM_RESERVED_REMOTE) {
        if (stream == nullptr && !h2_stream_was_used(session, stream_id))
            return h2_connection_error(session, MAL_H2_PROTOCOL_ERROR, "DATA on idle stream");
        if (stream != nullptr) return h2_stream_error(session, stream_id, MAL_H2_STREAM_CLOSED, "DATA after END_STREAM");
        return true;
    }
    stream->receive_offset -= (i64) flow;
    if (h2_stream_receive_window(session, stream) < 0)
        return h2_stream_error(session, stream_id, MAL_H2_FLOW_CONTROL_ERROR, "stream window exceeded");
    if (length == 0 && (flags & H2_FLAG_END_STREAM) == 0 && !h2_invalid_frame(session)) return false;
    // Padding counts against flow control but never reaches the application.
    if (!h2_stream_credit(session, stream, flow - length))
        return h2_connection_error(session, MAL_H2_INTERNAL_ERROR, "out of memory");
    MalH2Event *event = h2_event(session, MAL_H2_EVENT_DATA, stream_id);
    if (event == nullptr) return h2_connection_error(session, MAL_H2_INTERNAL_ERROR, "out of memory");
    if (session->borrow_data) {
        event->bytes = (byte *) payload;
        event->borrowed = true;
    } else {
        if ((event->bytes = malloc(length > 0 ? length : 1)) == nullptr)
            return h2_connection_error(session, MAL_H2_INTERNAL_ERROR, "out of memory");
        if (length) memcpy(event->bytes, payload, length);
    }
    event->length = length;
    event->end_stream = (flags & H2_FLAG_END_STREAM) != 0;
    if (event->end_stream) h2_close_remote(session, stream);
    return true;
}

/* Whether a response head is informational (1xx), which a final head still follows. */
static bool h2_informational(const MalH2Field *fields, usize count) {
    for (usize i = 0; i < count && fields[i].name_length > 0 && fields[i].name[0] == ':'; i++) {
        if (hpack_name_is(&fields[i], ":status")) return fields[i].value_length == 3 && fields[i].value[0] == '1';
    }
    return false;
}

/* Node refuses a list past its unadvertised size default as REFUSED_STREAM, and one past
 * a size it stated or past maxHeaderListPairs as ENHANCE_YOUR_CALM. Neither counts as an
 * invalid frame there. */
static u32 h2_header_limit_code(const MalH2Session *session, HpackLimit exceeded) {
    return exceeded == HPACK_LIST_TOO_LARGE && !session->header_list_advertised ? MAL_H2_REFUSED_STREAM
                                                                                 : MAL_H2_ENHANCE_YOUR_CALM;
}

/* Takes `*fields` into an event, leaving null, unless the stream is refused. */
static bool h2_receive_push_promise(MalH2Session *session, u32 parent_id, u32 promised, MalH2Field **fields,
    usize count, HpackLimit exceeded) {
    if (h2_stream(session, parent_id) == nullptr || session->goaway_sent)
        return h2_reactive_reset(session, promised, MAL_H2_REFUSED_STREAM);
    if (exceeded != HPACK_WITHIN_LIMITS)
        return h2_reactive_reset(session, promised, h2_header_limit_code(session, exceeded));
    if (!h2_memory_admits(session, promised)) return !session->failed;
    if (h2_stream_new(session, promised, H2_STREAM_RESERVED_REMOTE) == nullptr)
        return h2_connection_error(session, MAL_H2_INTERNAL_ERROR, "out of memory");
    MalH2Event *event = h2_event(session, MAL_H2_EVENT_PUSH_PROMISE, parent_id);
    if (event == nullptr) return h2_connection_error(session, MAL_H2_INTERNAL_ERROR, "out of memory");
    event->promised_id = promised;
    event->fields = *fields;
    event->field_count = count;
    *fields = nullptr;
    return true;
}

/* Takes `*fields` into an event, leaving null, unless the stream is refused or reset. */
static bool h2_receive_headers(MalH2Session *session, u32 stream_id, bool end_stream, bool self_dependent,
    MalH2Field **fields, usize count, HpackLimit exceeded) {
    H2Stream *stream = h2_stream(session, stream_id);
    if (stream == nullptr) {
        if (h2_locally_initiated(session, stream_id) || stream_id <= session->last_peer_stream) {
            // Trailers or a late head for a stream we already reset or finished.
            return h2_stream_was_used(session, stream_id)
                || h2_connection_error(session, MAL_H2_PROTOCOL_ERROR, "HEADERS on idle stream");
        }
        session->last_peer_stream = stream_id;
        if (!session->server) return h2_connection_error(session, MAL_H2_PROTOCOL_ERROR, "server opened a stream");
        if (session->goaway_sent) return true;
    } else if (stream->state == H2_STREAM_HALF_CLOSED_REMOTE || stream->state == H2_STREAM_RESERVED_LOCAL) {
        return h2_stream_error(session, stream_id, MAL_H2_STREAM_CLOSED, "HEADERS after END_STREAM");
    }
    // RFC 9113 section 5.3.1 makes a stream that depends on itself a stream error.
    if (self_dependent) return h2_stream_error(session, stream_id, MAL_H2_PROTOCOL_ERROR, "stream depends on itself");
    if (stream == nullptr) {
        // As in nghttp2, the limit binds before the peer acknowledges it, and Node counts
        // each refusal as an invalid frame.
        if (session->peer_streams >= session->peer_stream_limit)
            return h2_reactive_reset(session, stream_id, MAL_H2_REFUSED_STREAM) && h2_invalid_frame(session);
        if (!h2_memory_admits(session, stream_id)) return !session->failed;
        stream = h2_stream_new(session, stream_id, H2_STREAM_OPEN);
        if (stream == nullptr) return h2_connection_error(session, MAL_H2_INTERNAL_ERROR, "out of memory");
    } else if (stream->state == H2_STREAM_RESERVED_REMOTE) {
        stream->state = H2_STREAM_HALF_CLOSED_LOCAL;
        h2_stream_count(session, stream);
    }
    if (exceeded != HPACK_WITHIN_LIMITS)
        return h2_reset_stream(session, stream_id, h2_header_limit_code(session, exceeded), "header list too large");
    // RFC 9113 section 8.1: after the request or final response head, only trailers,
    // which end the stream, may follow.
    if (stream->final_head && !end_stream)
        return h2_stream_error(session, stream_id, MAL_H2_PROTOCOL_ERROR, "trailers without END_STREAM");
    if (!stream->final_head) stream->final_head = session->server || end_stream || !h2_informational(*fields, count);
    MalH2Event *event = h2_event(session, MAL_H2_EVENT_HEADERS, stream_id);
    if (event == nullptr) return h2_connection_error(session, MAL_H2_INTERNAL_ERROR, "out of memory");
    event->fields = *fields;
    event->field_count = count;
    event->end_stream = end_stream;
    *fields = nullptr;
    if (end_stream) h2_close_remote(session, stream);
    return true;
}

static bool h2_finish_block(MalH2Session *session) {
    u32 stream_id = session->block_stream;
    session->block_stream = 0;
    MalH2Field *fields = nullptr;
    usize count = 0;
    HpackLimit exceeded;
    // Every block decodes, even one whose stream is refused or reset: it may change the
    // dynamic table the peer's later blocks refer to.
    if (!hpack_decode(session->decoder, session->block, session->block_length, session->max_header_list,
            session->max_header_fields, &fields, &count, &exceeded))
        return h2_connection_error(session, MAL_H2_COMPRESSION_ERROR, "header block decoding failed");
    session->block_length = 0;
    bool ok = session->block_type == H2_PUSH_PROMISE
        ? h2_receive_push_promise(session, stream_id, session->block_promised, &fields, count, exceeded)
        : h2_receive_headers(session, stream_id, session->block_end_stream, session->block_self_dependent, &fields,
              count, exceeded);
    free(fields);
    return ok;
}

static bool h2_append_block(MalH2Session *session, const u8 *bytes, usize length) {
    if (session->block_length + length > session->max_header_block)
        return h2_connection_error(session, MAL_H2_ENHANCE_YOUR_CALM, "header block too large");
    if (!h2_reserve(&session->block, session->block_length, &session->block_capacity, length))
        return h2_connection_error(session, MAL_H2_INTERNAL_ERROR, "out of memory");
    if (length) memcpy(session->block + session->block_length, bytes, length);
    session->block_length += length;
    return true;
}

static bool h2_on_headers(MalH2Session *session, u32 stream_id, u8 flags, const u8 *payload, usize length) {
    if (stream_id == 0) return h2_connection_error(session, MAL_H2_PROTOCOL_ERROR, "HEADERS on stream 0");
    if (!h2_strip_padding(session, flags, &payload, &length)) return false;
    bool self_dependent = false;
    if (flags & H2_FLAG_PRIORITY) {
        if (length < 5) return h2_connection_error(session, MAL_H2_FRAME_SIZE_ERROR, "HEADERS priority too short");
        self_dependent = (h2_get_u32(payload) & MAL_H2_MAX_WINDOW) == stream_id;
        payload += 5;
        length -= 5;
    }
    session->block_stream = stream_id;
    session->block_promised = 0;
    session->continuations = 0;
    session->block_type = H2_HEADERS;
    session->block_end_stream = (flags & H2_FLAG_END_STREAM) != 0;
    session->block_self_dependent = self_dependent;
    session->block_length = 0;
    if (!h2_append_block(session, payload, length)) return false;
    return (flags & H2_FLAG_END_HEADERS) == 0 || h2_finish_block(session);
}

static bool h2_on_push_promise(MalH2Session *session, u32 stream_id, u8 flags, const u8 *payload, usize length) {
    if (session->server || session->local.enable_push == 0)
        return h2_connection_error(session, MAL_H2_PROTOCOL_ERROR, "unexpected PUSH_PROMISE");
    if (!h2_strip_padding(session, flags, &payload, &length)) return false;
    if (length < 4) return h2_connection_error(session, MAL_H2_FRAME_SIZE_ERROR, "PUSH_PROMISE too short");
    u32 promised = h2_get_u32(payload) & MAL_H2_MAX_WINDOW;
    if (promised == 0 || promised % 2 != 0 || promised <= session->last_peer_stream)
        return h2_connection_error(session, MAL_H2_PROTOCOL_ERROR, "invalid promised stream");
    session->last_peer_stream = promised;
    H2Stream *parent = h2_stream(session, stream_id);
    if (parent == nullptr && !h2_stream_was_used(session, stream_id))
        return h2_connection_error(session, MAL_H2_PROTOCOL_ERROR, "PUSH_PROMISE on idle stream");
    session->block_stream = stream_id;
    session->block_promised = promised;
    session->continuations = 0;
    session->block_type = H2_PUSH_PROMISE;
    session->block_end_stream = false;
    session->block_self_dependent = false;
    session->block_length = 0;
    if (!h2_append_block(session, payload + 4, length - 4)) return false;
    return (flags & H2_FLAG_END_HEADERS) == 0 || h2_finish_block(session);
}

static bool h2_reset_allowed(MalH2Session *session) {
    u64 now = mal_monotonic_now_ns();
    u64 elapsed = now - session->reset_refilled_ns;
    // Split so a long idle session cannot overflow the product.
    u64 earned = elapsed / 1000000000u * session->reset_rate + elapsed % 1000000000u * session->reset_rate / 1000000000u;
    if (earned > 0) {
        session->reset_tokens = earned >= session->reset_burst - session->reset_tokens
            ? session->reset_burst : session->reset_tokens + (u32) earned;
        session->reset_refilled_ns = now;
    }
    if (session->reset_tokens == 0) return false;
    session->reset_tokens--;
    return true;
}

static bool h2_on_reset(MalH2Session *session, u32 stream_id, const u8 *payload, usize length) {
    if (stream_id == 0) return h2_connection_error(session, MAL_H2_PROTOCOL_ERROR, "RST_STREAM on stream 0");
    if (length != 4) return h2_connection_error(session, MAL_H2_FRAME_SIZE_ERROR, "RST_STREAM length");
    H2Stream *stream = h2_stream(session, stream_id);
    if (stream == nullptr) {
        return h2_stream_was_used(session, stream_id)
            || h2_connection_error(session, MAL_H2_PROTOCOL_ERROR, "RST_STREAM on idle stream");
    }
    if (session->server && !h2_reset_allowed(session))
        return h2_connection_error(session, MAL_H2_INTERNAL_ERROR, "too many stream resets");
    h2_stream_remove(session, stream);
    MalH2Event *event = h2_event(session, MAL_H2_EVENT_STREAM_RESET, stream_id);
    if (event == nullptr) return h2_connection_error(session, MAL_H2_INTERNAL_ERROR, "out of memory");
    event->error_code = h2_get_u32(payload);
    return true;
}

static bool h2_on_ping(MalH2Session *session, u8 flags, u32 stream_id, const u8 *payload, usize length) {
    if (stream_id != 0) return h2_connection_error(session, MAL_H2_PROTOCOL_ERROR, "PING on a stream");
    if (length != 8) return h2_connection_error(session, MAL_H2_FRAME_SIZE_ERROR, "PING length");
    if ((flags & H2_FLAG_ACK) == 0 && !h2_reactive_frame(session, H2_PING, H2_FLAG_ACK, 0, payload, 8)) return false;
    return h2_event_bytes(session, (flags & H2_FLAG_ACK) ? MAL_H2_EVENT_PING_ACK : MAL_H2_EVENT_PING, 0, payload, 8)
        || h2_connection_error(session, MAL_H2_INTERNAL_ERROR, "out of memory");
}

static bool h2_on_goaway(MalH2Session *session, u32 stream_id, const u8 *payload, usize length) {
    if (stream_id != 0) return h2_connection_error(session, MAL_H2_PROTOCOL_ERROR, "GOAWAY on a stream");
    if (length < 8) return h2_connection_error(session, MAL_H2_FRAME_SIZE_ERROR, "GOAWAY too short");
    session->goaway_received = true;
    session->goaway_last_stream = h2_get_u32(payload) & MAL_H2_MAX_WINDOW;
    if (!h2_event_bytes(session, MAL_H2_EVENT_GOAWAY, session->goaway_last_stream, payload + 8, length - 8))
        return h2_connection_error(session, MAL_H2_INTERNAL_ERROR, "out of memory");
    session->events_tail->error_code = h2_get_u32(payload + 4);
    return true;
}

static bool h2_on_window_update(MalH2Session *session, u32 stream_id, const u8 *payload, usize length) {
    if (length != 4) return h2_connection_error(session, MAL_H2_FRAME_SIZE_ERROR, "WINDOW_UPDATE length");
    u32 increment = h2_get_u32(payload) & MAL_H2_MAX_WINDOW;
    if (stream_id == 0) {
        if (increment == 0) return h2_connection_error(session, MAL_H2_PROTOCOL_ERROR, "zero WINDOW_UPDATE");
        session->send_window += increment;
        if (session->send_window > MAL_H2_MAX_WINDOW)
            return h2_connection_error(session, MAL_H2_FLOW_CONTROL_ERROR, "connection window overflow");
    } else {
        H2Stream *stream = h2_stream(session, stream_id);
        if (stream == nullptr) {
            return h2_stream_was_used(session, stream_id)
                || h2_connection_error(session, MAL_H2_PROTOCOL_ERROR, "WINDOW_UPDATE on idle stream");
        }
        if (increment == 0) return h2_stream_error(session, stream_id, MAL_H2_PROTOCOL_ERROR, "zero WINDOW_UPDATE");
        if (h2_stream_send_window(session, stream) + increment > MAL_H2_MAX_WINDOW)
            return h2_stream_error(session, stream_id, MAL_H2_FLOW_CONTROL_ERROR, "stream window overflow");
        stream->send_offset += increment;
        if (!h2_surplus_update(session, stream))
            return h2_connection_error(session, MAL_H2_INTERNAL_ERROR, "out of memory");
    }
    return h2_event(session, MAL_H2_EVENT_WINDOW, stream_id) != nullptr
        || h2_connection_error(session, MAL_H2_INTERNAL_ERROR, "out of memory");
}

static bool h2_on_frame(MalH2Session *session, u8 type, u8 flags, u32 stream_id, const u8 *payload, usize length) {
    if (session->block_stream != 0) {
        if (type != H2_CONTINUATION || stream_id != session->block_stream)
            return h2_connection_error(session, MAL_H2_PROTOCOL_ERROR, "expected CONTINUATION");
        if (++session->continuations > H2_MAX_CONTINUATIONS)
            return h2_connection_error(session, MAL_H2_INTERNAL_ERROR, "too many CONTINUATION frames");
        if (!h2_append_block(session, payload, length)) return false;
        return (flags & H2_FLAG_END_HEADERS) == 0 || h2_finish_block(session);
    }
    if (!session->settings_received && type != H2_SETTINGS)
        return h2_connection_error(session, MAL_H2_PROTOCOL_ERROR, "preface must start with SETTINGS");
    switch (type) {
        case H2_DATA: return h2_on_data(session, stream_id, flags, payload, length);
        case H2_HEADERS: return h2_on_headers(session, stream_id, flags, payload, length);
        case H2_PRIORITY:
            if (stream_id == 0) return h2_connection_error(session, MAL_H2_PROTOCOL_ERROR, "PRIORITY on stream 0");
            if (length != 5) return h2_stream_error(session, stream_id, MAL_H2_FRAME_SIZE_ERROR, "PRIORITY length");
            return true;
        case H2_RST_STREAM: return h2_on_reset(session, stream_id, payload, length);
        case H2_SETTINGS:
            if (stream_id != 0) return h2_connection_error(session, MAL_H2_PROTOCOL_ERROR, "SETTINGS on a stream");
            if (!session->settings_received && (flags & H2_FLAG_ACK))
                return h2_connection_error(session, MAL_H2_PROTOCOL_ERROR, "preface must start with SETTINGS");
            return h2_on_settings(session, flags, payload, length);
        case H2_PUSH_PROMISE: return h2_on_push_promise(session, stream_id, flags, payload, length);
        case H2_PING: return h2_on_ping(session, flags, stream_id, payload, length);
        case H2_GOAWAY: return h2_on_goaway(session, stream_id, payload, length);
        case H2_WINDOW_UPDATE: return h2_on_window_update(session, stream_id, payload, length);
        case H2_CONTINUATION: return h2_connection_error(session, MAL_H2_PROTOCOL_ERROR, "unexpected CONTINUATION");
        default:
            // Extension frames are ignored (section 4.1).
            return true;
    }
}

bool mal_h2_session_receive(MalH2Session *session, const byte *bytes, usize length) {
    if (session->failed) return false;
    // Whole frames parse straight from the caller's bytes; only an incomplete frame
    // waits in `input`, which then collects what follows until it completes.
    if (session->input_start > 0) {
        session->input_length -= session->input_start;
        memmove(session->input, session->input + session->input_start, session->input_length);
        session->input_start = 0;
    }
    bool buffered = session->input_length > 0;
    if (buffered && length > 0) {
        if (!h2_reserve(&session->input, session->input_length, &session->input_capacity, length))
            return h2_connection_error(session, MAL_H2_INTERNAL_ERROR, "out of memory");
        memcpy(session->input + session->input_length, bytes, length);
        session->input_length += length;
    }
    const u8 *input = buffered ? (const u8 *) session->input : (const u8 *) bytes;
    usize available = buffered ? session->input_length : length;
    usize offset = 0;
    if (!session->preface_received && available > 0) {
        usize compare = available < H2_PREFACE_LENGTH ? available : H2_PREFACE_LENGTH;
        if (memcmp(input, H2_PREFACE, compare) != 0)
            return h2_connection_error(session, MAL_H2_PROTOCOL_ERROR, "invalid connection preface");
        if (compare == H2_PREFACE_LENGTH) {
            session->preface_received = true;
            offset = H2_PREFACE_LENGTH;
        }
    }
    while (session->preface_received && !session->failed && available - offset >= H2_FRAME_HEADER) {
        const u8 *header = input + offset;
        usize frame_length = ((usize) header[0] << 16) | ((usize) header[1] << 8) | header[2];
        if (frame_length > session->local.max_frame_size)
            return h2_connection_error(session, MAL_H2_FRAME_SIZE_ERROR, "frame exceeds MAX_FRAME_SIZE");
        if (available - offset - H2_FRAME_HEADER < frame_length) break;
        u8 type = header[3];
        u8 flags = header[4];
        u32 stream_id = h2_get_u32(header + 5) & MAL_H2_MAX_WINDOW;
        offset += H2_FRAME_HEADER + frame_length;
        if (!h2_on_frame(session, type, flags, stream_id, header + H2_FRAME_HEADER, frame_length)) break;
    }
    usize rest = available - offset;
    if (buffered) {
        if (rest == 0) session->input_length = 0;
        else session->input_start = offset;
    } else if (rest > 0) {
        if (!h2_reserve(&session->input, 0, &session->input_capacity, rest))
            return h2_connection_error(session, MAL_H2_INTERNAL_ERROR, "out of memory");
        memcpy(session->input, input + offset, rest);
        session->input_length = rest;
    }
    return !session->failed;
}

bool mal_h2_session_can_open_stream(const MalH2Session *session) {
    if (session->failed || session->goaway_sent || session->goaway_received) return false;
    if (session->next_stream_id > MAL_H2_MAX_WINDOW) return false;
    // The peer's limit counts as one stream until its SETTINGS arrive: APNs, for
    // one, allows a single stream at first and refuses streams above its limit.
    if (!session->server && !session->settings_received) return session->local_streams == 0;
    return session->remote.max_concurrent_streams == MAL_H2_UNLIMITED
        || session->local_streams < session->remote.max_concurrent_streams;
}

/* Encodes a header block and splits it into HEADERS or PUSH_PROMISE plus
 * CONTINUATION frames that fit the peer's MAX_FRAME_SIZE. */
static bool h2_send_block(MalH2Session *session, u8 type, u32 stream_id, u32 promised, const MalH2Field *fields,
    usize count, bool end_stream) {
    session->scratch_length = 0;
    if (type == H2_PUSH_PROMISE) {
        if (!h2_reserve(&session->scratch, 0, &session->scratch_capacity, 4)) return false;
        h2_put_u32((u8 *) session->scratch, promised);
        session->scratch_length = 4;
    }
    if (!mal_hpack_encode(session->encoder, fields, count, &session->scratch, &session->scratch_length,
            &session->scratch_capacity)) return false;
    usize limit = session->remote.max_frame_size;
    usize offset = 0;
    bool first = true;
    do {
        usize chunk = session->scratch_length - offset;
        if (chunk > limit) chunk = limit;
        bool last = offset + chunk == session->scratch_length;
        u8 flags = last ? H2_FLAG_END_HEADERS : 0;
        if (first && end_stream) flags |= H2_FLAG_END_STREAM;
        if (!h2_frame(session, first ? type : H2_CONTINUATION, flags, stream_id, session->scratch + offset, chunk))
            return false;
        offset += chunk;
        first = false;
    } while (offset < session->scratch_length);
    return true;
}

bool mal_h2_session_submit_request(
    MalH2Session *session, const MalH2Field *fields, usize count, bool end_stream, u32 *stream_id) {
    if (session->server || !mal_h2_session_can_open_stream(session)) return false;
    u32 id = session->next_stream_id;
    H2Stream *stream = h2_stream_new(session, id, H2_STREAM_OPEN);
    if (stream == nullptr) return false;
    session->next_stream_id += 2;
    if (!h2_send_block(session, H2_HEADERS, id, 0, fields, count, end_stream)) {
        h2_connection_error(session, MAL_H2_INTERNAL_ERROR, "out of memory");
        return false;
    }
    if (end_stream) h2_close_local(session, stream);
    *stream_id = id;
    return true;
}

bool mal_h2_session_submit_headers(
    MalH2Session *session, u32 stream_id, const MalH2Field *fields, usize count, bool end_stream) {
    if (session->failed) return false;
    H2Stream *stream = h2_stream(session, stream_id);
    if (stream == nullptr || stream->state == H2_STREAM_HALF_CLOSED_LOCAL || stream->state == H2_STREAM_RESERVED_REMOTE)
        return false;
    if (stream->state == H2_STREAM_RESERVED_LOCAL) {
        stream->state = H2_STREAM_HALF_CLOSED_REMOTE;
        h2_stream_count(session, stream);
    }
    if (!h2_send_block(session, H2_HEADERS, stream_id, 0, fields, count, end_stream)) {
        h2_connection_error(session, MAL_H2_INTERNAL_ERROR, "out of memory");
        return false;
    }
    if (end_stream) h2_close_local(session, stream);
    return true;
}

bool mal_h2_session_submit_push_promise(
    MalH2Session *session, u32 parent_id, const MalH2Field *fields, usize count, u32 *promised_id) {
    if (!session->server || session->failed || session->goaway_sent || session->goaway_received
        || session->remote.enable_push == 0 || session->next_stream_id > MAL_H2_MAX_WINDOW) return false;
    H2Stream *parent = h2_stream(session, parent_id);
    if (parent == nullptr || (parent->state != H2_STREAM_OPEN && parent->state != H2_STREAM_HALF_CLOSED_REMOTE))
        return false;
    u32 id = session->next_stream_id;
    if (h2_stream_new(session, id, H2_STREAM_RESERVED_LOCAL) == nullptr) return false;
    session->next_stream_id += 2;
    if (!h2_send_block(session, H2_PUSH_PROMISE, parent_id, id, fields, count, false)) {
        h2_connection_error(session, MAL_H2_INTERNAL_ERROR, "out of memory");
        return false;
    }
    *promised_id = id;
    return true;
}

i64 mal_h2_session_submit_data(
    MalH2Session *session, u32 stream_id, const byte *bytes, usize length, bool end_stream) {
    if (session->failed) return -1;
    H2Stream *stream = h2_stream(session, stream_id);
    if (stream == nullptr || stream->state == H2_STREAM_HALF_CLOSED_LOCAL || stream->state == H2_STREAM_RESERVED_LOCAL
        || stream->state == H2_STREAM_RESERVED_REMOTE) return -1;
    usize sent = 0;
    while (sent < length) {
        i64 window = h2_stream_send_window(session, stream);
        if (session->send_window < window) window = session->send_window;
        if (window <= 0) break;
        usize chunk = length - sent;
        if (chunk > (usize) window) chunk = (usize) window;
        if (chunk > session->remote.max_frame_size) chunk = session->remote.max_frame_size;
        bool last = end_stream && sent + chunk == length;
        if (!h2_frame(session, H2_DATA, last ? H2_FLAG_END_STREAM : 0, stream_id, bytes + sent, chunk)) {
            h2_connection_error(session, MAL_H2_INTERNAL_ERROR, "out of memory");
            return -1;
        }
        stream->send_offset -= (i64) chunk;
        session->send_window -= (i64) chunk;
        sent += chunk;
    }
    // A shrinking surplus only moves the stream down the heap, which needs no memory.
    if (stream->surplus_slot != 0) h2_surplus_update(session, stream);
    if (end_stream && sent == length) {
        if (length == 0 && !h2_frame(session, H2_DATA, H2_FLAG_END_STREAM, stream_id, nullptr, 0)) {
            h2_connection_error(session, MAL_H2_INTERNAL_ERROR, "out of memory");
            return -1;
        }
        h2_close_local(session, stream);
    }
    return (i64) sent;
}

void mal_h2_session_submit_reset(MalH2Session *session, u32 stream_id, u32 error_code) {
    if (session->failed) return;
    H2Stream *stream = h2_stream(session, stream_id);
    if (stream == nullptr) return;
    h2_stream_remove(session, stream);
    if (!h2_send_reset(session, stream_id, error_code))
        h2_connection_error(session, MAL_H2_INTERNAL_ERROR, "out of memory");
}

bool mal_h2_session_submit_settings(
    MalH2Session *session, const MalH2Settings *settings, MalH2SettingsMask mask) {
    if (session->failed || !h2_validate_settings(settings, mask)) return false;
    if (session->server) mask &= ~(1u << MAL_H2_SETTING_ENABLE_PUSH);
    return h2_write_settings(session, settings, mask);
}

bool mal_h2_session_submit_ping(MalH2Session *session, const byte payload[8]) {
    return !session->failed && h2_frame(session, H2_PING, 0, 0, payload, 8);
}

bool mal_h2_session_submit_goaway(
    MalH2Session *session, u32 error_code, const byte *debug, usize debug_length) {
    if (session->failed) return false;
    if (!h2_output_reserve(session, H2_FRAME_HEADER + 8 + debug_length)) return false;
    u8 header[8];
    h2_put_u32(header, session->last_peer_stream);
    h2_put_u32(header + 4, error_code);
    byte *payload = malloc(8 + debug_length);
    if (payload == nullptr) return false;
    memcpy(payload, header, 8);
    if (debug_length) memcpy(payload + 8, debug, debug_length);
    bool ok = h2_frame(session, H2_GOAWAY, 0, 0, payload, 8 + debug_length);
    free(payload);
    if (ok) session->goaway_sent = true;
    return ok;
}

void mal_h2_session_consume(MalH2Session *session, u32 stream_id, usize length) {
    if (session->failed || length == 0) return;
    if (!h2_stream_credit(session, h2_stream(session, stream_id), length))
        h2_connection_error(session, MAL_H2_INTERNAL_ERROR, "out of memory");
}

void mal_h2_session_set_connection_window(MalH2Session *session, u32 window) {
    if (session->failed || window <= session->receive_target) return;
    u32 increment = window - session->receive_target;
    session->receive_target = window;
    if (h2_window_update(session, 0, increment)) session->receive_window += increment;
    else h2_connection_error(session, MAL_H2_INTERNAL_ERROR, "out of memory");
}

const MalH2Settings *mal_h2_session_remote_settings(const MalH2Session *session) {
    return &session->remote;
}

const MalH2Settings *mal_h2_session_local_settings(const MalH2Session *session) {
    return &session->local;
}

i64 mal_h2_session_send_window(const MalH2Session *session, u32 stream_id) {
    H2Stream *stream = h2_stream(session, stream_id);
    if (stream == nullptr) return -1;
    i64 window = h2_stream_send_window(session, stream);
    return window < session->send_window ? window : session->send_window;
}

i64 mal_h2_session_connection_send_window(const MalH2Session *session) {
    return session->send_window;
}

i64 mal_h2_session_connection_receive_window(const MalH2Session *session) {
    return session->receive_window;
}

bool mal_h2_session_stream_exists(const MalH2Session *session, u32 stream_id) {
    return h2_stream(session, stream_id) != nullptr;
}

bool mal_h2_session_stream_writable(const MalH2Session *session, u32 stream_id) {
    H2Stream *stream = h2_stream(session, stream_id);
    return stream != nullptr && (stream->state == H2_STREAM_OPEN || stream->state == H2_STREAM_HALF_CLOSED_REMOTE);
}

usize mal_h2_session_open_streams(const MalH2Session *session) {
    return session->stream_count;
}

bool mal_h2_session_goaway_received(const MalH2Session *session) {
    return session->goaway_received;
}

bool mal_h2_session_goaway_sent(const MalH2Session *session) {
    return session->goaway_sent;
}

bool mal_h2_session_failed(const MalH2Session *session) {
    return session->failed;
}

u32 mal_h2_session_last_peer_stream(const MalH2Session *session) {
    return session->last_peer_stream;
}

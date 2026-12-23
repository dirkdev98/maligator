#include "runtime_plan_cache.h"

#include "heap_string.h"

#include <pthread.h>
#include <stdlib.h>
#include <string.h>

enum {
    DEFAULT_CAPACITY = 64,
    BUCKET_COUNT = 128,
    /* The most recently evicted keys a lookup recognizes, whatever the capacity. */
    GHOST_COUNT = 256,
};

/* The retained bytes of a cache without a smaller heap limit. */
static const usize default_byte_limit = (usize) 4 << 20;

/* A copy of one string of the key, readable as a string outside the heap. */
typedef struct KeyText {
    bool present;
    MalString string;
} KeyText;

typedef struct Entry {
    struct Entry *newer;
    struct Entry *older;
    struct Entry *next;
    u64 hash;
    MalRuntimeGoal goal;
    MalDynamicFunctionKind kind;
    bool shadowed_primordials;
    KeyText text;
    KeyText parameters;
    KeyText layout;
    /* The cache's own reference. */
    MalPortablePlan *plan;
    /* The entry and its key copies, which follow it in one allocation. */
    usize overhead;
    /* What the entry counts against the cache's limit: its plan and its overhead. */
    usize bytes;
} Entry;

typedef struct Counters {
    /* Lookups, by outcome: a hit, a key never kept or long gone, a key evicted lately, a disabled cache. */
    u64 warm;
    u64 cold;
    u64 evicted;
    u64 disabled;
    /* Compilations after a lookup, and those that produced no plan. */
    u64 compiles;
    u64 failures;
    u64 inserts;
    /* Plans too large to keep without flushing the cache. */
    u64 oversize;
    /* Entries dropped for room, and entries dropped under memory pressure. */
    u64 evictions;
    u64 trims;
} Counters;

struct MalRuntimePlanCache {
    MalVm *vm;
    u32 capacity;
    u32 count;
    usize byte_limit;
    usize bytes;
    usize peak_bytes;
    Entry *newest;
    Entry *oldest;
    Entry *buckets[BUCKET_COUNT];
    u64 *ghosts;
    u32 ghost_count;
    u32 ghost_next;
    bool print_stats;
    Counters counters;
};

static u32 configured_capacity(void) {
    const char *configured = getenv("MAL_EVAL_PLAN_CACHE");
    if (configured == nullptr || configured[0] == '\0') return DEFAULT_CAPACITY;
    if (strcmp(configured, "off") == 0) return 0;
    char *end;
    unsigned long capacity = strtoul(configured, &end, 10);
    return *end == '\0' && capacity <= UINT32_MAX ? (u32) capacity : DEFAULT_CAPACITY;
}

/*
 * A process that exits without tearing its isolate down still reports, from the
 * thread that exits. Every other isolate reports at teardown.
 */
static MAL_ISOLATE_LOCAL MalRuntimePlanCache *exit_report;
static pthread_once_t exit_report_registered = PTHREAD_ONCE_INIT;

static void report_at_exit(void) {
    if (exit_report != nullptr) mal_runtime_plan_cache_print(exit_report, stderr);
}

static void register_exit_report(void) {
    if (atexit(report_at_exit) != 0) abort();
}

MalRuntimePlanCache *mal_runtime_plan_cache_new(MalVm *vm) {
    MalRuntimePlanCache *cache = calloc(1, sizeof *cache);
    if (cache == nullptr) return nullptr;
    cache->vm = vm;
    cache->capacity = configured_capacity();
    cache->byte_limit = default_byte_limit;
    usize heap_limit = vm->heap.max_heap_bytes;
    if (heap_limit != 0 && heap_limit / 16 < cache->byte_limit) cache->byte_limit = heap_limit / 16;
    cache->ghost_count = cache->capacity > 0 ? GHOST_COUNT : 0;
    if (cache->ghost_count > 0) {
        cache->ghosts = calloc(cache->ghost_count, sizeof *cache->ghosts);
        if (cache->ghosts == nullptr) {
            free(cache);
            return nullptr;
        }
    }
    const char *stats = getenv("MAL_EVAL_PLAN_CACHE_STATS");
    cache->print_stats = stats != nullptr && strcmp(stats, "1") == 0;
    if (cache->print_stats) {
        if (pthread_once(&exit_report_registered, register_exit_report) != 0) abort();
        exit_report = cache;
    }
    return cache;
}

static u64 mix(u64 hash, u64 value) {
    hash = (hash ^ value) * 0x100000001B3ULL;
    return hash ^ (hash >> 29);
}

static u64 string_hash(MalValue value) {
    return mal_value_is_string(value) ? mal_string_hash(mal_value_to_string(value)) : 0x5bd1e995ULL;
}

static u64 request_hash(const MalRuntimeRequest *request) {
    u64 hash = ((u64) request->shadowed_primordials << 16 | (u64) request->goal << 8 |
        (u64) request->kind) * 0x9E3779B97F4A7C15ULL;
    hash = mix(hash, string_hash(request->text));
    hash = mix(hash, string_hash(request->parameters));
    return mix(hash, string_hash(request->layout));
}

static bool text_matches(const KeyText *key, MalValue value) {
    if (!mal_value_is_string(value)) return !key->present;
    return key->present && mal_string_equals(mal_value_to_string(value), &key->string);
}

static bool entry_matches(const Entry *entry, u64 hash, const MalRuntimeRequest *request) {
    return entry->hash == hash && entry->goal == request->goal &&
        entry->shadowed_primordials == request->shadowed_primordials &&
        (request->goal != MAL_RUNTIME_GOAL_FUNCTION || entry->kind == request->kind) &&
        text_matches(&entry->text, request->text) &&
        text_matches(&entry->parameters, request->parameters) &&
        text_matches(&entry->layout, request->layout);
}

static Entry *find_entry(const MalRuntimePlanCache *cache, u64 hash, const MalRuntimeRequest *request) {
    for (Entry *entry = cache->buckets[hash % BUCKET_COUNT]; entry != nullptr; entry = entry->next) {
        if (entry_matches(entry, hash, request)) return entry;
    }
    return nullptr;
}

static void unlink_recency(MalRuntimePlanCache *cache, Entry *entry) {
    if (entry->newer != nullptr) entry->newer->older = entry->older;
    else cache->newest = entry->older;
    if (entry->older != nullptr) entry->older->newer = entry->newer;
    else cache->oldest = entry->newer;
    entry->newer = entry->older = nullptr;
}

static void link_newest(MalRuntimePlanCache *cache, Entry *entry) {
    entry->older = cache->newest;
    if (cache->newest != nullptr) cache->newest->newer = entry;
    cache->newest = entry;
    if (cache->oldest == nullptr) cache->oldest = entry;
}

static void remove_entry(MalRuntimePlanCache *cache, Entry *entry) {
    Entry **link = &cache->buckets[entry->hash % BUCKET_COUNT];
    while (*link != entry) link = &(*link)->next;
    *link = entry->next;
    unlink_recency(cache, entry);
    cache->count--;
    cache->bytes -= entry->bytes;
    if (cache->ghost_count > 0) {
        cache->ghosts[cache->ghost_next] = entry->hash;
        cache->ghost_next = (cache->ghost_next + 1) % cache->ghost_count;
    }
    mal_poc_release_code(cache->vm, entry->overhead);
    // Registrations hold their own references, so this frees the plan only if none runs it.
    mal_portable_plan_release(entry->plan);
    free(entry);
}

MalPortablePlan *mal_runtime_plan_cache_find(MalRuntimePlanCache *cache, const MalRuntimeRequest *request) {
    if (cache->capacity == 0) {
        cache->counters.disabled++;
        return nullptr;
    }
    u64 hash = request_hash(request);
    Entry *entry = find_entry(cache, hash, request);
    if (entry != nullptr) {
        cache->counters.warm++;
        unlink_recency(cache, entry);
        link_newest(cache, entry);
        mal_portable_plan_retain(entry->plan);
        return entry->plan;
    }
    bool evicted = false;
    for (u32 i = 0; i < cache->ghost_count && !evicted; i++) evicted = cache->ghosts[i] == hash;
    if (evicted) cache->counters.evicted++;
    else cache->counters.cold++;
    return nullptr;
}

static usize text_bytes(MalValue value) {
    if (!mal_value_is_string(value)) return 0;
    const MalString *string = mal_value_to_string(value);
    // One spare byte aligns a UTF-16 copy that follows a Latin-1 one of odd length.
    return string->latin1 ? string->length : (usize) string->length * sizeof(c16) + 1;
}

static u8 *copy_text(KeyText *key, MalValue value, u8 *at) {
    key->present = mal_value_is_string(value);
    if (!key->present) return at;
    MalString *string = mal_value_to_string(value);
    usize length = mal_string_length(string);
    if (string->latin1) {
        mal_string_copy_latin1_to(string, at);
        mal_string_init_external_latin1(&key->string, at, length);
        return at + length;
    }
    c16 *units = (c16 *) (((uptr) at + 1) & ~(uptr) 1);
    mal_string_copy_range_to(string, 0, length, units);
    mal_string_init_external(&key->string, units, length);
    return (u8 *) (units + length);
}

void mal_runtime_plan_cache_compiled(
    MalRuntimePlanCache *cache, const MalRuntimeRequest *request, MalPortablePlan *plan) {
    cache->counters.compiles++;
    if (plan == nullptr) {
        cache->counters.failures++;
        return;
    }
    if (cache->capacity == 0) return;
    u64 hash = request_hash(request);
    if (find_entry(cache, hash, request) != nullptr) return;
    usize overhead = sizeof(Entry) + text_bytes(request->text) + text_bytes(request->parameters) +
        text_bytes(request->layout);
    usize bytes = mal_portable_plan_bytes(plan) + overhead;
    // One plan above a quarter of the limit would flush most of what the cache holds.
    if (bytes > cache->byte_limit / 4) {
        cache->counters.oversize++;
        return;
    }
    Entry *entry = malloc(overhead);
    if (entry == nullptr) return;
    *entry = (Entry) {
        .hash = hash, .goal = request->goal, .kind = request->kind,
        .shadowed_primordials = request->shadowed_primordials, .plan = plan,
        .overhead = overhead, .bytes = bytes,
    };
    u8 *at = (u8 *) (entry + 1);
    at = copy_text(&entry->text, request->text, at);
    at = copy_text(&entry->parameters, request->parameters, at);
    copy_text(&entry->layout, request->layout, at);
    while (cache->count >= cache->capacity || cache->bytes + bytes > cache->byte_limit) {
        remove_entry(cache, cache->oldest);
        cache->counters.evictions++;
    }
    mal_portable_plan_retain(plan);
    mal_poc_charge_code(cache->vm, overhead);
    entry->next = cache->buckets[hash % BUCKET_COUNT];
    cache->buckets[hash % BUCKET_COUNT] = entry;
    link_newest(cache, entry);
    cache->count++;
    cache->bytes += bytes;
    if (cache->bytes > cache->peak_bytes) cache->peak_bytes = cache->bytes;
    cache->counters.inserts++;
}

void mal_runtime_plan_cache_trim(MalRuntimePlanCache *cache) {
    cache->counters.trims += cache->count;
    while (cache->oldest != nullptr) remove_entry(cache, cache->oldest);
}

void mal_runtime_plan_cache_free(MalRuntimePlanCache *cache) {
    if (cache->print_stats) mal_runtime_plan_cache_print(cache, stderr);
    if (exit_report == cache) exit_report = nullptr;
    while (cache->oldest != nullptr) remove_entry(cache, cache->oldest);
    free(cache->ghosts);
    free(cache);
}

void mal_runtime_plan_cache_print(const MalRuntimePlanCache *cache, FILE *stream) {
    const Counters *c = &cache->counters;
    fprintf(stream,
        "{\"evalPlanCache\":{\"capacity\":%u,\"byteLimit\":%zu,\"warm\":%llu,\"cold\":%llu,"
        "\"evicted\":%llu,\"disabled\":%llu,\"compiles\":%llu,\"failures\":%llu,\"inserts\":%llu,"
        "\"oversize\":%llu,\"evictions\":%llu,\"trims\":%llu,\"entries\":%u,\"bytes\":%zu,"
        "\"peakBytes\":%zu,\"atoms\":%u}}\n",
        cache->capacity, cache->byte_limit, (unsigned long long) c->warm,
        (unsigned long long) c->cold, (unsigned long long) c->evicted,
        (unsigned long long) c->disabled, (unsigned long long) c->compiles,
        (unsigned long long) c->failures, (unsigned long long) c->inserts,
        (unsigned long long) c->oversize, (unsigned long long) c->evictions,
        (unsigned long long) c->trims, cache->count, cache->bytes, cache->peak_bytes,
        cache->vm->atoms.size);
}

/*
 * mal_i18n.h — C ABI for the `mal_i18n` Rust shim (ICU4X / temporal_rs).
 *
 * Hand-maintained to mirror the `#[no_mangle] extern "C"` surface in
 * runtime/rust/src/lib.rs. The C runtime owns all JS-spec glue; this header
 * exposes only flat i18n primitives.
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/* Identifies the flat transport contract shared with lib.rs. */
#define MAL_I18N_ABI_VERSION 21u

/* Status codes for fallible entry points; mapped to JS exceptions by the C side. */
typedef enum MalI18nStatus {
    MAL_I18N_OK = 0,
    MAL_I18N_RANGE = 1,           /* value out of spec range  -> RangeError */
    MAL_I18N_INVALID = 2,         /* invalid locale/option    -> RangeError */
    MAL_I18N_INTERNAL = 3,        /* internal library error   -> RangeError */
    MAL_I18N_BUFFER_TOO_SMALL = 4 /* retry with reported `needed` length    */
} MalI18nStatus;

/* Returns the ABI version compiled into the linked archive. */
uint32_t mal_i18n_abi_version(void);

/* Spike-only smoke test; removed once a real primitive exists. */
uint32_t mal_i18n_spike_roundtrip(uint32_t x);

/* ---- Timezone: Date's LocalTZA, backed by a bundled IANA tzdb. ---- */

/* Offset east-of-UTC (ms) of the system zone at UTC instant epoch_ms. */
int64_t mal_i18n_local_offset_ms(int64_t epoch_ms);

/* The same offset, with the instants that share it: from *from, at `since` or later, up to *to. */
int64_t mal_i18n_local_offset_span(int64_t epoch_ms, int64_t since, int64_t *from, int64_t *to);

/* Map a local wall-clock (ms-since-epoch as if UTC) back to the UTC instant. */
int64_t mal_i18n_utc_from_local_ms(int64_t local_ms);

/* Write the system zone's IANA name (UTF-8) into buf (<= cap bytes); returns
 * the full length (probe with cap == 0). */
int32_t mal_i18n_local_tz_name(uint8_t *buf, int32_t cap);

/* ---- Intl.Locale ----
 * Each writes UTF-8 into `out` (<= out_cap bytes) and returns the full length,
 * or -1 if the tag is structurally invalid. */
int32_t mal_i18n_canonicalize_locale(const uint8_t *tag, size_t tag_len, uint8_t *out, int32_t out_cap);
/* The default locale, in canonical form. */
int32_t mal_i18n_default_locale(uint8_t *out, int32_t out_cap);
/* The application's locale that best fits a canonical tag, with the tag's extensions,
 * or -1 when it has none. */
int32_t mal_i18n_available_locale(const uint8_t *tag, size_t tag_len, uint8_t *out, int32_t out_cap);
typedef struct MalI18nWeekInfo {
    uint8_t first_day;
    uint8_t weekend; /* Monday is bit zero. */
} MalI18nWeekInfo;
MalI18nWeekInfo mal_i18n_locale_week_info(const uint8_t *tag, size_t tag_len);
/* CLDR script direction: 1 right to left, 0 left to right, -1 unknown. */
int32_t mal_i18n_locale_direction(const uint8_t *tag, size_t tag_len);
int32_t mal_i18n_locale_maximize(const uint8_t *tag, size_t tag_len, uint8_t *out, int32_t out_cap);
int32_t mal_i18n_locale_minimize(const uint8_t *tag, size_t tag_len, uint8_t *out, int32_t out_cap);
/* An absent first-day keyword returns MAL_LOCALE_FIELD_ABSENT; a present empty
 * keyword returns zero. */
int32_t mal_i18n_locale_field(const uint8_t *tag, size_t tag_len, int32_t field, uint8_t *out, int32_t out_cap);
#define MAL_LOCALE_FIELD_ABSENT (-2)

/* mal_i18n_locale_field selectors. */
#define MAL_LOCALE_FIELD_BASE_NAME 0
#define MAL_LOCALE_FIELD_LANGUAGE 1
#define MAL_LOCALE_FIELD_SCRIPT 2
#define MAL_LOCALE_FIELD_REGION 3
#define MAL_LOCALE_FIELD_CALENDAR 4
#define MAL_LOCALE_FIELD_COLLATION 5
#define MAL_LOCALE_FIELD_HOUR_CYCLE 6
#define MAL_LOCALE_FIELD_CASE_FIRST 7
#define MAL_LOCALE_FIELD_NUMERIC 8
#define MAL_LOCALE_FIELD_NUMBERING_SYSTEM 9
#define MAL_LOCALE_FIELD_VARIANTS 10
#define MAL_LOCALE_FIELD_FIRST_DAY_OF_WEEK 11
#define MAL_LOCALE_FIELD_PREFERRED_HOUR_CYCLE 12
#define MAL_LOCALE_FIELD_PREFERRED_CALENDARS 13
#define MAL_LOCALE_FIELD_PREFERRED_COLLATIONS 14
#define MAL_LOCALE_FIELD_PREFERRED_NUMBERING 15

/* ---- Intl.Collator ---- */
typedef struct MalI18nCollatorResolved {
    const uint8_t *locale;
    size_t locale_len;
    const uint8_t *collation;
    size_t collation_len;
    int32_t ignore_punctuation;
    int32_t numeric;
    int32_t case_first; /* 0 off, 1 upper, 2 lower */
} MalI18nCollatorResolved;

/* Returns an opaque handle, or NULL on failure. The strings of `resolved` borrow it.
 * strength: 0 primary, 1 secondary, 2 tertiary. For the rest 0 leaves it to the locale:
 * numeric and ignore_punctuation: 1 on, 2 off; case_first: 1 upper, 2 lower, 3 off. */
void *mal_i18n_collator_new(
    const uint8_t *locale, size_t locale_len, const uint8_t *collation, size_t collation_len, int32_t search,
    int32_t strength, int32_t case_level, int32_t numeric, int32_t case_first, int32_t ignore_punctuation,
    MalI18nCollatorResolved *resolved);
int32_t mal_i18n_collator_compare_utf16(void *handle, const uint16_t *a, size_t a_len, const uint16_t *b, size_t b_len);
/* Default locale plan: -1/0/1, or 2 if it could not be built. */
int32_t mal_i18n_default_collator_compare_utf16(const uint16_t *a, size_t a_len, const uint16_t *b, size_t b_len);
/* Prepared options: strength bits 0-1, case level bit 2, numeric bit 3, case first bits 4-5.
 * Locale bytes are canonicalized and negotiated on cache miss; returns -1/0/1, or 2 on invalid input. */
int32_t mal_i18n_prepared_collator_compare_utf16(const uint8_t *locale, size_t locale_len, int32_t options, const uint16_t *a, size_t a_len, const uint16_t *b, size_t b_len, uint8_t *cache_hit);
void mal_i18n_collator_free(void *handle); /* null-tolerant; ABI v2+ */

/* ---- Intl.PluralRules ----
 * category: 0 zero, 1 one, 2 two, 3 few, 4 many, 5 other. */
/* kind: 0 the decimal in `text`, 1 the integer in `text` with the prefix of `radix`, 2 negative
 * zero, 3 NaN, 4 Infinity, 5 -Infinity, 6 the digits of a BigInt in `text`. */
typedef struct MalI18nNumericOperand {
    const uint8_t *text;
    size_t length;
    int32_t kind;
    uint32_t radix;
} MalI18nNumericOperand;
void *mal_i18n_plural_rules_new(const uint8_t *locale, size_t locale_len, int32_t ordinal, int32_t notation, int32_t compact_display,
    int32_t min_integer, int32_t min_fraction, int32_t max_fraction, int32_t min_significant,
    int32_t max_significant, int32_t rounding_mode, int32_t increment, int32_t priority, int32_t strip_zero);
int32_t mal_i18n_plural_category(void *handle, const MalI18nNumericOperand *start, const MalI18nNumericOperand *end);
uint32_t mal_i18n_plural_categories(void *handle);
void mal_i18n_plural_rules_free(void *handle); /* null-tolerant; ABI v2+ */

/* Intl.NumberFormat: decimal input preserves its mathematical digits. kind:
 * 0 decimal, 1 radix integer, 2 negative zero, 3 NaN, 4 +Infinity, 5 -Infinity.
 * Parts use UTF-16 offsets; count-only/probe calls use zero capacities.
 * unit is -1 except for Duration fields, where it follows the duration-record
 * field order. Unit display long/short/narrow = 0..2.
 * Grouping never/auto/always/min2 = 0..3; sign auto/never/always/exceptZero/negative
 * = 0..4. Rounding halfExpand/ceil/floor/expand/trunc/halfCeil/halfFloor/halfTrunc/
 * halfEven = 0..8. Resolved metadata borrows the plan until free. */
typedef struct MalI18nNumberResolved {
    const uint8_t *locale;
    size_t locale_len;
    const uint8_t *numbering;
    size_t numbering_len;
    size_t heap_bytes;
    int32_t style;
    int32_t notation;
    int32_t compact_display;
    uint8_t currency[3];
    int32_t currency_display;
    int32_t currency_sign;
    const uint8_t *unit;
    size_t unit_len;
    int32_t unit_display;
    int32_t min_integer;
    int32_t min_fraction;
    int32_t max_fraction;
    int32_t min_significant;
    int32_t max_significant;
    int32_t grouping;
    int32_t sign_display;
    int32_t rounding_mode;
    int32_t increment;
    int32_t priority;
    int32_t strip_zero;
} MalI18nNumberResolved;
/* Spans index UTF-16 code units; unit is -1 outside DurationFormat fields and ranges. */
typedef struct MalI18nFormattedPart {
    size_t start;
    size_t len;
    int32_t kind;
    int32_t unit;
} MalI18nFormattedPart;
int32_t mal_i18n_unit_is_valid(const uint8_t *unit, size_t length);
int32_t mal_i18n_currency_digits(const uint8_t currency[3]);
void *mal_i18n_number_formatter_new(const uint8_t *locale, size_t locale_len, const uint8_t *numbering, size_t numbering_len, int32_t style, int32_t notation, int32_t compact_display, const uint8_t currency[3], int32_t currency_display, int32_t currency_sign, const uint8_t *unit, size_t unit_len, int32_t unit_display, int32_t min_integer, int32_t min_fraction, int32_t max_fraction, int32_t min_significant, int32_t max_significant, int32_t grouping, int32_t sign_display, int32_t rounding_mode, int32_t increment, int32_t priority, int32_t strip_zero, MalI18nNumberResolved *resolved);
void mal_i18n_number_formatter_resolved(void *handle, MalI18nNumberResolved *resolved);
/* Formats a number, or a range when end is not null. Returns the UTF-16 length, -1 on
 * failure or -2 for a range with NaN. The unit of a range's parts is their source:
 * shared/startRange/endRange = 0..2. */
int32_t mal_i18n_number_formatter_format(const void *handle, const MalI18nNumericOperand *start, const MalI18nNumericOperand *end, uint16_t *out, size_t out_cap, MalI18nFormattedPart *spans, size_t spans_cap, size_t *spans_needed);
size_t mal_i18n_number_formatter_free(void *handle);
int32_t mal_i18n_number_format_default(const uint8_t *text, size_t length, uint16_t *out, size_t out_cap);

/* ---- Intl.DateTimeFormat ----
 * The options of a formatter by index, where 0 is an absent one. Components: numeric,
 * 2-digit, short, long, narrow = 1..5, or a number of digits. */
typedef enum MalI18nDateTimeOption {
    MAL_DATE_HOUR12,      /* false, true */
    MAL_DATE_HOUR_CYCLE,  /* h11, h12, h23, h24 */
    MAL_DATE_WEEKDAY,
    MAL_DATE_ERA,
    MAL_DATE_YEAR,
    MAL_DATE_MONTH,
    MAL_DATE_DAY,
    MAL_DATE_DAY_PERIOD,
    MAL_DATE_HOUR,
    MAL_DATE_MINUTE,
    MAL_DATE_SECOND,
    MAL_DATE_FRACTIONAL_SECOND_DIGITS,
    MAL_DATE_TIME_ZONE_NAME, /* short, long, shortOffset, longOffset, shortGeneric, longGeneric */
    MAL_DATE_DATE_STYLE,  /* full, long, medium, short */
    MAL_DATE_TIME_STYLE,
    MAL_DATE_REQUIRED,    /* a MalI18nDateTimeFields */
    MAL_DATE_DEFAULTS,
    MAL_DATE_OPTION_COUNT,
} MalI18nDateTimeOption;
/* ECMA-402's `required` and `defaults`. */
typedef enum MalI18nDateTimeFields {
    MAL_DATE_FIELDS_ALL,
    MAL_DATE_FIELDS_DATE,
    MAL_DATE_FIELDS_TIME,
    MAL_DATE_FIELDS_ZONED = 5, /* also the zone's name, only as defaults */
} MalI18nDateTimeFields;
/* What is formatted: a time value or a Temporal object. */
typedef enum MalI18nDateTimeKind {
    MAL_DATE_KIND_NUMBER,
    MAL_DATE_KIND_INSTANT,
    MAL_DATE_KIND_PLAIN_DATE,
    MAL_DATE_KIND_PLAIN_DATE_TIME,
    MAL_DATE_KIND_PLAIN_TIME,
    MAL_DATE_KIND_PLAIN_YEAR_MONTH,
    MAL_DATE_KIND_PLAIN_MONTH_DAY,
} MalI18nDateTimeKind;
typedef struct MalI18nDateTimeRequest {
    const uint8_t *locale;
    size_t locale_len;
    const uint8_t *calendar;
    size_t calendar_len;
    const uint8_t *numbering;
    size_t numbering_len;
    uint8_t options[MAL_DATE_OPTION_COUNT];
} MalI18nDateTimeRequest;
typedef struct MalI18nDateTimeResolved {
    const uint8_t *locale;
    size_t locale_len;
    const uint8_t *calendar;
    size_t calendar_len;
    const uint8_t *numbering;
    size_t numbering_len;
    size_t heap_bytes;
    uint8_t options[MAL_DATE_OPTION_COUNT];
} MalI18nDateTimeResolved;
typedef struct MalI18nDateTimeValue {
    int32_t kind;
    /* From the start of 1970, in UTC for a value without a zone. */
    double epoch_ms;
    /* That of a Temporal object, or empty. */
    const uint8_t *calendar;
    size_t calendar_len;
} MalI18nDateTimeValue;
typedef enum MalI18nDateTimeFailure {
    MAL_DATE_FAILURE_INTERNAL = -1,
    /* The options ask for no field that the value has. */
    MAL_DATE_FAILURE_NO_OVERLAP = -2,
    MAL_DATE_FAILURE_CALENDAR = -3,
} MalI18nDateTimeFailure;
typedef struct MalI18nDateZone MalI18nDateZone;
MalI18nDateZone *mal_i18n_datetime_zone_new(const uint8_t *zone, size_t zone_len, uint8_t *identifier, size_t identifier_cap, size_t *identifier_len);
void mal_i18n_datetime_zone_free(MalI18nDateZone *zone);
/* Takes ownership of zone, which is null for the system's, also when it returns null. */
void *mal_i18n_datetime_formatter_new(const MalI18nDateTimeRequest *request, MalI18nDateZone *zone);
/* The texts live as long as the formatter. Returns false on failure. */
bool mal_i18n_datetime_formatter_resolved(const void *handle, MalI18nDateTimeResolved *resolved);
/* Formats one date, or a range when end is not null, whose values have the same kind. The
 * unit of a part is -1, or for a range its source: shared, startRange, endRange = 0..2.
 * Returns the full UTF-16 length, including units beyond capacity, or a
 * MalI18nDateTimeFailure. */
int32_t mal_i18n_datetime_formatter_format(const void *handle, const MalI18nDateTimeValue *start, const MalI18nDateTimeValue *end, uint16_t *out, size_t out_cap, MalI18nFormattedPart *spans, size_t spans_cap, size_t *spans_needed);
size_t mal_i18n_datetime_formatter_free(void *handle);

/* ---- Intl.ListFormat ----
 * A borrowed UTF-16 string (mirrors Rust MalU16Str). */
typedef struct MalU16Str {
    const uint16_t *ptr;
    size_t len;
} MalU16Str;

/* list_type: 0 conjunction, 1 disjunction, 2 unit; length: 0 long,
 * 1 short, 2 narrow. The handle owns the locale's immutable ICU plan. */
void *mal_i18n_list_formatter_new(const uint8_t *locale, size_t locale_len, int32_t list_type, int32_t length);
void mal_i18n_list_formatter_free(void *handle);

typedef struct MalI18nListLiteral {
    size_t start;
    size_t len;
} MalI18nListLiteral;

/* Write UTF-16 literal units and items_count + 1 spans, alternating with the
 * original elements. Return required literal capacity, or -1 on failure. Input
 * spans are borrowed for this call only. No JS allocation/callback may occur
 * while they are borrowed. An undersized out buffer receives a prefix; retry
 * with the returned capacity. spans_cap must be at least items_count + 1. */
int32_t mal_i18n_list_formatter_literals(const void *handle, const MalU16Str *items, size_t items_count, uint16_t *out, size_t out_cap, MalI18nListLiteral *spans, size_t spans_cap);

/* ---- Intl.Segmenter ----
 * granularity: 0 grapheme, 1 word, 2 sentence. Writes segment boundary positions
 * (UTF-16 indices, including 0 and the end) into bounds_out, and a per-segment
 * isWordLike flag into wordlike_out. cap is bounds_out's element capacity.
 * Returns the number of boundaries (segment count + 1). */
size_t mal_i18n_segment(int32_t granularity, const uint16_t *text, size_t text_len, int32_t *bounds_out, uint8_t *wordlike_out, size_t cap);

/* ---- Intl.DisplayNames ----
 * kind: language/region/script/currency/calendar/dateTimeField = 0..5; style:
 * long/short/narrow = 0..2. dialect is languageDisplay "dialect" and substitute
 * fallback "code". _new returns null for an invalid locale. _of writes UTF-8 into out
 * and returns the length, -1 for a code without a name when not substituting, or -2
 * for one that isn't of the kind. */
void *mal_i18n_display_names_new(const uint8_t *locale, size_t locale_len, int32_t kind, int32_t style, bool dialect, bool substitute);
int32_t mal_i18n_display_names_of(const void *names, const uint8_t *code, size_t code_len, uint8_t *out, int32_t out_cap);
void mal_i18n_display_names_free(void *names);

/* Intl.DurationFormat: styles long/short/narrow/numeric/2-digit/fractional = 0..5,
 * display auto/always = 0/1. The metadata pointers live until _free.
 * Original Number values cross as doubles; validation precedes integer conversion. */
typedef struct MalI18nDurationResolved {
    const uint8_t *locale;
    size_t locale_len;
    const uint8_t *numbering;
    size_t numbering_len;
    size_t heap_bytes;
    uint8_t two_digit_hours;
} MalI18nDurationResolved;
void *mal_i18n_duration_new(const uint8_t *locale, size_t locale_len, const uint8_t *numbering, size_t numbering_len, int32_t style, int32_t fractional_digits, const uint8_t *styles, const uint8_t *displays, MalI18nDurationResolved *resolved);
size_t mal_i18n_duration_free(void *handle);
int32_t mal_i18n_duration_parse(const uint16_t *text, size_t length, double *out);
/* Returns the full UTF-16 length, -2 for an invalid record, -1 for a rendering error. */
int32_t mal_i18n_duration_format(void *handle, const double *units, uint16_t *out, size_t out_cap, MalI18nFormattedPart *spans, size_t spans_cap, size_t *spans_needed);

/* ---- Intl.RelativeTimeFormat ---- */
typedef struct MalI18nRelativeResolved {
    const uint8_t *locale;
    size_t locale_len;
    const uint8_t *numbering_system;
    size_t numbering_len;
    size_t heap_bytes;
    uint8_t locale_matches_input;
} MalI18nRelativeResolved;

/* length: 0 long, 1 short, 2 narrow; numeric_auto != 0 selects "auto".
 * A missing numbering-system option is represented by a zero length.
 * Resolved strings borrow the immutable plan and remain valid until free.
 * heap_bytes reports owned native bytes for GC allocation/process pressure;
 * free returns the same charge for release. Linked locale data is not part of it. */
void *mal_i18n_relative_time_new(const uint8_t *locale, size_t locale_len, const uint8_t *numbering, size_t numbering_len, int32_t length, int32_t numeric_auto, MalI18nRelativeResolved *resolved);
size_t mal_i18n_relative_time_free(void *handle);

typedef enum MalI18nRelativePartKind {
    MAL_RELATIVE_LITERAL,
    MAL_RELATIVE_INTEGER,
    MAL_RELATIVE_GROUP,
    MAL_RELATIVE_DECIMAL,
    MAL_RELATIVE_FRACTION,
} MalI18nRelativePartKind;

typedef struct MalI18nRelativePart {
    size_t start;
    size_t len;
    int32_t kind;
} MalI18nRelativePart;

/* unit: 0 second .. 7 year. Write UTF-16 text and part spans into caller-owned
 * buffers, returning required text capacity or -1. A nonnull spans_needed asks
 * for parts and receives their required capacity; null omits part tracking.
 * Undersized buffers receive prefixes; retry with both reported capacities.
 * Buffers are borrowed for this call only. No JS allocation/callback may occur. */
int32_t mal_i18n_relative_time_format(void *handle, double value, int32_t unit, uint16_t *out, size_t out_cap, MalI18nRelativePart *spans, size_t spans_cap, size_t *spans_needed);

#ifdef __cplusplus
}
#endif

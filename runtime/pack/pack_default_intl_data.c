#include <stdint.h>

/*
 * The locale data of a link that brings none: a table without files or locales, whose
 * first word is its size (`intlDataTable` in src/driver/intl-data.ts). An archive member
 * of its own, so a link with an Intl service never loads it.
 */
extern const _Alignas(8) uint8_t mal_intl_data[12];
const _Alignas(8) uint8_t mal_intl_data[12] = {12};

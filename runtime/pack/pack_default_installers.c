#include "pack_installers.h"

/*
 * The installer table of an application whose link brings none, such as a C test
 * application: Node's `console` formatting, Math and BigInt. An archive member of its
 * own, so a link that defines the table never loads it or the rows it names.
 */
extern const MalPocInstaller mal_poc_installer_console;
extern const MalPocInstaller mal_poc_installer_math;
extern const MalPocInstaller mal_poc_installer_bigint;

const MalPocInstaller *const mal_poc_installer_rows[] = {
    &mal_poc_installer_console,
    &mal_poc_installer_math,
    &mal_poc_installer_bigint,
};
const int32_t mal_poc_installer_count = countof(mal_poc_installer_rows);

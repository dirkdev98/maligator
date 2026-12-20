#include "../pack_installers.h"
#include "language_components.h"

static const MalHostInstaller installers[] = {
    mal_host_install_intl,
    mal_host_install_intl_collator,
    mal_host_install_intl_plural_rules,
    mal_host_install_intl_number_format,
    mal_host_install_intl_date_time_format,
    mal_host_install_intl_list_format,
    mal_host_install_intl_display_names,
    mal_host_install_intl_relative_time_format,
    mal_host_install_intl_segmenter,
    mal_host_install_intl_duration_format,
};

const MalPocInstaller MAL_POC_INSTALLER_ROW = {
    .version = MAL_POC_INSTALLER_VERSION,
    .installer_count = countof(installers),
    .installers = installers,
    .name = MAL_POC_INSTALLER_NAME,
};

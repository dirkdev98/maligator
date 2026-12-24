#include "../pack_installers.h"

/* The policy that lets the methods of one withheld Intl service fall back. */
#define MAL_POC_POLICY_intl_disabled MAL_ENGINE_POLICY_NO_INTL
#define MAL_POC_POLICY_intl_collator_disabled MAL_ENGINE_POLICY_NO_INTL_COLLATOR
#define MAL_POC_POLICY_intl_number_format_disabled MAL_ENGINE_POLICY_NO_INTL_NUMBER_FORMAT
#define MAL_POC_POLICY_intl_date_time_format_disabled MAL_ENGINE_POLICY_NO_INTL_DATE_TIME_FORMAT
#define MAL_POC_POLICY_intl_duration_format_disabled MAL_ENGINE_POLICY_NO_INTL_DURATION_FORMAT

const MalPocInstaller MAL_POC_INSTALLER_ROW = {
    .version = MAL_POC_INSTALLER_VERSION,
    .engine_policy = MAL_POC_INSTALLER_EXPAND(MAL_POC_POLICY_, MAL_POC_INSTALLER),
    .name = MAL_POC_INSTALLER_NAME,
};

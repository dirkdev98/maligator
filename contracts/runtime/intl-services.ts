/** The members of `Intl` that a program links only when it can reach them. */
export const INTL_SERVICE_INSTALLERS = [
	{ installer: "intl_supported_values", global: "supportedValuesOf" },
	{ installer: "intl_collator", global: "Collator" },
	{ installer: "intl_number_format", global: "NumberFormat" },
	{ installer: "intl_date_time_format", global: "DateTimeFormat" },
	{ installer: "intl_plural_rules", global: "PluralRules" },
	{ installer: "intl_list_format", global: "ListFormat" },
	{ installer: "intl_segmenter", global: "Segmenter" },
	{ installer: "intl_display_names", global: "DisplayNames" },
	{ installer: "intl_relative_time_format", global: "RelativeTimeFormat" },
	{ installer: "intl_duration_format", global: "DurationFormat" },
];

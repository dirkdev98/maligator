/** Each selectable Intl service's Cargo feature, which Wasm builds compile alone. */
export const INTL_SERVICE_FEATURES: Record<string, { cargo: string; global: string }> = {
	collator: { cargo: "intl-collator", global: "Collator" },
	"number-format": { cargo: "intl-number-format", global: "NumberFormat" },
	"date-time-format": { cargo: "intl-date-time-format", global: "DateTimeFormat" },
	"plural-rules": { cargo: "intl-plural-rules", global: "PluralRules" },
	"list-format": { cargo: "intl-list-format", global: "ListFormat" },
	segmenter: { cargo: "intl-segmenter", global: "Segmenter" },
	"display-names": { cargo: "intl-display-names", global: "DisplayNames" },
	"relative-time-format": {
		cargo: "intl-relative-time-format",
		global: "RelativeTimeFormat",
	},
	"duration-format": { cargo: "intl-duration-format", global: "DurationFormat" },
};

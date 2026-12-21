// Which runtime installers a language member needs. Runtime pack preparation
// derives installer rows from it, so it must import no compiler module; the
// bootstrap import audit holds it to that.

import { INTL_SERVICE_FEATURES } from "../build-flags.ts";

/** Null represents a computed access whose property name is unknown. */
export type LanguageMember = string | null;

const regexpOnly = ["regexp"];
const normalizationOnly = ["unicode_normalization"];
const both = [...regexpOnly, ...normalizationOnly];
const intlServices = Object.values(INTL_SERVICE_FEATURES);
const intlRows = intlServices.map(({ cargo }) => cargo.replaceAll("-", "_"));
const intlByMember = new Map(
	intlServices.map(({ global }, index) => [`Intl.${global}`, intlRows[index]!]),
);

export function languageMemberInstallers(name: LanguageMember): ReadonlyArray<string> {
	const service = name === null ? undefined : intlByMember.get(name);
	if (service !== undefined) return [service];
	switch (name) {
		case "Intl.*":
			return intlRows;
		case "localeCompare":
			return ["intl_collator"];
		case "toLocaleLowerCase":
		case "toLocaleUpperCase":
			return ["intl"];
		case "toLocaleString":
			return ["intl_number_format", "intl_date_time_format"];
		case "toLocaleDateString":
		case "toLocaleTimeString":
			return ["intl_date_time_format"];
		case null:
		case "Reflect":
		case "getOwnPropertyDescriptor":
		case "getOwnPropertyDescriptors":
			return both;
		case "normalize":
			return normalizationOnly;
		// A read of process.stdin under any receiver; a computed key reaches only the
		// plain emitter process has without the row.
		case "stdin":
			return ["process_stdin"];
		// tty.ReadStream under any receiver, fs.ReadStream included.
		case "ReadStream":
			return ["tty_read_stream"];
		case "RegExp":
		case "match":
		case "matchAll":
		case "search":
		case "replace":
		case "replaceAll":
		case "split":
			return regexpOnly;
		default:
			return [];
	}
}

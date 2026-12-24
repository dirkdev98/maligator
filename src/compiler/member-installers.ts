// Which runtime installers a language member needs. Runtime pack preparation
// derives installer rows from it, so it must import no compiler module.

import { INTL_SERVICE_FEATURES } from "../../contracts/runtime/intl-services.ts";

/** Used as a whole, the global object stands for every global it holds. */
export const GLOBAL_OBJECT = "globalThis";

/** Null represents a computed access whose property name is unknown. */
export type LanguageMember = string | null;

/** A console call whose first of several arguments may be a format string with `%j`. */
export const CONSOLE_JSON_FORMAT = "console.%j";

/** A read of `process` with a key known only at run time. */
export const PROCESS_COMPUTED = "process.*";

/** A use of the `performance` global beyond the clock it has without node:perf_hooks. */
export const PERFORMANCE_ENTRIES = "performance.*";

/**
 * Something that may need a connection outside HTTP: an `upgrade` or `connect` event, a
 * response on a stream of the program's own, or the masking of WebSocket payloads.
 */
export const HTTP_SOCKETS = "http.sockets";

/** `toLocaleString` of a receiver that is a Number or a BigInt. */
export const NUMBER_TO_LOCALE_STRING = "Number.toLocaleString";

/** The stream of a Fetch body, whose converted chunks Node hands out as Buffers. */
export const FETCH_BODY = "body";

/**
 * Members that may lead to a row without naming it, so a pack that lacks the row can
 * still build the program.
 */
export const OPTIONAL_MEMBERS: ReadonlySet<LanguageMember> = new Set([
	CONSOLE_JSON_FORMAT,
	PERFORMANCE_ENTRIES,
	PROCESS_COMPUTED,
	"console",
]);

const regexpOnly = ["regexp"];
const normalizationOnly = ["unicode_normalization"];
const bigintOnly = ["bigint"];
const errorHooksOnly = ["error_hooks"];
const unknownMember = [
	...regexpOnly,
	...normalizationOnly,
	...bigintOnly,
	...errorHooksOnly,
];
const intlServices = Object.values(INTL_SERVICE_FEATURES);
const intlRows = intlServices.map(({ cargo }) => cargo.replaceAll("-", "_"));
const intlByMember = new Map(
	intlServices.map(({ global }, index) => [`Intl.${global}`, intlRows[index]!]),
);

/**
 * The rows without which a program has no object that a locale method would format with
 * the service.
 */
export const FORMATTED_BY: ReadonlyMap<string, string> = new Map([
	["intl_date_time_format", "date"],
	["intl_duration_format", "temporal"],
]);

/** Whether a program that reads this member can need other installers than one that does not. */
export function affectsInstallers(name: LanguageMember): boolean {
	return name === FETCH_BODY || languageMemberInstallers(name).length > 0;
}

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
		case NUMBER_TO_LOCALE_STRING:
			return ["intl_number_format"];
		case "toLocaleString":
			return ["intl_number_format", "intl_date_time_format", "intl_duration_format"];
		case "toLocaleDateString":
		case "toLocaleTimeString":
			return ["intl_date_time_format"];
		case null:
		case "Reflect":
		case "getOwnPropertyDescriptor":
		case "getOwnPropertyDescriptors":
			return unknownMember;
		case "normalize":
			return normalizationOnly;
		// The hooks are accessors installed before the lock. Without the row, assigning
		// one would only add a property to Error.
		case "prepareStackTrace":
		case "stackTraceLimit":
			return errorHooksOnly;
		// These members create BigInts in programs that never name the constructor, the
		// last one as `process.hrtime.bigint`, and the runtime has no BigInt operations
		// without the row.
		case "getBigInt64":
		case "getBigUint64":
		case "setBigInt64":
		case "setBigUint64":
		case "readBigInt64LE":
		case "readBigInt64BE":
		case "readBigUInt64LE":
		case "readBigUInt64BE":
		case "readBigUint64LE":
		case "readBigUint64BE":
		case "writeBigInt64LE":
		case "writeBigInt64BE":
		case "writeBigUInt64LE":
		case "writeBigUInt64BE":
		case "writeBigUint64LE":
		case "writeBigUint64BE":
		case "bigint":
			return bigintOnly;
		// The value is a Set.
		case "allowedNodeEnvironmentFlags":
		case PROCESS_COMPUTED:
			return ["set"];
		case "toTemporalInstant":
			return ["temporal"];
		case CONSOLE_JSON_FORMAT:
			return ["json"];
		case PERFORMANCE_ENTRIES:
			return ["node_perf_hooks"];
		// The global object holds it, which any sloppy `this` can be.
		case "console":
			return ["console"];
		// A read of process.stdin under any receiver; a computed key reaches only the
		// plain emitter process has without the row.
		case "stdin":
			return ["process_stdin"];
		// tty.ReadStream under any receiver, fs.ReadStream included.
		case "ReadStream":
			return ["tty_read_stream"];
		// util.stripVTControlCharacters compiles its pattern when it runs.
		case "stripVTControlCharacters":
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

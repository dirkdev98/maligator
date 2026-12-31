import { BUILTIN_CALLBACK_SYMBOLS, nativeIdentity } from "./builtins.ts";
import { HELPER_SYMBOLS as runtimeHelpers } from "./runtime-operations.ts";

/** Pack symbols a compiled family may reference without depending on another family. */
export const HELPER_SYMBOLS: ReadonlySet<string> = new Set([
	...runtimeHelpers,
	...BUILTIN_CALLBACK_SYMBOLS.map((callback) => `_${nativeIdentity(callback)}`),
	"_mal_reflect_apply",
	"_mal_poc_vacant_object",
]);

import { CoreFunctionRecordSymbols } from "../core/core-function-record-symbols.ts";
import type { CoreProgram } from "../core/core-store.ts";
import type { SourceRecordReferences } from "../frontend/source-function-origins.ts";
import type {
	NativeFunctionKeyOrigins,
	NativeFunctionKeyRequest,
} from "./native-function-key.ts";

/**
 * Keys every native function by the stable origins Core construction records, and
 * hands the keys to `receive`. The references live until the keys are delivered.
 */
export function nativeFunctionKeyRequest(
	receive: (keys: ReadonlyArray<string | undefined>) => void,
): NativeFunctionKeyRequest {
	let recorded: SourceRecordReferences | undefined;
	return {
		references: (references) => {
			recorded = references;
		},
		origins: (program) =>
			recorded === undefined ? undefined : nativeFunctionKeyOrigins(program, recorded),
		receive: (keys) => {
			recorded = undefined;
			receive(keys);
		},
	};
}

/**
 * Names functions by their stable source origin for native function keys. It lives
 * apart from the key module because record symbols hash with `node:crypto`, which
 * the eval compiler cannot load.
 */
export function nativeFunctionKeyOrigins(
	program: CoreProgram,
	references: SourceRecordReferences,
): NativeFunctionKeyOrigins {
	const symbols = new CoreFunctionRecordSymbols(program, references);
	return {
		references,
		functionOrigin: (id) => {
			try {
				return symbols.functionOrigin(id, "native-key").key;
			} catch {
				// An ambiguous origin names no unique function; the key falls back to its
				// path-local name.
				return undefined;
			}
		},
	};
}

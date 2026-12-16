// The embedded module entry returns an initializer directly to the VM.
// Private transport lets initialization work with a hardened application global.
// Compiled sources retain debug positions for dynamically created stack frames.

import { canonicalNodeHostModuleId, HOST_MODULES } from "../frontend/host-modules.ts";
import { installPrimordialCatalog } from "../shared/primordial-catalog-transport.ts";
import type { PrimordialCatalogPayload } from "../shared/primordial-catalog-transport.ts";
import {
	compilePreparedSourceToBuffer,
	prepareSourceForCompilation,
	runtimeEvalOptimizationForSource,
} from "./compile.ts";

declare const SyntaxError: new (message?: string) => Error;

interface EvalCompilerCacheEntry {
	source: string;
	direct: boolean | undefined;
	callerStrict: boolean | undefined;
	inParamExpr: boolean | undefined;
	inFieldInitializer: boolean | undefined;
	directEvalContext: string | undefined;
	script: boolean | undefined;
	dynamicFunctionBodyStart: number | undefined;
	buffer: Uint8Array;
	retainedBytes: number;
	semanticallyEmpty: boolean;
}

const CACHE_MAX_ENTRIES = 16;
const CACHE_MAX_BYTES = 8 * 1024 * 1024;
const cache: Array<EvalCompilerCacheEntry> = [];
let cacheBytes = 0;

function cachedCompilation(
	source: string,
	direct: boolean | undefined,
	callerStrict: boolean | undefined,
	inParamExpr: boolean | undefined,
	inFieldInitializer: boolean | undefined,
	directEvalContext: string | undefined,
	script: boolean | undefined,
	dynamicFunctionBodyStart: number | undefined,
	semanticallyEmpty: boolean,
): Uint8Array | undefined {
	for (let index = 0; index < cache.length; index++) {
		const entry = cache[index]!;
		if (
			entry.semanticallyEmpty !== semanticallyEmpty ||
			(!semanticallyEmpty && entry.source !== source) ||
			entry.direct !== direct ||
			entry.callerStrict !== callerStrict ||
			entry.inParamExpr !== inParamExpr ||
			entry.inFieldInitializer !== inFieldInitializer ||
			entry.directEvalContext !== directEvalContext ||
			entry.script !== script ||
			entry.dynamicFunctionBodyStart !== dynamicFunctionBodyStart
		) {
			continue;
		}
		for (let move = index; move > 0; move--) cache[move] = cache[move - 1]!;
		cache[0] = entry;
		return entry.buffer;
	}
	return undefined;
}

function retainCompilation(
	source: string,
	direct: boolean | undefined,
	callerStrict: boolean | undefined,
	inParamExpr: boolean | undefined,
	inFieldInitializer: boolean | undefined,
	directEvalContext: string | undefined,
	script: boolean | undefined,
	dynamicFunctionBodyStart: number | undefined,
	buffer: Uint8Array,
	semanticallyEmpty: boolean,
) {
	// Count retained source/context strings as UTF-16 so a small wire image cannot
	// pin an arbitrarily large eval input outside the byte budget.
	const retainedBytes =
		(semanticallyEmpty ? 0 : source.length * 2) +
		(directEvalContext?.length ?? 0) * 2 +
		buffer.byteLength;
	if (retainedBytes > CACHE_MAX_BYTES) return;
	while (
		cache.length > 0 &&
		(cache.length >= CACHE_MAX_ENTRIES || cacheBytes + retainedBytes > CACHE_MAX_BYTES)
	) {
		cacheBytes -= cache[cache.length - 1]!.retainedBytes;
		cache.length--;
	}
	cacheBytes += retainedBytes;
	const entry = {
		source,
		direct,
		callerStrict,
		inParamExpr,
		inFieldInitializer,
		directEvalContext,
		script,
		dynamicFunctionBodyStart,
		buffer,
		retainedBytes,
		semanticallyEmpty,
	};
	cache.push(entry);
	for (let index = cache.length - 1; index > 0; index--) cache[index] = cache[index - 1]!;
	cache[0] = entry;
}

export function installEvalCompiler(
	payload: string,
	bindings: PrimordialCatalogPayload[1],
): typeof __compile {
	installPrimordialCatalog(payload, bindings);
	return __compile;
}

function __compile(
	source: string,
	direct?: boolean,
	callerStrict?: boolean,
	inParamExpr?: boolean,
	inFieldInitializer?: boolean,
	directEvalContext?: string,
	script?: boolean,
	builtinNamespace?: boolean,
	dynamicFunctionBodyStart?: number,
): Uint8Array | [string, Array<string> | undefined] | undefined {
	// The runtime uses the same export surface as the static linker.
	if (builtinNamespace) {
		const id = canonicalNodeHostModuleId(source);
		if (id === undefined) return undefined;
		const host = HOST_MODULES.get(id);
		if (host === undefined) return [id, undefined];
		return [id, [...host.named, ...(host.hasDefault ? ["default"] : [])].sort()];
	}
	try {
		// Wire images are immutable compiler output; execution still creates fresh
		// functions, bindings, environments, and completion state after every hit.
		// The same wrapper text can come from different parameter/body splits.
		const cached = cachedCompilation(
			source,
			direct,
			callerStrict,
			inParamExpr,
			inFieldInitializer,
			directEvalContext,
			script,
			dynamicFunctionBodyStart,
			false,
		);
		if (cached !== undefined) return cached;
		// completionValue: eval evaluates to its last expression's value.
		// direct: free identifiers resolve against the caller scope (a with-scope
		// the direct-eval intrinsic pushes) before the global.
		// callerStrict: direct eval inherits the caller's strictness (a "use strict"
		// prologue still promotes); indirect passes false (sloppy unless directive).
		// inParamExpr: retained as a positional ABI slot; parameter-environment
		// conflicts are encoded in directEvalContext.
		const options = {
			completionValue: true,
			optimization: runtimeEvalOptimizationForSource(source),
			direct,
			callerStrict,
			inParamExpr,
			inFieldInitializer,
			directEvalContext,
			dynamicFunctionBodyStart,
			// script: the source is a Script ($262.evalScript, vm.runInThisContext).
			evalScript: script,
		};
		const prepared = prepareSourceForCompilation(source, options);
		if (prepared.semanticallyEmpty) {
			const empty = cachedCompilation(
				"",
				direct,
				callerStrict,
				inParamExpr,
				inFieldInitializer,
				directEvalContext,
				script,
				dynamicFunctionBodyStart,
				true,
			);
			if (empty !== undefined) return empty;
		}
		const buffer = compilePreparedSourceToBuffer(prepared, options);
		retainCompilation(
			prepared.semanticallyEmpty ? "" : source,
			direct,
			callerStrict,
			inParamExpr,
			inFieldInitializer,
			directEvalContext,
			script,
			dynamicFunctionBodyStart,
			buffer,
			prepared.semanticallyEmpty,
		);
		return buffer;
	} catch (e) {
		// A parse / early error compiling eval source is a SyntaxError in the
		// caller's realm (per spec, eval rejects malformed source with SyntaxError).
		// Re-throw as one so `e instanceof SyntaxError` holds; the original message
		// is preserved.
		const err = e as { message?: string } | undefined;
		throw new SyntaxError(err && err.message ? err.message : String(e));
	}
}

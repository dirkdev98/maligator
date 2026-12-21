import { CompileError } from "./diagnostics.ts";
import type { Diagnostic } from "./diagnostics.ts";
import type { EvalScopeLayout } from "./eval-scope.ts";
import { localInputs } from "./facts.ts";
import { assembleImage, emitPortableFamily } from "./portable.ts";
import { analyzeModule } from "./source.ts";

/** How the requesting VM runs code, which the emitted records must match exactly. */
export interface DynamicSourcePolicy {
	readonly mutablePrimordials: boolean;
	readonly realms: boolean;
	/** Records carry precise root maps, which every VM accepts. */
	readonly preciseRoots: boolean;
}

/**
 * Source text that arrived while a program runs. It is never a file: it skips
 * TypeScript erasure and entry resolution, and `origin` only names it in
 * diagnostics and stack frames.
 */
type DynamicSourceRequest = {
	readonly text: string;
	readonly goal: "script";
	readonly origin: string;
	readonly policy: DynamicSourcePolicy;
} & (
	| { readonly context: "indirect-eval" }
	| { readonly context: "direct-eval"; readonly layout: EvalScopeLayout }
);

export type DynamicSourceResult =
	| {
			readonly kind: "image";
			/** A portable image of verified family records whose entry returns the completion value. */
			readonly image: Uint8Array;
			/** Global names the code reads or writes, which the runtime resolves at execution. */
			readonly globals: ReadonlyArray<string>;
	  }
	| { readonly kind: "rejected"; readonly diagnostics: ReadonlyArray<Diagnostic> };

/**
 * Compiles dynamic source in memory with the frontend every build uses. Each call
 * owns its analysis and records, so reentrant calls share nothing mutable.
 */
export function compileDynamicSource(request: DynamicSourceRequest): DynamicSourceResult {
	const { policy } = request;
	let module;
	try {
		module = analyzeModule(request.origin, "entry", request.text, {
			digest: fingerprint,
			script:
				request.context === "direct-eval" && request.layout.strict ? "strict" : "sloppy",
			evalCode: request.context === "direct-eval" ? request.layout : true,
			...(policy.mutablePrimordials ? { mutablePrimordials: true } : {}),
		});
	} catch (error) {
		if (error instanceof CompileError)
			return { kind: "rejected", diagnostics: error.diagnostics };
		throw error;
	}
	const { outline } = module;
	const records = outline.families.map(
		(family) =>
			emitPortableFamily(
				module,
				family.name,
				localInputs(outline, family),
				undefined,
				policy.preciseRoots,
			).record,
	);
	const globals = new Set<string>();
	for (const family of outline.families)
		for (const { name } of family.globals) globals.add(name);
	return {
		kind: "image",
		// Every global stays a binding the requesting realm resolves when the code
		// reads it, so the image claims no installers of its own.
		image: assembleImage(records, "", [], policy.mutablePrimordials, policy.realms),
		globals: [...globals].sort(),
	};
}

/**
 * Family identities only have to be distinct within one compilation, which keeps no
 * store, so a fast non-cryptographic hash serves where builds use SHA-256.
 */
function fingerprint(bytes: Uint8Array): string {
	let low = 0x811c9dc5;
	let high = 0xcbf29ce4;
	for (const byte of bytes) {
		low = Math.imul(low ^ byte, 0x01000193);
		high = Math.imul(high ^ byte ^ (low >>> 24), 0x01000193);
	}
	return `${(high >>> 0).toString(16).padStart(8, "0")}${(low >>> 0).toString(16).padStart(8, "0")}:${bytes.length}`;
}

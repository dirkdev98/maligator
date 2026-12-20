import { readFileSync, statSync } from "node:fs";
import { PACK_ABI_VERSION } from "../compiler/abi.ts";

/**
 * A prepared runtime pack for the compiler's `PACK_ABI_VERSION`. Preparation compiles
 * the pack's C once; an application build only links against it: `ld -o <out>
 * <objects> <linkInputs> <linkArgs>`. The identity is the pack's content digest; with
 * the rest of the manifest it keys every product.
 */
export interface RuntimePack {
	readonly abiVersion: typeof PACK_ABI_VERSION;
	readonly identity: string;
	readonly linkInputs: ReadonlyArray<string>;
	readonly linkArgs: ReadonlyArray<string>;
	readonly minimumOs: string;
	readonly sdk: { readonly version: string; readonly path: string };
}

export function readPack(file: string): RuntimePack {
	const pack: unknown = JSON.parse(readFileSync(file, "utf8"));
	if (!isRuntimePack(pack)) {
		throw new Error(
			`${file}: not a runtime pack manifest with ABI version ${PACK_ABI_VERSION}`,
		);
	}
	for (const input of pack.linkInputs) {
		if (!statSync(input, { throwIfNoEntry: false })?.isFile()) {
			throw new Error(`${file}: link input ${input} is missing; prepare the pack again`);
		}
	}
	return pack;
}

function isRuntimePack(value: unknown): value is RuntimePack {
	const pack = value as Partial<RuntimePack> | null;
	return (
		typeof pack === "object" &&
		pack !== null &&
		pack.abiVersion === PACK_ABI_VERSION &&
		typeof pack.identity === "string" &&
		isStringArray(pack.linkInputs) &&
		isStringArray(pack.linkArgs) &&
		typeof pack.minimumOs === "string" &&
		typeof pack.sdk?.version === "string" &&
		typeof pack.sdk.path === "string"
	);
}

function isStringArray(value: unknown): value is ReadonlyArray<string> {
	return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

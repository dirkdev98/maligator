import { readFileSync, statSync } from "node:fs";

/**
 * A prepared runtime pack, contract v3. Preparation compiles the pack's C once; an
 * application build only links against it: `ld -o <out> <objects> <linkInputs>
 * <linkArgs>`. The identity is the pack's content digest and keys every product.
 */
export interface RuntimePack {
	readonly abiVersion: 3;
	readonly identity: string;
	readonly linkInputs: ReadonlyArray<string>;
	readonly linkArgs: ReadonlyArray<string>;
	readonly minimumOs: string;
	readonly sdk: { readonly version: string; readonly path: string };
}

export function readPack(file: string): RuntimePack {
	const pack: unknown = JSON.parse(readFileSync(file, "utf8"));
	if (!isRuntimePack(pack)) {
		throw new Error(`${file}: not a runtime pack manifest with ABI version 3`);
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
		pack.abiVersion === 3 &&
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

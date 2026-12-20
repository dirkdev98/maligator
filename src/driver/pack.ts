import { readFileSync, statSync } from "node:fs";
import { PACK_ABI_VERSION } from "../compiler/abi.ts";

/** The targets a runtime pack can be prepared for, named by their Rust target triple. */
export const PACK_TARGETS = ["aarch64-apple-darwin", "x86_64-unknown-linux-gnu"] as const;
export type PackTarget = (typeof PACK_TARGETS)[number];

/**
 * A prepared runtime pack for the compiler's `PACK_ABI_VERSION` and one target.
 * Preparation compiles the pack's C once; an application build only links against
 * it: `<linker> -o <out> <objects> <linkInputs> <linkArgs>`. The identity is the
 * pack's content digest; with the rest of the manifest it keys every product.
 */
export type RuntimePack = DarwinPack | LinuxPack;

interface PackManifest {
	readonly abiVersion: typeof PACK_ABI_VERSION;
	readonly target: PackTarget;
	readonly identity: string;
	readonly linkInputs: ReadonlyArray<string>;
	readonly linkArgs: ReadonlyArray<string>;
}

/** Links Mach-O with Apple `ld`, which `xcrun` finds, for macOS `minimumOs` with `sdk`. */
export interface DarwinPack extends PackManifest {
	readonly target: "aarch64-apple-darwin";
	readonly minimumOs: string;
	readonly sdk: { readonly version: string; readonly path: string };
}

/**
 * Links ELF with `ld.lld` from PATH; `linkArgs` name the startup objects, loader and
 * libraries a compiler driver would otherwise choose.
 */
export interface LinuxPack extends PackManifest {
	readonly target: "x86_64-unknown-linux-gnu";
}

export function readPack(file: string): RuntimePack {
	const pack: unknown = JSON.parse(readFileSync(file, "utf8"));
	if (!isRuntimePack(pack)) {
		throw new Error(
			`${file}: not a runtime pack manifest with ABI version ${PACK_ABI_VERSION} for ${PACK_TARGETS.join(" or ")}`,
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
	const pack = value as Partial<DarwinPack> | Partial<LinuxPack> | null;
	if (
		typeof pack !== "object" ||
		pack === null ||
		pack.abiVersion !== PACK_ABI_VERSION ||
		typeof pack.identity !== "string" ||
		!isStringArray(pack.linkInputs) ||
		!isStringArray(pack.linkArgs)
	)
		return false;
	if (pack.target === "x86_64-unknown-linux-gnu") return true;
	return (
		pack.target === "aarch64-apple-darwin" &&
		typeof pack.minimumOs === "string" &&
		typeof pack.sdk?.version === "string" &&
		typeof pack.sdk.path === "string"
	);
}

function isStringArray(value: unknown): value is ReadonlyArray<string> {
	return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

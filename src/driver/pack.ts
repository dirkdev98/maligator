import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { PACK_ABI_VERSION } from "../compiler/abi.ts";
import { identityOf, readWithIdentity, unchangedSince } from "../store/store.ts";
import type { FileIdentity, Store } from "../store/store.ts";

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

/** A file of the pack that links read, with the bytes preparation wrote. */
export interface PackFile {
	/** Absolute, as the link reads it. */
	readonly path: string;
	readonly size: number;
	readonly sha256: string;
}

interface PackManifest {
	readonly abiVersion: typeof PACK_ABI_VERSION;
	readonly target: PackTarget;
	readonly identity: string;
	readonly linkInputs: ReadonlyArray<string>;
	readonly linkArgs: ReadonlyArray<string>;
	/**
	 * The installers the pack carries a row for, by name. A program's table names the
	 * ones its globals select, and a build that needs one the pack lacks fails.
	 */
	readonly installers: ReadonlyArray<string>;
	/**
	 * Every link input, and every file of the pack that `linkArgs` names. A manifest
	 * derived elsewhere from a prepared one keeps verifying the files its link reads.
	 */
	readonly files: ReadonlyArray<PackFile>;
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

export type PackCounter = "packFilesVerified" | "packBytesVerified" | "packFilesTrusted";

/**
 * Where `readPack` keeps the identities of the pack files whose bytes it verified,
 * so that a later build trusts a file that has not been written since instead of
 * hashing it again, as the store's own `unchangedSince` rule allows.
 */
export interface PackTrust {
	readonly store: Store;
	count?(counter: PackCounter, amount: number): void;
}

/** The identity each file had when its bytes matched the manifest's digest. */
type TrustedFiles = Record<
	string,
	{ readonly sha256: string; readonly identity: FileIdentity }
>;

/**
 * Reads a pack manifest and checks every pack file still holds the bytes preparation
 * recorded, so that a damaged pack is named before a build reuses a product linked
 * against it or links a new one.
 */
export function readPack(file: string, trust?: PackTrust): RuntimePack {
	const pack: unknown = JSON.parse(readFileSync(file, "utf8"));
	if (!isRuntimePack(pack)) {
		throw new Error(
			`${file}: not a runtime pack manifest with ABI version ${PACK_ABI_VERSION} for ${PACK_TARGETS.join(" or ")}`,
		);
	}
	verifyPackFiles(file, pack, trust);
	return pack;
}

/** Records `file`, as a link reads it, with the bytes of `written`, which becomes it. */
export function packFile(file: string, written = file): PackFile {
	const bytes = readFileSync(written);
	return {
		path: file,
		size: bytes.length,
		sha256: createHash("sha256").update(bytes).digest("hex"),
	};
}

/**
 * Throws, naming the file, unless each of the manifest's files holds its recorded
 * bytes and each link input is one of them. With `trust`, a file whose identity is
 * unchanged since a build verified it is not read again.
 */
export function verifyPackFiles(
	manifest: string,
	pack: Pick<PackManifest, "identity" | "linkInputs" | "files">,
	trust?: PackTrust,
): void {
	const listed = new Set(pack.files.map((entry) => entry.path));
	const unlisted = pack.linkInputs.find((input) => !listed.has(input));
	if (unlisted !== undefined)
		throw new Error(`${manifest}: link input ${unlisted} has no recorded digest`);

	const key = createHash("sha256")
		.update(`${path.resolve(manifest)}\0${pack.identity}`)
		.digest("hex");
	const recorded = trust?.store.getLocal<TrustedFiles>("pack-files", key);
	const trusted: TrustedFiles = {};
	let verified = 0;
	for (const entry of pack.files) {
		const file = entry.path;
		const known = recorded?.value[file];
		if (
			recorded !== undefined &&
			known?.sha256 === entry.sha256 &&
			unchangedSince(identityOf(file), known.identity, recorded.writtenNs)
		) {
			trust?.count?.("packFilesTrusted", 1);
			trusted[file] = known;
			continue;
		}
		let read: ReturnType<typeof readWithIdentity>;
		try {
			read = readWithIdentity(file);
		} catch {
			throw new Error(
				`${manifest}: pack file ${file} is missing; prepare the pack again`,
			);
		}
		const digest = createHash("sha256").update(read.bytes).digest("hex");
		trust?.count?.("packFilesVerified", 1);
		trust?.count?.("packBytesVerified", read.bytes.length);
		if (read.bytes.length !== entry.size || digest !== entry.sha256)
			throw new Error(
				`${manifest}: pack file ${file} is damaged: it has ${read.bytes.length} bytes with SHA-256 ${digest}, the pack recorded ${entry.size} bytes with ${entry.sha256}; prepare the pack again`,
			);
		trusted[file] = { sha256: digest, identity: read.identity };
		verified++;
	}
	if (trust !== undefined && verified > 0)
		trust.store.putLocal("pack-files", key, trusted);
}

function isRuntimePack(value: unknown): value is RuntimePack {
	const pack = value as Partial<DarwinPack> | Partial<LinuxPack> | null;
	if (
		typeof pack !== "object" ||
		pack === null ||
		pack.abiVersion !== PACK_ABI_VERSION ||
		typeof pack.identity !== "string" ||
		!isStringArray(pack.linkInputs) ||
		!isStringArray(pack.linkArgs) ||
		!isStringArray(pack.installers) ||
		!Array.isArray(pack.files) ||
		!pack.files.every(isPackFile)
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

function isPackFile(value: unknown): value is PackFile {
	const file = value as Partial<PackFile> | null;
	return (
		typeof file === "object" &&
		file !== null &&
		typeof file.path === "string" &&
		path.isAbsolute(file.path) &&
		Number.isSafeInteger(file.size) &&
		typeof file.sha256 === "string" &&
		/^[0-9a-f]{64}$/.test(file.sha256)
	);
}

function isStringArray(value: unknown): value is ReadonlyArray<string> {
	return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

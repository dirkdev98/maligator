import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import * as path from "node:path";
import type { SanitizerMode } from "../build-flags.ts";
import { PACK_ABI_VERSION } from "../compiler/abi.ts";
import type { TargetOptions } from "../compiler/compile.ts";
import { HOST_IMPORTS } from "../compiler/node-host.ts";
import { DamagedPackError } from "../runtime-package.ts";
import { runtimeTarget } from "../runtime-target.ts";
import {
	fileIdentity,
	readWithIdentity,
	sameIdentity,
	unchangedSince,
} from "../store/store.ts";
import type { FileIdentity, Store } from "../store/store.ts";

/** The targets a runtime pack can be prepared for, named by their Rust target triple. */
const LINUX_PACK_TARGETS = [
	"x86_64-unknown-linux-gnu",
	"aarch64-unknown-linux-gnu",
] as const;
export const PACK_TARGETS = ["aarch64-apple-darwin", ...LINUX_PACK_TARGETS] as const;
export type PackTarget = (typeof PACK_TARGETS)[number];
export type LinuxPackTarget = (typeof LINUX_PACK_TARGETS)[number];

export function isLinuxPackTarget(target: unknown): target is LinuxPackTarget {
	return LINUX_PACK_TARGETS.some((triple) => triple === target);
}

export function linuxPackBaseline(target: LinuxPackTarget): {
	glibc: string;
	cpu: string;
} {
	const { abi, clangCpu } = runtimeTarget(target);
	return {
		glibc: abi.slice("glibc.".length),
		cpu: clangCpu.replace(/^-(?:march|mcpu)=/, ""),
	};
}

export const PACK_MANIFEST_SCHEMA = 11;

/** Compiled code reads a host import by its number, which a pack's installers fill in. */
export const PACK_HOST_IMPORT_SLOTS = createHash("sha256")
	.update(JSON.stringify(HOST_IMPORTS))
	.digest("hex");

/**
 * The headers C bindings compile against, in a directory of their own: a binding that
 * could include another runtime header might get it in place of one of its library's.
 */
export const PACK_FFI_INCLUDE = "include/ffi";
export const PACK_FFI_HEADERS = ["mal_ffi.h", "mal_ffi_api.h"].map(
	(name) => `${PACK_FFI_INCLUDE}/${name}`,
);

/** A file of the pack that builds read, with the bytes preparation wrote. */
export interface PackFile {
	readonly path: string;
	readonly size: number;
	readonly sha256: string;
}

/** Pack-owned paths are relative to the manifest. String arguments are linker literals. */
interface PackRecipe {
	readonly linkInputs: ReadonlyArray<string>;
	readonly linkArgs: ReadonlyArray<
		string | { readonly file: string } | { readonly directory: string }
	>;
	readonly files: ReadonlyArray<PackFile>;
}

export type PrimordialPolicy = "locked" | "mutable";

export function supportsPackSanitizer(target: unknown, sanitizer: string): boolean {
	return (
		sanitizer === "none" ||
		sanitizer === "tsan" ||
		sanitizer === (target === "aarch64-apple-darwin" ? "ubsan" : "asan")
	);
}

/** Whether a pack for `target` and `sanitizer` can carry the runtime compiler component. */
export function supportsRuntimeCompiler(target: unknown, sanitizer: string): boolean {
	return (
		PACK_TARGETS.some((triple) => triple === target) &&
		supportsPackSanitizer(target, sanitizer)
	);
}

export interface PackManifest extends PackRecipe {
	readonly sanitizer?: SanitizerMode;
	readonly perfStats?: boolean;
	readonly profileEnabled?: boolean;
	readonly primordials?: PrimordialPolicy;
	readonly realmsEnabled?: boolean;
	readonly schema: typeof PACK_MANIFEST_SCHEMA;
	readonly abiVersion: typeof PACK_ABI_VERSION;
	/** `PACK_HOST_IMPORT_SLOTS` of the sources that the pack was compiled from. */
	readonly hostImportSlots: string;
	readonly target: PackTarget;
	readonly identity: string;
	/**
	 * The installers the pack carries a row for, by name. A program's table names the
	 * ones its globals select, and a build that needs one the pack lacks fails.
	 */
	readonly installers: ReadonlyArray<string>;
	/**
	 * The index of the pack's locale data, apart from `files` because a build reads it, and
	 * the files it lists, only for a program that links an Intl service.
	 */
	readonly intlData: PackFile;
	/**
	 * The runtime compiler component, which only eval-enabled links add: its archive,
	 * one of the pack's files, the compiler revision whose frontend it has, and the
	 * installers its private realm needs from the program's table.
	 */
	readonly runtimeCompiler?: RuntimeCompilerComponent;
}

export interface RuntimeCompilerComponent {
	readonly archive: string;
	readonly compiler: string;
	readonly installers: ReadonlyArray<string>;
	/** The layouts that its code looks for, which the program numbers with its own. */
	readonly layouts: ReadonlyArray<string>;
	/**
	 * The source built-ins the archive carries as portable images, by the digest of
	 * the source each was compiled from and the installers its code selects.
	 */
	readonly sourceBuiltins: ReadonlyArray<PreparedSourceBuiltin>;
}

interface PreparedSourceBuiltin {
	readonly id: string;
	readonly sha256: string;
	readonly installers: ReadonlyArray<string>;
}

export interface DarwinPackManifest extends PackManifest {
	readonly target: "aarch64-apple-darwin";
	readonly minimumOs: string;
	/** The SDK its system headers came from, which an executable records. */
	readonly sdk: { readonly version: string };
}

export interface LinuxPackManifest<
	Target extends LinuxPackTarget = LinuxPackTarget,
> extends PackManifest {
	readonly target: Target;
	/** The oldest glibc the pack links against. */
	readonly glibc: string;
	/** The release CPU baseline. */
	readonly cpu: string;
}

/** Object format and deployment settings required by a runtime pack. */
export function nativeTargetForPack(
	pack: DarwinPackManifest | LinuxPackManifest,
): TargetOptions {
	switch (pack.target) {
		case "x86_64-unknown-linux-gnu":
			return { arch: "x86-64" };
		case "aarch64-unknown-linux-gnu":
			return { arch: "arm64", format: "elf" };
		case "aarch64-apple-darwin":
			return { arch: "arm64", minimumOs: pack.minimumOs, sdk: pack.sdk.version };
	}
}

/** A prepared pack with absolute link operands and its original, pack-relative recipe. */
export type ResolvedPack<Manifest extends PackManifest> = Omit<
	Manifest,
	keyof PackRecipe
> & {
	readonly directory: string;
	readonly recipe: PackRecipe;
	readonly linkInputs: ReadonlyArray<string>;
	readonly linkArgs: ReadonlyArray<string>;
	readonly files: ReadonlyArray<PackFile>;
};

export type DarwinPack = ResolvedPack<DarwinPackManifest>;
type LinuxPack<Target extends LinuxPackTarget = LinuxPackTarget> = ResolvedPack<
	LinuxPackManifest<Target>
>;
export type RuntimePack =
	| DarwinPack
	| LinuxPack<"x86_64-unknown-linux-gnu">
	| LinuxPack<"aarch64-unknown-linux-gnu">;

type PackCounter = "packFilesVerified" | "packBytesVerified" | "packFilesTrusted";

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
	return readVerifiedPack(file, trust).pack;
}

/** Binds the manifest and operands to the identities whose bytes were verified. */
export function readVerifiedPack(
	manifest: string,
	trust?: PackTrust,
): { pack: RuntimePack; changedFile: () => string | undefined } {
	const file = path.resolve(manifest);
	const { bytes, identity } = readWithIdentity(file);
	const pack = parsePackManifest(file, bytes.toString("utf8"));
	const verified = verifyPackFiles(file, pack, trust);
	return {
		pack: resolvePack(file, pack) as RuntimePack,
		changedFile: () =>
			verified.changedFile() ?? (matchesPackIdentity(file, identity) ? undefined : file),
	};
}

function packIdentity(file: string): FileIdentity | undefined {
	// Match the descriptor used for verification and the linker's path lookup.
	const stat = statSync(file, { bigint: true, throwIfNoEntry: false });
	return stat === undefined ? undefined : fileIdentity(stat);
}

function matchesPackIdentity(file: string, known: FileIdentity): boolean {
	const current = packIdentity(file);
	return current !== undefined && sameIdentity(current, known);
}

/** Reads the target and variant before the driver verifies the pack's link inputs. */
export function readPackManifest(file: string): DarwinPackManifest | LinuxPackManifest {
	return parsePackManifest(file, readFileSync(file, "utf8"));
}

function parsePackManifest(
	file: string,
	text: string,
): DarwinPackManifest | LinuxPackManifest {
	const pack: unknown = JSON.parse(text);
	if (!isRuntimePack(pack)) {
		throw new Error(
			`${file}: not a runtime pack manifest with schema ${PACK_MANIFEST_SCHEMA} and ABI version ${PACK_ABI_VERSION} for ${PACK_TARGETS.join(" or ")}`,
		);
	}
	if (pack.hostImportSlots !== PACK_HOST_IMPORT_SLOTS)
		throw new Error(
			`${file}: this runtime was built for another set of Node.js imports than this compiler uses`,
		);
	if (pack.target !== "aarch64-apple-darwin") {
		const { glibc, cpu } = linuxPackBaseline(pack.target);
		if (pack.glibc !== glibc || pack.cpu !== cpu)
			throw new Error(
				`${file}: ${pack.target} requires glibc ${glibc} and CPU ${cpu}; manifest has glibc ${pack.glibc} and CPU ${pack.cpu}`,
			);
	}
	return pack;
}

/**
 * Resolves the owned operands against the manifest. Literal arguments preserve
 * paths of the target's system, such as the ELF interpreter.
 */
export function resolvePack<Manifest extends PackManifest>(
	manifest: string,
	pack: Manifest,
): ResolvedPack<Manifest> {
	const directory = path.dirname(path.resolve(manifest));
	const { linkInputs, linkArgs, files, ...metadata } = pack;
	return {
		...metadata,
		directory,
		...(pack.runtimeCompiler === undefined
			? {}
			: {
					runtimeCompiler: {
						...pack.runtimeCompiler,
						archive: path.join(directory, pack.runtimeCompiler.archive),
					},
				}),
		recipe: { linkInputs, linkArgs, files },
		linkInputs: linkInputs.map((file) => path.join(directory, file)),
		linkArgs: linkArgs.map((arg) =>
			typeof arg === "string"
				? arg
				: path.join(directory, "file" in arg ? arg.file : arg.directory),
		),
		files: files.map((entry) => ({ ...entry, path: path.join(directory, entry.path) })),
	};
}

/** Records a pack-relative file from the directory in which it was written. */
export function packFile(directory: string, file: string): PackFile {
	const bytes = readFileSync(path.join(directory, file));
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
function verifyPackFiles(
	manifest: string,
	pack: PackManifest,
	trust?: PackTrust,
): VerifiedFiles {
	const listed = new Set(pack.files.map((entry) => entry.path));
	const inputs = [
		...pack.linkInputs,
		...pack.linkArgs.flatMap((arg) =>
			typeof arg !== "string" && "file" in arg ? [arg.file] : [],
		),
		...(pack.runtimeCompiler === undefined ? [] : [pack.runtimeCompiler.archive]),
	];
	const unlisted = inputs.find((input) => !listed.has(input));
	if (unlisted !== undefined)
		throw new Error(`${manifest}: link input ${unlisted} has no recorded digest`);

	const key = createHash("sha256")
		.update(`${path.resolve(manifest)}\0${pack.identity}`)
		.digest("hex");
	return verifyFiles(
		path.dirname(path.resolve(manifest)),
		pack.files,
		trust && { ...trust, key },
	);
}

interface VerifiedFiles {
	/** The first file that was written since it was verified. */
	readonly changedFile: () => string | undefined;
}

/**
 * Throws, naming the file, unless each of `files` in the pack at `directory` holds its
 * recorded bytes. `key` names the record of a trusted list: a list that changes needs
 * another, since a record vouches for every file it holds from the time it was written.
 */
export function verifyFiles(
	directory: string,
	files: ReadonlyArray<PackFile>,
	trust?: PackTrust & { readonly key: string },
): VerifiedFiles {
	const recorded = trust?.store.getLocal<TrustedFiles>("pack-files", trust.key);
	const trusted: TrustedFiles = {};
	let verified = 0;
	for (const entry of files) {
		const file = path.join(directory, entry.path);
		const known = recorded?.value[file];
		if (
			recorded !== undefined &&
			known?.sha256 === entry.sha256 &&
			known.identity.size === entry.size &&
			unchangedSince(packIdentity(file), known.identity, recorded.writtenNs)
		) {
			trust?.count?.("packFilesTrusted", 1);
			trusted[file] = known;
			continue;
		}
		let read: ReturnType<typeof readWithIdentity>;
		try {
			read = readWithIdentity(file);
		} catch {
			throw new DamagedPackError(file, directory);
		}
		const digest = createHash("sha256").update(read.bytes).digest("hex");
		trust?.count?.("packFilesVerified", 1);
		trust?.count?.("packBytesVerified", read.bytes.length);
		if (read.bytes.length !== entry.size || digest !== entry.sha256)
			throw new DamagedPackError(file, directory);
		trusted[file] = { sha256: digest, identity: read.identity };
		verified++;
	}
	if (trust !== undefined && verified > 0)
		trust.store.putLocal("pack-files", trust.key, trusted);
	return {
		changedFile: () =>
			Object.keys(trusted).find(
				(file) => !matchesPackIdentity(file, trusted[file]!.identity),
			),
	};
}

function isRuntimePack(value: unknown): value is DarwinPackManifest | LinuxPackManifest {
	const pack = value as Partial<DarwinPackManifest> | Partial<LinuxPackManifest> | null;
	if (
		typeof pack !== "object" ||
		pack === null ||
		pack.schema !== PACK_MANIFEST_SCHEMA ||
		pack.abiVersion !== PACK_ABI_VERSION ||
		typeof pack.hostImportSlots !== "string" ||
		typeof pack.identity !== "string" ||
		(pack.sanitizer !== undefined &&
			!supportsPackSanitizer(pack.target, pack.sanitizer)) ||
		(pack.primordials !== undefined &&
			pack.primordials !== "locked" &&
			pack.primordials !== "mutable") ||
		(pack.realmsEnabled !== undefined && typeof pack.realmsEnabled !== "boolean") ||
		(pack.perfStats !== undefined && typeof pack.perfStats !== "boolean") ||
		(pack.profileEnabled !== undefined && typeof pack.profileEnabled !== "boolean") ||
		!Array.isArray(pack.linkInputs) ||
		!pack.linkInputs.every(isPackPath) ||
		!Array.isArray(pack.linkArgs) ||
		!pack.linkArgs.every(isLinkArg) ||
		!isStringArray(pack.installers) ||
		!isPackFile(pack.intlData) ||
		(pack.runtimeCompiler !== undefined &&
			(pack.realmsEnabled !== true || !isRuntimeCompiler(pack.runtimeCompiler))) ||
		!Array.isArray(pack.files) ||
		!pack.files.every(isPackFile)
	)
		return false;
	if (isLinuxPackTarget(pack.target)) return true;
	return (
		pack.target === "aarch64-apple-darwin" &&
		typeof pack.minimumOs === "string" &&
		typeof pack.sdk?.version === "string"
	);
}

function isRuntimeCompiler(value: unknown): value is RuntimeCompilerComponent {
	const component = value as Partial<RuntimeCompilerComponent> | null;
	return (
		typeof component === "object" &&
		component !== null &&
		isPackPath(component.archive) &&
		typeof component.compiler === "string" &&
		isStringArray(component.installers) &&
		isStringArray(component.layouts) &&
		Array.isArray(component.sourceBuiltins) &&
		component.sourceBuiltins.every(isPreparedSourceBuiltin)
	);
}

function isPreparedSourceBuiltin(value: unknown): value is PreparedSourceBuiltin {
	const builtin = value as Partial<PreparedSourceBuiltin> | null;
	return (
		typeof builtin === "object" &&
		builtin !== null &&
		typeof builtin.id === "string" &&
		typeof builtin.sha256 === "string" &&
		isStringArray(builtin.installers)
	);
}

function isPackFile(value: unknown): value is PackFile {
	const file = value as Partial<PackFile> | null;
	return (
		typeof file === "object" &&
		file !== null &&
		isPackPath(file.path) &&
		typeof file.size === "number" &&
		Number.isSafeInteger(file.size) &&
		file.size >= 0 &&
		typeof file.sha256 === "string" &&
		/^[0-9a-f]{64}$/.test(file.sha256)
	);
}

function isPackPath(value: unknown): value is string {
	return (
		typeof value === "string" &&
		!/[\\\0]/.test(value) &&
		value.split("/").every((part) => part !== "" && part !== "." && part !== "..")
	);
}

function isLinkArg(value: unknown): boolean {
	if (typeof value === "string") return true;
	if (typeof value !== "object" || value === null) return false;
	const keys = Object.keys(value);
	return (
		keys.length === 1 &&
		("file" in value
			? isPackPath(value.file)
			: "directory" in value && isPackPath(value.directory))
	);
}

function isStringArray(value: unknown): value is ReadonlyArray<string> {
	return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

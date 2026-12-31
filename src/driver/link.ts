import {
	accessSync,
	closeSync,
	constants,
	mkdirSync,
	openSync,
	readFileSync,
	realpathSync,
	renameSync,
	statSync,
	writeFileSync,
} from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { definitionSymbol, SOURCE_ROOT_SYMBOL } from "../compiler/abi.ts";
import { EM_AARCH64, elfSymbol, writeElfObject } from "../compiler/elf.ts";
import { ENTRY_SYMBOL } from "../compiler/graph.ts";
import type { numberLayouts } from "../compiler/layout-symbols.ts";
import { writeObject } from "../compiler/macho.ts";
import { HELPER_SYMBOLS } from "../compiler/runtime-operations.ts";
import { DiskFullError } from "../disk-full.ts";
import {
	pendingSignalsHandled,
	removeAtProcessEnd,
	removeBeforeProcessEnd,
} from "../process-scratch.ts";
import { identityOf, readWithIdentity, sameIdentity, sha256 } from "../store/store.ts";
import type { FileIdentity, Store } from "../store/store.ts";
import type { Destination } from "./destination.ts";
import { isWholeImage } from "./image/extent.ts";
import { productDigest, verifiedDigest } from "./image/image.ts";
import type { PreparedPatch, PublishedImage } from "./image/image.ts";
import {
	INSTALLER_COUNT_SYMBOL,
	INSTALLER_ROWS_OFFSET,
	INSTALLER_ROWS_SYMBOL,
	installerTable,
} from "./image/installers.ts";
import {
	DEFAULT_PLACEMENT,
	planText,
	SITE_ALIGN,
	SITE_RESERVE_BYTES,
	SITE_RESERVE_SECTION,
	SITE_RESERVE_SEGMENT,
} from "./image/placement.ts";
import { intactLinker } from "./linker.ts";
import type { RuntimePack } from "./pack.ts";
import { launchInto } from "./tools.ts";
import type { Trace } from "./trace.ts";

/**
 * Test-only: stop the build once it linked or found its product unchanged, so a test can
 * resume, race or cancel it, or kill it right before or right after the executable is replaced.
 */
export const PUBLISH_FAULTS = [
	"stop-before-publish",
	"kill-before-publish",
	"kill-after-publish",
] as const;
export type PublishFault = (typeof PUBLISH_FAULTS)[number];

/** How a build hands its product to the destination; see `publish`. */
export interface Publication {
	readonly destination: Destination;
	/** The product is a Mach-O executable, whose digest is its signature's. */
	readonly signed: boolean;
	/**
	 * Throws when nobody wants the product anymore: the build was cancelled, or an input it
	 * read has changed. It runs under the destination's lock, as the last thing before the
	 * product goes in place, so nothing that happened until then is missed.
	 */
	readonly assertWanted: () => void;
	/**
	 * Persists the records that hold whatever does not depend on the product, before
	 * `commit`. A link runs it while the linker works, since the build would otherwise wait
	 * for both in turn. A failure here, such as a full disk, publishes nothing.
	 */
	readonly prepare: () => void;
	/**
	 * Persists the records that describe the product, before it replaces the
	 * destination. A failure here, such as a full disk, publishes nothing.
	 */
	readonly commit: (product: CommittedProduct) => void;
	/** Records the identity the product has at the destination, once it is there. */
	readonly published: (product: PublishedProduct) => void;
	readonly fault?: PublishFault;
}

/** What records say about a product: everything but its identity at the destination. */
export type CommittedProduct = Omit<PublishedProduct, "identity">;

export interface LinkRequest extends Publication {
	readonly pack: RuntimePack;
	/** Verified archives, in link order, holding exactly the product's families. */
	readonly families: ReadonlyArray<string>;
	/** What else of the program to link, behind those. */
	readonly inputs: ReadonlyArray<string>;
	readonly linkArgs?: ReadonlyArray<string>;
	/** Keeps only the symbols the executable or patcher needs; see `BuildOptions.stripped`. */
	readonly stripped?: boolean;
	/** Keep the helpers this executable references when it will be patched between commands. */
	readonly patchReferencedHelpers?: true;
	/** Symbols in their required text order; the linker places them first, in this order. */
	readonly order: ReadonlyArray<string>;
	/** What the program's stack traces name files relative to; see `sourceRoot`. */
	readonly sourceRoot: string;
	/** The pack installers the program runs, in table order; see `installerTableObject`. */
	readonly installers: ReadonlyArray<string>;
	readonly store: Store;
	/** The linker's threads; it takes every core without it. */
	readonly threads?: number;
	/**
	 * Links for patching: bytes to reserve for growing code and site data, with the
	 * program's text laid out by `DEFAULT_PLACEMENT` between markers.
	 */
	readonly reserve?: number;
}

export interface PublishedProduct {
	readonly path: string;
	/**
	 * For a Mach-O executable, `productDigest`: SHA-256 of the signature, whose page
	 * hashes bind every other byte; for an ELF executable or an image, SHA-256 of its
	 * bytes.
	 */
	readonly digest: string;
	readonly size: number;
	/** Taken at the destination after the rename that published it. */
	readonly identity: FileIdentity;
}

function stripArguments(
	request: LinkRequest,
	darwin: boolean,
	markers: ReadonlyArray<{ readonly symbol: string }> | undefined,
): ReadonlyArray<string> {
	if (request.stripped !== true) return [];
	// Sanitizer reports need each native function's own symbolication address.
	const fold = (request.pack.sanitizer ?? "none") === "none" ? ["--icf=safe"] : [];
	if (!darwin) return ["--strip-all", ...fold];
	if (markers === undefined) return ["-x", "-no_exported_symbols", ...fold];
	// Development links retain relocation targets as private externs. The patcher
	// can move their definitions without also updating a dynamic export trie.
	const names = [
		"_mal$*",
		ENTRY_SYMBOL,
		definitionSymbol(ENTRY_SYMBOL),
		...HELPER_SYMBOLS,
		...markers.map(({ symbol }) => symbol),
	];
	const keep = request.store.putBlob(new TextEncoder().encode(`${names.join("\n")}\n`));
	return ["-no_exported_symbols", "-non_global_symbols_no_strip_list", keep.path];
}

/**
 * Links with the pinned linker, whatever the host and the target, and publishes
 * atomically. The linker writes to its standard output: a file that it opens itself is
 * mapped, and once LLD has signed a Mach-O executable there, it drops the file from
 * memory, so that the first start of the program has to read it from disk again.
 */
export function linkAndPublish(
	trace: Trace,
	request: LinkRequest,
): Promise<PublishedProduct> {
	const { pack, store, reserve } = request;
	trace.details.installers = request.installers;
	const darwin = pack.target === "aarch64-apple-darwin";
	if (!darwin && reserve !== undefined)
		throw new Error("only an arm64 Mach-O link reserves space for patching");
	// Site data takes its share out of the reserve, so the image doesn't grow. A reserve
	// too small to share stays text, and an edit that resizes site data links again.
	const siteReserve =
		reserve !== undefined && reserve >= 2 * SITE_RESERVE_BYTES ? SITE_RESERVE_BYTES : 0;
	const plan =
		darwin && reserve !== undefined
			? planText(request.order, reserve - siteReserve, DEFAULT_PLACEMENT, {
					minimumOs: pack.minimumOs,
					sdk: pack.sdk.version,
				})
			: undefined;
	// A resident development link keeps helpers for future edits. A short-lived
	// command links again if an edit needs a helper that the linker discarded.
	const helpers =
		plan === undefined || request.patchReferencedHelpers
			? []
			: [...HELPER_SYMBOLS].flatMap((name) => ["-u", name]);
	const markers =
		plan?.markers.flatMap(({ object, symbol }) => [
			store.putBlob(object).path,
			"-u",
			symbol,
		]) ?? [];
	const siteSection =
		siteReserve === 0
			? []
			: [
					"-sectcreate",
					SITE_RESERVE_SEGMENT,
					SITE_RESERVE_SECTION,
					store.putBlob(new Uint8Array(siteReserve)).path,
					"-sectalign",
					SITE_RESERVE_SEGMENT,
					SITE_RESERVE_SECTION,
					SITE_ALIGN.toString(16),
				];
	const order = plan?.order ?? request.order;
	const orderFile = store.putBlob(new TextEncoder().encode(`${order.join("\n")}\n`));
	const root = store.putBlob(sourceRootObject(pack, request.sourceRoot)).path;
	const installers = store.putBlob(installerTableObject(pack, request.installers)).path;
	const stripping = stripArguments(request, darwin, plan?.markers);
	const linker = intactLinker(store);
	return publish(trace, request, async (staged) => {
		const output = openSync(staged, "wx", 0o777);
		let result: Awaited<ReturnType<typeof launchInto>>;
		try {
			result = await trace.stageAsync("link", () => {
				trace.count("linkJobs");
				return launchInto(
					trace,
					"link",
					linker,
					[
						"-flavor",
						darwin ? "darwin" : "gnu",
						...(request.threads === undefined ? [] : [`--threads=${request.threads}`]),
						"-o",
						"-",
						darwin ? "-order_file" : "--symbol-ordering-file",
						orderFile.path,
						// Whole: the linker would otherwise get a family when it reads the one that
						// calls it, one level deeper on its stack for each call in a chain.
						...(darwin
							? request.families.flatMap((archive) => ["-force_load", archive])
							: ["--whole-archive", ...request.families, "--no-whole-archive"]),
						...request.inputs,
						...(request.linkArgs ?? []),
						root,
						installers,
						...markers,
						...helpers,
						...siteSection,
						...pack.linkInputs,
						...pack.linkArgs,
						// Last, because a pack strips debugging information only and LLD's ELF
						// driver follows the last flag.
						...stripping,
					],
					output,
				);
			});
		} finally {
			closeSync(output);
		}
		if (result.status !== 0)
			throw new Error(
				`the linker ${result.signal === null ? `exited with ${result.status}` : `was ended by ${result.signal}`}:\n${result.stderr}`,
			);
		if (result.stderr.trim().length > 0)
			trace.details.linkerDiagnostics = result.stderr.trim();
		if (!isWholeImage(staged)) throw new DiskFullError(path.resolve(staged, "../.."));
		if (!isExecutable(staged))
			throw new Error(
				`the linker produced ${request.destination.label} without execute permission`,
			);
		return darwin ? productDigest(staged) : sha256(readFileSync(staged));
	});
}

/**
 * Publishes a product the build assembled itself, such as a portable image, under
 * the same lock, recheck and atomic rename as a linked executable. Its digest is the
 * SHA-256 of its bytes.
 */
export function writeAndPublish(
	trace: Trace,
	request: Publication,
	bytes: Uint8Array,
): Promise<PublishedProduct> {
	return publish(trace, request, (staged) =>
		trace.stage("write-image", () => {
			trace.count("imageWrites");
			writeFileSync(staged, bytes);
			return sha256(bytes);
		}),
	);
}

/**
 * Publishes the next generation of a watch session's executable by patching a clone
 * of the previous one, then adopts it into the model once it is in place. The generation
 * it was patched from must still be the one modeled. Throws `PatchDeclined` when that
 * changed before the clone, so the caller can link instead.
 */
export function patchAndPublish(
	trace: Trace,
	publication: Publication,
	image: PublishedImage,
	prepared: PreparedPatch,
): Promise<PublishedProduct> {
	const previous = { path: image.path, identity: image.identity };
	return publish(
		trace,
		publication,
		(staged) =>
			trace.stage("patch", () => {
				trace.count("patchJobs");
				image.write(trace, prepared, staged);
				return prepared.digest;
			}),
		{
			previous,
			adopt: (output, identity) => image.commit(prepared, output, identity),
		},
	);
}

/**
 * Records that the executable already at the destination, `current`, is the product
 * of the build's inputs, when linking them would reproduce it. Its identity must
 * still be the one the caller verified.
 */
export function republish(
	trace: Trace,
	request: Publication,
	current: PublishedProduct,
): PublishedProduct {
	const { destination } = request;
	request.prepare();
	return trace.stage("publish", () =>
		destination.activate(trace, () => {
			request.assertWanted();
			assertUnchanged(current);
			request.commit(current);
			destination.settle();
			trace.mark("published");
			request.published(current);
			return current;
		}),
	);
}

/**
 * The identity of the file at `file` when its bytes are the product's, for a `signed`
 * one by its signature, whose page hashes bind them.
 */
export function readProduct(
	file: string,
	{ digest, size }: Pick<PublishedProduct, "digest" | "size">,
	signed: boolean,
): { readonly identity: FileIdentity; readonly matches: boolean } | undefined {
	let read: { bytes: Uint8Array; identity: FileIdentity };
	try {
		read = readWithIdentity(file);
	} catch {
		return undefined;
	}
	const { bytes, identity } = read;
	const matches =
		bytes.length === size && (signed ? verifiedDigest(bytes) : sha256(bytes)) === digest;
	return { identity, matches };
}

/** Throws unless the product still is the file the build verified. */
function assertUnchanged({ path: file, identity }: PublishedProduct): void {
	const now = identityOf(file);
	if (now === undefined || !sameIdentity(now, identity))
		throw new Error(`${file} changed during the build; build again`);
}

/**
 * Settles a build that found its product at the destination and changed nothing: like
 * any publication it holds only while the build's request is the latest and its inputs
 * hold what the build read, and the destination must still be the file the build
 * verified. `resolveAgain` returns the inputs whose path now leads elsewhere. If there
 * are any, the product isn't confirmed and they are returned for the build to follow.
 */
export function confirmUnchanged(
	trace: Trace,
	{
		destination,
		assertWanted,
		fault,
	}: Pick<Publication, "destination" | "assertWanted" | "fault">,
	current: PublishedProduct,
	resolveAgain: () => ReadonlyArray<string>,
): ReadonlyArray<string> {
	return trace.stage("publish", () => {
		if (fault === "stop-before-publish") process.kill(process.pid, "SIGSTOP");
		return destination.activate(trace, () => {
			const moved = resolveAgain();
			if (moved.length > 0) return moved;
			assertWanted();
			assertUnchanged(current);
			destination.settle();
			return moved;
		});
	});
}

/**
 * Has `produce` write the product into the destination's staging directory and return
 * its digest, prepares the records meanwhile, then publishes it. The rename replaces a
 * previous product in one step, so a failed, cancelled or killed build leaves the last
 * good one intact, and a running previous generation keeps its inode.
 *
 * What `activate` covers is the input recheck, the commit, the rename and recording the
 * new identity; builds that replace one file take turns there. The input recheck keeps a
 * build whose inputs changed since it read them from publishing at all. A patch also
 * needs the generation it patched to still be there, since the rest of its bytes come
 * from that one.
 *
 * Records are committed before the rename, so a build that fails to persist them, on
 * a full or failing disk, leaves the previous executable in place: a failed build
 * never replaces it. A build that dies between the two leaves records for a product
 * the destination does not hold, which the next build finds when it verifies the
 * product and relinks. Only the identity, which exists once the file is in place, is
 * recorded after the rename.
 */
async function publish(
	trace: Trace,
	request: Publication,
	produce: (staged: string) => string | Promise<string>,
	patch?: {
		/** The generation the patch applies to. */
		readonly previous: Pick<PublishedProduct, "path" | "identity">;
		readonly adopt: (output: string, identity: FileIdentity) => void;
	},
): Promise<PublishedProduct> {
	const { destination } = request;
	const staging = destination.stage(trace);
	removeAtProcessEnd(staging);
	try {
		const staged = path.join(staging, destination.name);
		const producing = produce(staged);
		try {
			request.prepare();
		} catch (error) {
			// The linker writes into the staging directory, which goes only once it is done.
			await Promise.resolve(producing).catch(() => undefined);
			throw error;
		}
		const digest = await producing;
		if (request.fault === "stop-before-publish") process.kill(process.pid, "SIGSTOP");
		await pendingSignalsHandled();
		return trace.stage("publish", () =>
			destination.activate(trace, () => {
				request.assertWanted();
				if (patch) {
					const current = identityOf(patch.previous.path);
					if (current === undefined || !sameIdentity(current, patch.previous.identity))
						throw new Error(
							`${patch.previous.path} changed during the build; it was not replaced, build again`,
						);
				}
				const output = destination.claim(digest);
				const { size, mode } = statSync(staged);
				// Bytes that nobody may execute are no use to the processes that rely on them.
				const inPlace = () =>
					readProduct(output, { digest, size }, request.signed)?.matches === true &&
					(statSync(output).mode & 0o111) === (mode & 0o111);
				request.commit({ path: output, digest, size });
				if (request.fault === "kill-before-publish") process.kill(process.pid, "SIGKILL");
				if (!destination.shared || !inPlace()) {
					mkdirSync(path.dirname(output), { recursive: true });
					renameSync(staged, output);
				}
				if (request.fault === "kill-after-publish") process.kill(process.pid, "SIGKILL");
				// Taken at the destination, after the rename that changes it, so the records
				// vouch for exactly the file a later build finds there.
				const identity = identityOf(output);
				if (identity === undefined)
					throw new Error(`${output} disappeared as it was published`);
				destination.settle();
				patch?.adopt(output, identity);
				trace.count("outputBytes", identity.size);
				trace.mark("published");
				const product = { path: output, digest, size: identity.size, identity };
				request.published(product);
				return product;
			}),
		);
	} finally {
		removeBeforeProcessEnd(staging);
	}
}

/**
 * The source root of a program whose modules lie under `directory`: its file URL with
 * a trailing slash, so a stack trace names a module's file the way Node does. Node
 * names a module by its real path, so the root resolves symbolic links such as
 * macOS's `/var` first.
 */
export function sourceRoot(directory: string): string {
	return directoryUrl(realpathSync(directory));
}

export function directoryUrl(directory: string): string {
	const url = pathToFileURL(directory).href;
	return url.endsWith("/") ? url : `${url}/`;
}

/**
 * An object defining `mal_poc_source_root` as `root`, NUL-terminated, which replaces
 * the pack's empty definition. It is the one link input that depends on where the
 * program lives, so family objects stay reusable when the package moves.
 */
function sourceRootObject(pack: RuntimePack, root: string): Uint8Array {
	const bytes = new TextEncoder().encode(`${root}\0`);
	if (pack.target !== "aarch64-apple-darwin") {
		const symbol = elfSymbol(SOURCE_ROOT_SYMBOL);
		return writeElfObject({
			...(pack.target === "aarch64-unknown-linux-gnu" ? { machine: EM_AARCH64 } : {}),
			text: { bytes: new Uint8Array(0), relocations: [] },
			data: { name: "mal_poc_source_root", bytes, relocations: [] },
			symbols: [{ name: symbol, section: "data", offset: 0, size: bytes.length }],
		}).bytes;
	}
	return writeObject({
		text: {
			segment: "__TEXT",
			name: "__text",
			bytes: new Uint8Array(0),
			relocations: [],
		},
		data: { segment: "__TEXT", name: "__const", bytes, relocations: [] },
		symbols: [{ name: SOURCE_ROOT_SYMBOL, section: "data", offset: 0 }],
		minimumOs: pack.minimumOs,
		sdk: pack.sdk.version,
	}).bytes;
}

/**
 * An object defining the program's installer table, `mal_poc_installer_count` and
 * `mal_poc_installer_rows` (pack_installers.h); see `installerTable`. Its references
 * to the rows are what link each installer's archive member, and a table in the link
 * keeps the pack's default one out.
 */
export function installerTableObject(
	pack: RuntimePack,
	installers: ReadonlyArray<string>,
): Uint8Array {
	const { bytes, pointers: rows } = installerTable(installers);
	if (pack.target !== "aarch64-apple-darwin") {
		const spec = {
			text: { bytes: new Uint8Array(0), relocations: [] },
			symbols: [
				{
					name: elfSymbol(INSTALLER_COUNT_SYMBOL),
					section: "data" as const,
					offset: 0,
					size: 4,
				},
				{
					name: elfSymbol(INSTALLER_ROWS_SYMBOL),
					section: "data" as const,
					offset: INSTALLER_ROWS_OFFSET,
					size: bytes.length - INSTALLER_ROWS_OFFSET,
				},
			],
		};
		const data = <Kind extends "abs64" | "pointer64">(kind: Kind) => ({
			name: "mal_poc_installers",
			bytes,
			relocations: rows.map(({ offset, symbol }) => ({
				offset,
				symbol: elfSymbol(symbol),
				kind,
				addend: 0,
			})),
		});
		return pack.target === "aarch64-unknown-linux-gnu"
			? writeElfObject({ ...spec, machine: EM_AARCH64, data: data("pointer64") }).bytes
			: writeElfObject({ ...spec, data: data("abs64") }).bytes;
	}
	return writeObject({
		text: {
			segment: "__TEXT",
			name: "__text",
			bytes: new Uint8Array(0),
			relocations: [],
		},
		data: {
			segment: "__DATA",
			name: "__const",
			bytes,
			relocations: rows.map(({ offset, symbol }) => ({
				offset,
				symbol,
				kind: "pointer64" as const,
			})),
		},
		symbols: [
			{ name: INSTALLER_COUNT_SYMBOL, section: "data", offset: 0 },
			{ name: INSTALLER_ROWS_SYMBOL, section: "data", offset: INSTALLER_ROWS_OFFSET },
		],
		minimumOs: pack.minimumOs,
		sdk: pack.sdk.version,
	}).bytes;
}

/** An object defining the constant `name`, which replaces the pack's empty one. */
export function constantObject(
	pack: RuntimePack,
	name: string,
	bytes: Uint8Array,
): Uint8Array {
	const text = { bytes: new Uint8Array(0), relocations: [] };
	if (pack.target !== "aarch64-apple-darwin")
		return writeElfObject({
			...(pack.target === "aarch64-unknown-linux-gnu" ? { machine: EM_AARCH64 } : {}),
			text,
			data: {
				name: `.rodata.${elfSymbol(name)}`,
				constant: true,
				bytes,
				relocations: [],
			},
			symbols: [
				{ name: elfSymbol(name), section: "data", offset: 0, size: bytes.length },
			],
		}).bytes;
	return writeObject({
		text: { segment: "__TEXT", name: "__text", ...text },
		data: { segment: "__TEXT", name: "__const", bytes, relocations: [] },
		symbols: [{ name, section: "data", offset: 0 }],
		minimumOs: pack.minimumOs,
		sdk: pack.sdk.version,
	}).bytes;
}

/** The layouts of a program for the runtime, and the numbers of each for its code. */
export function layoutObject(
	pack: RuntimePack,
	{ table, values }: ReturnType<typeof numberLayouts>,
): Uint8Array {
	const name = "_mal_layouts";
	const text = { bytes: new Uint8Array(0), relocations: [] };
	const numbers = values.map(([symbol, value]) => ({
		name: symbol,
		section: "absolute" as const,
		offset: value,
		size: 0,
	}));
	const all = [
		{ name, section: "data" as const, offset: 0, size: table.length },
		...numbers,
	];
	if (pack.target !== "aarch64-apple-darwin")
		return writeElfObject({
			...(pack.target === "aarch64-unknown-linux-gnu" ? { machine: EM_AARCH64 } : {}),
			text,
			data: {
				name: `.rodata.${elfSymbol(name)}`,
				constant: true,
				bytes: table,
				relocations: [],
			},
			symbols: all.map((symbol) => ({ ...symbol, name: elfSymbol(symbol.name) })),
		}).bytes;
	return writeObject({
		text: { segment: "__TEXT", name: "__text", ...text },
		data: { segment: "__TEXT", name: "__const", bytes: table, relocations: [] },
		symbols: all,
		minimumOs: pack.minimumOs,
		sdk: pack.sdk.version,
	}).bytes;
}

/** The optional asset helper and the portable runner read the same length-prefixed table. */
export function assetTableObject(pack: RuntimePack, table: Uint8Array): Uint8Array {
	const bytes = new Uint8Array(8 + table.length);
	bytes.set(table, 8);
	const symbol = "_mal_poc_asset_bytes";
	const payload = "_mal_poc_asset_payload";
	const text = { bytes: new Uint8Array(0), relocations: [] };
	const symbols = [
		{ name: symbol, section: "data" as const, offset: 0, size: 8 },
		{ name: payload, section: "data" as const, offset: 8, size: table.length },
	];
	if (pack.target !== "aarch64-apple-darwin") {
		const spec = {
			text,
			symbols: symbols.map((row) => ({ ...row, name: elfSymbol(row.name) })),
		};
		const data = <Kind extends "pointer64" | "abs64">(kind: Kind) => ({
			name: "mal_poc_assets",
			bytes,
			relocations: [{ offset: 0, symbol: elfSymbol(payload), kind, addend: 0 }],
		});
		return pack.target === "aarch64-unknown-linux-gnu"
			? writeElfObject({ ...spec, machine: EM_AARCH64, data: data("pointer64") }).bytes
			: writeElfObject({ ...spec, data: data("abs64") }).bytes;
	}
	return writeObject({
		text: { segment: "__TEXT", name: "__text", ...text },
		data: {
			segment: "__DATA",
			name: "__const",
			bytes,
			relocations: [{ offset: 0, symbol: payload, kind: "pointer64" }],
		},
		symbols,
		minimumOs: pack.minimumOs,
		sdk: pack.sdk.version,
	}).bytes;
}

function isExecutable(file: string): boolean {
	try {
		accessSync(file, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

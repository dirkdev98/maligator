import { randomBytes } from "node:crypto";
import {
	accessSync,
	constants,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { SOURCE_ROOT_SYMBOL } from "../compiler/abi.ts";
import { writeObject } from "../compiler/macho.ts";
import { EM_AARCH64, elfSymbol, writeElfObject } from "../compiler/x64/elf.ts";
import { identityOf, isAlive, isMissing, sameIdentity, sha256 } from "../store/store.ts";
import type { FileIdentity, Store } from "../store/store.ts";
import { productDigest } from "./image/image.ts";
import type { PreparedPatch, PublishedImage } from "./image/image.ts";
import {
	INSTALLER_COUNT_SYMBOL,
	INSTALLER_ROWS_OFFSET,
	INSTALLER_ROWS_SYMBOL,
	installerTable,
} from "./image/installers.ts";
import { DEFAULT_PLACEMENT, planText } from "./image/placement.ts";
import type { RuntimePack } from "./pack.ts";
import { stageMachOExecutable } from "./standalone/macho-writer.ts";
import { StandaloneRejection, writeStandaloneExecutable } from "./standalone/writer.ts";
import { launch, launchAsync } from "./tools.ts";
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
	readonly output: string;
	/** The build's request for `output`, which must still be the latest to publish. */
	readonly destination: DestinationRequest;
	/**
	 * Rechecks the inputs the build read and returns the first changed path.
	 * A build with a changed input is stale and publishes nothing.
	 */
	readonly changedInput: () => string | undefined;
	/**
	 * Persists the records that hold whatever does not depend on the product, before
	 * `commit`. A link runs it while `ld` works, since the build would otherwise wait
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

/**
 * Orders the builds of one destination, whatever their entry, store or product key.
 * Each build takes a request when it starts, and only the latest request may activate
 * a product there, a product the build found already in place included. A build
 * that a newer one overtook publishes nothing, even when its own inputs are
 * unchanged, so it never replaces what the newer build published, and a newer build
 * that fails leaves the last good product in place.
 *
 * The request file, `.<name>.request` next to the destination, names the latest
 * request. It is written and compared only under the destination's lock, so a
 * build that found its request current finishes its rename before a newer build can
 * register. Requests compare by equality: a build that activated or failed removes
 * the file while it still names its own request, so a destination at rest carries
 * none, and an absent file or a killed build's leftover leaves every older request
 * superseded just the same.
 */
export class DestinationRequest {
	readonly output: string;
	readonly #directory: string;
	readonly #name: string;
	readonly #file: string;
	readonly #token = `${process.pid} ${randomBytes(8).toString("hex")}`;
	#open = true;

	constructor(trace: Trace, output: string) {
		this.output = output;
		this.#directory = path.dirname(output);
		this.#name = path.basename(output);
		this.#file = path.join(this.#directory, `.${this.#name}.request`);
		mkdirSync(this.#directory, { recursive: true });
		this.#locked(trace, () => writeFileSync(this.#file, `${this.#token}\n`));
	}

	/** Runs `work` under the destination's publication lock. */
	#locked<T>(trace: Trace, work: () => T): T {
		const unlock = lockDestination(this.#directory, this.#name, trace);
		try {
			return work();
		} finally {
			unlock();
		}
	}

	/** Under the destination's lock: throws `Superseded` unless this is the latest request. */
	verify(): void {
		const superseded = this.superseded();
		if (superseded !== undefined) throw superseded;
	}

	/**
	 * Why this request can no longer publish, if it is not the latest. Without the lock
	 * the answer can only miss a newer request, never invent one: nobody but this build
	 * and newer ones writes or removes the file once it names this request.
	 */
	superseded(): Superseded | undefined {
		const latest = this.#latest();
		return latest === this.#token ? undefined : new Superseded(this.output, latest);
	}

	/**
	 * Under the destination's lock, once this request activated a product or found it
	 * in place: ends the request, so the destination carries no request file at rest.
	 */
	settle(): void {
		rmSync(this.#file, { force: true });
		this.#open = false;
	}

	/**
	 * Ends a request that activated nothing, such as a failed build's, removing the
	 * request file when it still names this request. A newer build's stays.
	 */
	withdraw(trace: Trace): void {
		if (!this.#open) return;
		this.#locked(trace, () => {
			if (this.#latest() === this.#token) rmSync(this.#file, { force: true });
		});
		this.#open = false;
	}

	#latest(): string | undefined {
		try {
			return readFileSync(this.#file, "utf8").trim();
		} catch (error) {
			if (isMissing(error)) return undefined;
			throw error;
		}
	}
}

/**
 * A `--link linker` build found no linker: the environment lacks a tool, which the
 * user can fix or avoid, rather than a driver failure.
 */
export class LinkerUnavailable extends Error {
	constructor(reason: string) {
		super(
			`${reason}; build with --link standalone to write the executable without a linker`,
		);
		this.name = "LinkerUnavailable";
	}
}

/** A build that a newer build of its destination overtook; see `DestinationRequest`. */
export class Superseded extends Error {
	constructor(output: string, latest: string | undefined) {
		// The newer build may have settled and removed its request already, leaving no pid.
		const pid = Number(latest?.split(" ", 1)[0]);
		const newer =
			Number.isInteger(pid) && pid > 0 ? `a newer build (pid ${pid})` : "a newer build";
		super(
			`superseded: ${newer} of ${output} started before this one could publish, so this one left it in place`,
		);
		this.name = "Superseded";
	}
}

/** The failure of a build whose input changed after it read it. */
export function staleInput(input: string, output: string): Error {
	return new Error(
		`${input} changed during the build; ${output} was not replaced, build again to publish the change`,
	);
}

/**
 * How a native build writes its executable: `linker` links with the pack's linker;
 * `standalone` writes it from a template prepared for the pack, runs no linker and
 * rejects any input outside the template's fixed imports instead of falling back.
 */
export type LinkMode = "linker" | "standalone";

/** What records say about a product: everything but its identity at the destination. */
export type CommittedProduct = Omit<PublishedProduct, "identity">;

export interface LinkRequest extends Publication {
	readonly pack: RuntimePack;
	/** Verified archives, in link order, holding exactly the product's families. */
	readonly inputs: ReadonlyArray<string>;
	readonly linkArgs?: ReadonlyArray<string>;
	/** Symbols in their required text order; `ld` places them first, in this order. */
	readonly order: ReadonlyArray<string>;
	/** What the program's stack traces name files relative to; see `sourceRoot`. */
	readonly sourceRoot: string;
	/** The pack installers the program runs, in table order; see `installerTableObject`. */
	readonly installers: ReadonlyArray<string>;
	readonly store: Store;
	/**
	 * Links for patching: bytes of zero-filled text to place before the program, which
	 * a watch session patches growing code into instead of linking again, with the
	 * program's text laid out by `DEFAULT_PLACEMENT` between markers.
	 */
	readonly reserve?: number;
	/** `linker` when unset. */
	readonly link?: LinkMode;
	readonly ffiTemplate?: string;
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

/**
 * Links with the pack's linker and publishes atomically: Apple `ld`, found by name
 * through `xcrun`, for Mach-O, and `ld.lld` from PATH for ELF. The linker writes into
 * a private directory next to the destination under the final file name, because
 * `ld`'s ad hoc signature embeds that name.
 */
export function linkAndPublish(
	trace: Trace,
	request: LinkRequest,
): Promise<PublishedProduct> {
	const { pack, store } = request;
	trace.details.installers = request.installers;
	if (request.link === "standalone") return writeStandalone(trace, request);
	if (pack.target !== "aarch64-apple-darwin") return linkElf(trace, request);
	const ld = findLinker(trace);
	const plan =
		request.reserve === undefined
			? undefined
			: planText(request.order, request.reserve, DEFAULT_PLACEMENT, {
					minimumOs: pack.minimumOs,
					sdk: pack.sdk.version,
				});
	// `-u` keeps each marker through dead stripping, since nothing references it.
	const markers =
		plan?.markers.flatMap((marker) => [
			store.putBlob(marker.object).path,
			"-u",
			marker.symbol,
		]) ?? [];
	const order = plan?.order ?? request.order;
	const orderFile = store.putBlob(new TextEncoder().encode(`${order.join("\n")}\n`));
	const root = store.putBlob(sourceRootObject(pack, request.sourceRoot)).path;
	const installers = store.putBlob(installerTableObject(pack, request.installers)).path;
	return publish(trace, request, async (staged) => {
		const result = await trace.stageAsync("link", () => {
			trace.count("linkJobs");
			return launchAsync(trace, "link", ld, [
				"-o",
				staged,
				"-order_file",
				orderFile.path,
				...request.inputs,
				...(request.linkArgs ?? []),
				root,
				installers,
				...markers,
				...pack.linkInputs,
				...pack.linkArgs,
			]);
		});
		if (result.status !== 0) {
			// The toolchain may have moved under a resident session; look it up again next time.
			linker = undefined;
			throw new Error(`ld exited with ${result.status}:\n${result.stderr}`);
		}
		if (result.stderr.trim().length > 0)
			trace.details.linkerDiagnostics = result.stderr.trim();
		if (!isExecutable(staged))
			throw new Error(`ld produced ${request.output} without execute permission`);
		return productDigest(staged);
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
 * of the previous one, then adopts it into the model once it is in place. It only
 * replaces the generation it was patched from. Throws `PatchDeclined` when that
 * changed before the clone, so the caller can link instead.
 */
export function patchAndPublish(
	trace: Trace,
	publication: Publication,
	image: PublishedImage,
	prepared: PreparedPatch,
): Promise<PublishedProduct> {
	const previous = image.identity;
	return publish(
		trace,
		publication,
		(staged) =>
			trace.stage("patch", () => {
				trace.count("patchJobs");
				image.write(trace, prepared, staged);
				return prepared.digest;
			}),
		{ previous, adopt: (identity) => image.commit(prepared, identity) },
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
	const directory = path.dirname(request.output);
	request.prepare();
	return trace.stage("publish", () => {
		const unlock = lockDestination(directory, path.basename(request.output), trace);
		try {
			request.destination.verify();
			const changed = request.changedInput();
			if (changed !== undefined) {
				throw new Error(
					`${changed} changed during the build; build again to publish the change`,
				);
			}
			const identity = identityOf(request.output);
			if (identity === undefined || !sameIdentity(identity, current.identity))
				throw new Error(`${request.output} changed during the build; build again`);
			request.commit(current);
			request.destination.settle();
			trace.mark("published");
			request.published(current);
			return current;
		} finally {
			unlock();
		}
	});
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
		changedInput,
		fault,
	}: Pick<Publication, "destination" | "changedInput" | "fault">,
	current: PublishedProduct,
	resolveAgain: () => ReadonlyArray<string>,
): ReadonlyArray<string> {
	const { output } = destination;
	return trace.stage("publish", () => {
		if (fault === "stop-before-publish") process.kill(process.pid, "SIGSTOP");
		const unlock = lockDestination(path.dirname(output), path.basename(output), trace);
		try {
			destination.verify();
			const moved = resolveAgain();
			if (moved.length > 0) return moved;
			const changed = changedInput();
			if (changed !== undefined)
				throw new Error(`${changed} changed during the build; build again`);
			const identity = identityOf(output);
			if (identity === undefined || !sameIdentity(identity, current.identity))
				throw new Error(`${output} changed during the build; build again`);
			destination.settle();
			return moved;
		} finally {
			unlock();
		}
	});
}

/**
 * Has `produce` write the product into a private directory next to the destination
 * and return its digest, prepares the records meanwhile, then publishes it. The rename replaces the previous
 * product in one step, so a failed, cancelled or killed build leaves the last good
 * one intact, and a running previous generation keeps its inode. The staging
 * directory carries the builder's pid, so a later build can remove what a killed one
 * left behind.
 *
 * Builds publishing to one destination take turns under its lock, which covers the
 * request and input rechecks, the commit, the rename and recording the new identity.
 * Only the destination's latest request publishes, so an older build never replaces
 * what a newer one published, whatever it built; see `DestinationRequest`. The input
 * recheck keeps a build whose inputs changed since it read them from publishing at
 * all. A patch also needs the destination to still hold the generation it patched,
 * since the rest of its bytes come from that one.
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
		/** The generation the patch applies to, which must still be at the destination. */
		readonly previous: FileIdentity;
		readonly adopt: (identity: FileIdentity) => void;
	},
): Promise<PublishedProduct> {
	const directory = path.dirname(request.output);
	const name = path.basename(request.output);
	mkdirSync(directory, { recursive: true });
	trace.stage("reclaim-staging", () => reclaimStaging(directory, name));
	const staging = mkdtempSync(path.join(directory, `.${name}.${process.pid}.`));
	try {
		const staged = path.join(staging, name);
		const producing = produce(staged);
		try {
			request.prepare();
		} catch (error) {
			// `ld` writes into the staging directory, which goes only once it is done.
			await Promise.resolve(producing).catch(() => undefined);
			throw error;
		}
		const digest = await producing;
		return trace.stage("publish", () => {
			if (request.fault === "stop-before-publish") process.kill(process.pid, "SIGSTOP");
			const unlock = lockDestination(directory, name, trace);
			try {
				// First: it alone decides, and it spares a superseded build the input reads.
				request.destination.verify();
				const changed = request.changedInput();
				if (changed !== undefined) throw staleInput(changed, request.output);
				if (patch) {
					const current = identityOf(request.output);
					if (current === undefined || !sameIdentity(current, patch.previous))
						throw new Error(
							`${request.output} changed during the build; it was not replaced, build again`,
						);
				}
				request.commit({ path: request.output, digest, size: statSync(staged).size });
				if (request.fault === "kill-before-publish") process.kill(process.pid, "SIGKILL");
				renameSync(staged, request.output);
				request.destination.settle();
				if (request.fault === "kill-after-publish") process.kill(process.pid, "SIGKILL");
				// Taken at the destination, after the rename that changes it, so the records
				// vouch for exactly the file a later build finds there.
				const identity = identityOf(request.output);
				if (identity === undefined)
					throw new Error(`${request.output} disappeared as it was published`);
				patch?.adopt(identity);
				trace.count("outputBytes", identity.size);
				trace.mark("published");
				const product = { path: request.output, digest, size: identity.size, identity };
				request.published(product);
				return product;
			} finally {
				unlock();
			}
		});
	} finally {
		rmSync(staging, { recursive: true, force: true });
	}
}

/**
 * Links ELF objects with `ld.lld`. Text reserved for patching is Mach-O only, and the
 * output carries no signature, so its digest is that of its bytes.
 */
function linkElf(trace: Trace, request: LinkRequest): Promise<PublishedProduct> {
	if (request.reserve !== undefined)
		throw new Error("only an arm64 Mach-O link reserves text for patching");
	const { pack, store } = request;
	const orderFile = store.putBlob(
		new TextEncoder().encode(`${request.order.join("\n")}\n`),
	);
	const root = store.putBlob(sourceRootObject(pack, request.sourceRoot)).path;
	const installers = store.putBlob(installerTableObject(pack, request.installers)).path;
	return publish(trace, request, async (staged) => {
		const result = await trace
			.stageAsync("link", () => {
				trace.count("linkJobs");
				return launchAsync(trace, "link", "ld.lld", [
					"-o",
					staged,
					"--symbol-ordering-file",
					orderFile.path,
					...request.inputs,
					...(request.linkArgs ?? []),
					root,
					installers,
					...pack.linkInputs,
					...pack.linkArgs,
				]);
			})
			.catch((error: unknown) => {
				if ((error as NodeJS.ErrnoException).code === "ENOENT")
					throw new LinkerUnavailable(
						`ld.lld is not on PATH; linking for ${pack.target} needs it`,
					);
				throw error;
			});
		if (result.status !== 0)
			throw new Error(`ld.lld exited with ${result.status}:\n${result.stderr}`);
		if (result.stderr.trim().length > 0)
			trace.details.linkerDiagnostics = result.stderr.trim();
		if (!isExecutable(staged))
			throw new Error(`ld.lld produced ${request.output} without execute permission`);
		return sha256(readFileSync(staged));
	});
}

/**
 * Writes the executable without a linker from the pack's prepared template; see
 * `writeStandaloneExecutable`. The writer runs in the link stage, so traces compare
 * it with the linker directly. A Mach-O executable's ad hoc signature names the
 * staged file, as `ld`'s does, and its digest is `productDigest`'s.
 */
function writeStandalone(trace: Trace, request: LinkRequest): Promise<PublishedProduct> {
	if (request.reserve !== undefined)
		throw new StandaloneRejection("standalone output reserves no text for patching");
	if (request.linkArgs?.length)
		throw new StandaloneRejection(
			"additional native link arguments require --link linker",
		);
	return publish(trace, request, (staged) => {
		const standalone = {
			pack: request.pack,
			inputs: request.inputs,
			order: request.order,
			sourceRoot: request.sourceRoot,
			installers: request.installers,
			identifier: path.basename(staged),
			...(request.ffiTemplate === undefined ? {} : { ffiTemplate: request.ffiTemplate }),
		};
		trace.count("linkJobs");
		if (request.pack.target === "aarch64-apple-darwin")
			return trace.stageAsync("link", async () => {
				trace.details.standalone = await stageMachOExecutable(standalone, staged);
				return productDigest(staged);
			});
		return trace.stage("link", () => {
			const written = writeStandaloneExecutable(standalone);
			trace.details.standalone = written.report;
			writeFileSync(staged, written.bytes, { mode: 0o755 });
			return sha256(written.bytes);
		});
	});
}

/**
 * The source root of a program whose modules lie under `directory`: its file URL with
 * a trailing slash, so a stack trace names a module's file the way Node does. Node
 * names a module by its real path, so the root resolves symbolic links such as
 * macOS's `/var` first.
 */
export function sourceRoot(directory: string): string {
	const url = pathToFileURL(realpathSync(directory)).href;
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

let linker: string | undefined;

/** Finds `ld` once per process, so a watch session does not pay for `xcrun` on every build. */
function findLinker(trace: Trace): string {
	if (linker !== undefined) return linker;
	let found: ReturnType<typeof launch>;
	try {
		found = launch(trace, "find-linker", "/usr/bin/xcrun", [
			"--sdk",
			"macosx",
			"--find",
			"ld",
		]);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT")
			throw new LinkerUnavailable("/usr/bin/xcrun is missing, so ld can't be found");
		throw error;
	}
	if (found.status !== 0)
		throw new LinkerUnavailable(`xcrun could not find ld:\n${found.stderr.trim()}`);
	linker = found.stdout.trim();
	return linker;
}

/**
 * Takes the destination's publication lock, `.<name>.lock`, which holds its owner's
 * pid. It appears atomically with that content, as a hard link to a claim file the
 * build wrote first. A live owner holds it only to register a request, or to
 * recheck, rename and commit, so it is waited for; a dead owner's lock is broken.
 */
function lockDestination(directory: string, name: string, trace: Trace): () => void {
	const lock = path.join(directory, `.${name}.lock`);
	const claim = path.join(
		directory,
		`.${name}.${process.pid}.${randomBytes(4).toString("hex")}.claim`,
	);
	writeFileSync(claim, `${process.pid}\n`);
	const pause = new Int32Array(new SharedArrayBuffer(4));
	try {
		for (let attempt = 0; ; attempt++) {
			try {
				linkSync(claim, lock);
				return () => rmSync(lock, { force: true });
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			}
			const owner = lockOwner(lock);
			if (owner === undefined) continue;
			// Publications never nest, so this process's own pid on the lock is a dead build's.
			if (owner === 0 || owner === process.pid || !isAlive(owner)) {
				breakLock(directory, name, lock, owner);
				continue;
			}
			if (attempt === 0) trace.count("publishWaits");
			Atomics.wait(pause, 0, 0, 5);
		}
	} finally {
		rmSync(claim, { force: true });
	}
}

/**
 * Removes a dead owner's lock. It is renamed aside first, so of two builds breaking
 * it at once only one removes it. If the file renamed aside names another owner, a
 * concurrent build broke the lock and took it in between, and it is linked back.
 */
function breakLock(directory: string, name: string, lock: string, owner: number): void {
	const aside = path.join(
		directory,
		`.${name}.${process.pid}.${randomBytes(4).toString("hex")}.broken`,
	);
	try {
		renameSync(lock, aside);
	} catch (error) {
		if (isMissing(error)) return;
		throw error;
	}
	try {
		if (lockOwner(aside) !== owner) linkSync(aside, lock);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
	} finally {
		rmSync(aside, { force: true });
	}
}

/** The pid a lock names, 0 when it names none, or undefined when the lock is gone. */
function lockOwner(lock: string): number | undefined {
	let text: string;
	try {
		text = readFileSync(lock, "utf8");
	} catch (error) {
		if (isMissing(error)) return undefined;
		throw error;
	}
	const pid = Number(text.trim());
	return Number.isInteger(pid) && pid > 0 ? pid : 0;
}

function isExecutable(file: string): boolean {
	try {
		accessSync(file, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

/**
 * Removes what builds for this destination left behind when their process died:
 * staging directories, lock claims and broken locks, all named after their pid.
 */
function reclaimStaging(directory: string, name: string): void {
	const prefix = `.${name}.`;
	for (const entry of readdirSync(directory)) {
		if (!entry.startsWith(prefix)) continue;
		const pid = Number(entry.slice(prefix.length).split(".")[0]);
		if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid || isAlive(pid))
			continue;
		rmSync(path.join(directory, entry), { recursive: true, force: true });
	}
}

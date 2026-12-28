import { closeSync, fstatSync, openSync, readFileSync, statSync } from "node:fs";
import type { Dirent } from "node:fs";
import { embeddedLibrarySource } from "#driver/embedded";
import { BuildConfigError } from "../build-config-error.ts";
import { fileIdentity, sameIdentity, sha256 } from "../store/store.ts";
import type { FileIdentity } from "../store/store.ts";
import { StaleInput } from "./destination.ts";
import { directoryMembership, RealPaths, sameResolution } from "./resolve.ts";
import type { Resolution } from "./resolve.ts";
import type { Trace } from "./trace.ts";

const decoder = new TextDecoder();

/** An input a product rests on. */
export interface Observation {
	readonly path: string;
	/** Null records a checked absence, which a later build must also confirm. */
	readonly digest: string | null;
}

/** Bytes read for a module or another input, with their digest; null when nothing is there. */
export interface ObservedSource {
	readonly bytes: Uint8Array | null;
	readonly digest: string | null;
	readonly deferred?: true;
}

/** An input whose identity vouches for its digest while this machine runs; see `unchangedInput`. */
export interface RecordedInput {
	readonly digest: string;
	readonly identity: FileIdentity;
}

/**
 * What a session knows of an input: its digest, null for a checked absence or a
 * non-file, and its identity from before the read. The bytes are missing when an
 * earlier process read them.
 */
export interface InputState {
	readonly identity: FileIdentity | undefined;
	readonly bytes?: Uint8Array | null;
	readonly digest: string | null;
	/** Whether the identity can vouch for the digest; see `settled`. */
	readonly settled: boolean;
}

/**
 * Whether a file whose change time is `ctimeNs` has a later time on any write after
 * `nowMs`, so that its identity tells such a write apart from the one before it.
 *
 * APFS stamps writes from a precise clock. Linux stamps them from one that advances
 * once per scheduler tick, 10 ms at most, or later when the host of a virtual machine
 * holds back the processor that advances it: 30 ms was seen on a busy one. The margin is
 * several times that. A change time without a fraction may come from a file system that
 * keeps whole seconds, or pairs of them. A file that isn't settled is only read again.
 */
export function settled(ctimeNs: bigint, nowMs: number): boolean {
	const marginNs = ctimeNs % 1_000_000_000n === 0n ? 2_000_000_000n : 250_000_000n;
	return ctimeNs + marginNs < BigInt(nowMs) * 1_000_000n;
}

/**
 * Reads an input, or finds that nothing readable is at that path. A library source that
 * a compiled driver serves from its own copy (`embeddedLibrarySource`) has no file
 * identity; its digest stands for it.
 */
export function readInputState(file: string): InputState & ObservedSource {
	const nowMs = Date.now();
	const embedded = embeddedLibrarySource(file);
	if (embedded !== undefined)
		return {
			identity: undefined,
			bytes: embedded.bytes(),
			digest: embedded.digest,
			settled: false,
		};
	let fd: number;
	try {
		fd = openSync(file, "r");
	} catch (error) {
		if (!isAbsent(error)) throw error;
		return { identity: undefined, bytes: null, digest: null, settled: false };
	}
	try {
		const stat = fstatSync(fd, { bigint: true });
		const known = {
			identity: fileIdentity(stat),
			settled: settled(stat.ctimeNs, nowMs),
		};
		if (!stat.isFile()) return { ...known, bytes: null, digest: null };
		const bytes = readFileSync(fd);
		return { ...known, bytes, digest: sha256(bytes) };
	} finally {
		closeSync(fd);
	}
}

/**
 * Whether an input still holds what `known` says: still absent, or the same file with
 * the same settled identity, by the reasoning of `unchangedSince`. Symbolic links are
 * followed, so a link retargeted to another file changes the identity too.
 */
export function unchangedInput(file: string, known: InputState): boolean {
	const embedded = embeddedLibrarySource(file);
	if (embedded !== undefined) return embedded.digest === known.digest;
	let current: FileIdentity | undefined;
	try {
		const stat = statSync(file, { bigint: true, throwIfNoEntry: false });
		current = stat && fileIdentity(stat);
	} catch (error) {
		if (!isAbsent(error)) throw error;
	}
	if (current === undefined || known.identity === undefined)
		return current === known.identity && known.digest === null;
	return known.settled && sameIdentity(current, known.identity);
}

function isAbsent(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException).code;
	return code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR";
}

/**
 * Observes each input and resolves each path at most once per build, and is the one record
 * of which ones the product rests on: what is rechecked before publication and what the
 * next build validates. Validating the previous head observes its inputs, so a build that
 * keeps the head's graph rests on them besides what it reads itself, and one that
 * discovers the graph again calls `forget` first. An input that this session or an
 * earlier process read is trusted without reading it while its identity is unchanged.
 */
export class Observer {
	readonly #trace: Trace;
	readonly #product: string;
	readonly #inputs: Map<string, InputState>;
	readonly #seen = new Map<string, InputState>();
	readonly #used = new Set<string>();
	/**
	 * Every build walks its resolutions again rather than trusting a session's: a walk
	 * costs about one `lstat` per path, as much as checking an identity would.
	 */
	readonly #paths = new RealPaths();
	/** Walks and their `lstat` calls, rechecks included, for the trace. */
	readonly work = { walks: 0, lookups: 0 };
	readonly #resolved: Map<string, Resolution>;
	readonly #walked = new Map<string, Resolution>();
	readonly #usedResolutions = new Set<string>();
	/** Changes when this build learns another resolution or directory membership. */
	resolutionRevision = 0;

	get observationCount(): number {
		return this.#used.size;
	}

	/** Whether this build read a file that the next one can trust by its identity. */
	learned = false;

	/** `product` is what messages call the build's product. */
	constructor(
		trace: Trace,
		product: string,
		inputs: Map<string, InputState>,
		resolved: Map<string, Resolution>,
	) {
		this.#trace = trace;
		this.#product = product;
		this.#inputs = inputs;
		this.#resolved = resolved;
	}

	/** Resolves `file` to its real path, with the entries of a directory when `membership`. */
	resolve(file: string, membership = false): Resolution {
		this.#usedResolutions.add(file);
		let walked = this.#walked.get(file);
		if (walked && (!membership || walked.members !== undefined)) return walked;
		walked = this.#walk(this.#paths, file, membership);
		this.resolutionRevision++;
		this.#walked.set(file, walked);
		this.#resolved.set(file, walked);
		return walked;
	}

	/**
	 * Starts the product's inputs over. What was read stays known, so reading it again
	 * costs nothing, but whoever caches what it derived from a read has to read again.
	 */
	forget(): void {
		this.#used.clear();
		this.#usedResolutions.clear();
	}

	/**
	 * Takes a file that nothing the product rests on reads out of its inputs. With `isFound`,
	 * something still rests on where its path leads.
	 */
	forgetFile(file: string, isFound: boolean): void {
		this.#used.delete(file);
		if (!isFound && this.#usedResolutions.delete(file)) this.resolutionRevision++;
	}

	observeDirectory(file: string, entries: ReadonlyArray<Dirent>): void {
		const previous = this.resolve(file);
		const members = directoryMembership(entries);
		if (previous.members !== undefined && previous.members !== members)
			throw new BuildConfigError(
				`embedded directory '${file}' changed while it was being collected`,
			);
		if (previous.members === members) return;
		this.resolutionRevision++;
		const walked = { ...previous, members };
		this.#walked.set(file, walked);
		this.#resolved.set(file, walked);
	}

	#walk(paths: RealPaths, file: string, membership: boolean): Resolution {
		const before = paths.lookups;
		const walked = paths.resolve(file, membership);
		this.work.walks++;
		this.work.lookups += paths.lookups - before;
		return walked;
	}

	resolutions(): Array<Resolution> {
		return [...this.#usedResolutions].sort().map((file) => this.#walked.get(file)!);
	}

	/** The digest of what `file` holds, which takes no read while its identity vouches for it. */
	digest(file: string): string | null {
		return this.#observe(file, false).digest;
	}

	read(file: string): ObservedSource {
		return this.#observe(file, true) as InputState & ObservedSource;
	}

	/** Records the digest now and opens the same source revision if a caller needs its bytes. */
	lazySource(file: string): ObservedSource {
		const state = this.#observe(file, false);
		if (state.bytes !== undefined) return state as InputState & ObservedSource;
		const readBytes = () => this.read(file).bytes;
		let bytes: Uint8Array | null | undefined;
		return {
			digest: state.digest,
			deferred: true,
			get bytes() {
				if (bytes === undefined) bytes = readBytes();
				return bytes;
			},
		};
	}

	readText(file: string): string | null {
		const { bytes } = this.read(file);
		return bytes === null ? null : decoder.decode(bytes);
	}

	readManifest(file: string): string | null {
		// A manifest that the driver holds may have no file on this machine.
		if (embeddedLibrarySource(file) !== undefined) return this.readText(file);
		const { real } = this.resolve(file);
		return real === null ? null : this.readText(real);
	}

	#observe(file: string, needsBytes: boolean): InputState {
		this.#used.add(file);
		const seen = this.#seen.get(file);
		if (seen && !(needsBytes && seen.bytes === undefined)) return seen;
		const known = seen ? undefined : this.#inputs.get(file);
		let state: InputState;
		if (
			known &&
			!(needsBytes && known.bytes === undefined) &&
			unchangedInput(file, known)
		) {
			this.#trace.count("sourceChecksTrusted");
			state = known;
		} else {
			state = readInputState(file);
			this.#trace.count("sourceChecks");
			// Without an identity these are the driver's own copy, which reads no file.
			if (state.identity !== undefined)
				this.#trace.count("sourceBytesRead", state.bytes?.length ?? 0);
			// Other bytes than the build already relied on aren't recorded: the session keeps
			// them pending for a build that starts from them.
			if (seen && state.digest !== seen.digest) throw new StaleInput(file, this.#product);
			this.#learn(file, state);
		}
		this.#seen.set(file, state);
		return state;
	}

	#learn(file: string, state: InputState): void {
		this.#inputs.set(file, state);
		if (state.settled && state.digest !== null) this.learned = true;
	}

	/**
	 * Whether `file` still holds `digest`, reading it only when its identity can't tell.
	 * Other bytes found here are not what the build read, so they are not recorded:
	 * the session keeps them pending for a build that reads them.
	 */
	#holds(file: string, digest: string | null): boolean {
		const known = this.#inputs.get(file);
		if (known && known.digest === digest && unchangedInput(file, known)) return true;
		const state = readInputState(file);
		this.#trace.count("inputBytesRechecked", state.bytes?.length ?? 0);
		if (state.digest !== digest) return false;
		this.#learn(file, state);
		return true;
	}

	/** The first file of the product that no longer holds what this build read. */
	changedFile(): string | undefined {
		for (const file of this.#used) {
			this.#trace.count("inputsRechecked");
			if (!this.#holds(file, this.#seen.get(file)!.digest)) return file;
		}
		return undefined;
	}

	/** The first path of the product whose links now lead elsewhere. */
	changedLink(): string | undefined {
		const paths = new RealPaths();
		for (const file of this.#usedResolutions) {
			const walked = this.#walked.get(file)!;
			if (!sameResolution(this.#walk(paths, file, walked.members !== undefined), walked))
				return file;
		}
		return undefined;
	}

	/**
	 * The first of `files`, or without them of every input, that this build read and
	 * that no longer holds what it read. A path that now resolves elsewhere is left to
	 * the recheck before publication.
	 */
	changedInput(files: Iterable<string> = this.#seen.keys()): string | undefined {
		for (const file of files) {
			const seen = this.#seen.get(file);
			if (seen !== undefined && !this.#holds(file, seen.digest)) return file;
		}
		return undefined;
	}

	observations(): Array<Observation> {
		return [...this.#used]
			.sort()
			.map((file) => ({ path: file, digest: this.#seen.get(file)!.digest }));
	}

	/** The files of the product that a later process can trust by their identity, by path. */
	recorded(): Record<string, RecordedInput> {
		const recorded: Record<string, RecordedInput> = {};
		for (const file of this.#used) {
			const { digest, identity, settled } = this.#inputs.get(file)!;
			if (digest !== null && identity !== undefined && settled)
				recorded[file] = { digest, identity };
		}
		return recorded;
	}
}

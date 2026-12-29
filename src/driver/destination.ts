import { randomBytes } from "node:crypto";
import {
	linkSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import * as path from "node:path";
import {
	discardPrograms,
	holdCacheArtifacts,
	PROGRAM_DIRECTORY,
	touchCacheEntry,
} from "../cache-management.ts";
import { DiskFullError, diskFullOr } from "../disk-full.ts";
import { bootTag, isCurrentBoot } from "../store/process.ts";
import { isAlive, isMissing } from "../store/store.ts";
import type { Trace } from "./trace.ts";

/**
 * A program that a command runs itself, kept in a cache under its digest. Nothing ever
 * replaces one, so a build of other sources can't change a program that is running.
 */
export interface ProgramOutput {
	/** The cache root; a prune of it leaves the programs that live processes hold. */
	readonly cache: string;
	/** The executable's file name. */
	readonly program: string;
}

/** Where a build puts its product, and when it may. */
export interface Destination {
	/** The product's file name, which a Mach-O executable's ad hoc signature embeds. */
	readonly name: string;
	/** What messages call the product. */
	readonly label: string;
	/**
	 * Other processes may rely on a file that is in place, so a build keeps one that holds
	 * its product and replaces only a damaged one.
	 */
	readonly shared: boolean;
	/**
	 * Creates a private directory on the product's file system for this build to write the
	 * product in, after removing those that builds left behind when their process died.
	 */
	stage(trace: Trace): string;
	/**
	 * The path of the product with `digest`. Claim it before looking whether it is there:
	 * a program in a cache is held from then on, so what the build finds stays.
	 */
	claim(digest: string): string;
	/** Reclaims a superseded cached generation unless another process still holds it. */
	retire?(digest: string): void;
	/**
	 * Runs `work`, which checks what a product rests on and puts it in place or finds it
	 * there. Throws `Superseded` instead when a newer build overtook this one.
	 */
	activate<T>(trace: Trace, work: () => T): T;
	/** Within `activate`, once the product is in place: this build is done with its destination. */
	settle(): void;
	/** Why this build can no longer publish, if a newer one overtook it. */
	superseded(): Superseded | undefined;
	/** Ends a build that activated nothing. */
	withdraw(trace: Trace): void;
}

export function destinationOf(output: string | ProgramOutput, trace: Trace): Destination {
	return typeof output === "string"
		? new NamedDestination(trace, path.resolve(output))
		: new ProgramDestination(output);
}

/**
 * One file that builds replace, whatever their entry, store or product key. Each build
 * takes a request when it starts, and only the latest request may activate a product
 * there, a product the build found already in place included. A build that a newer one
 * overtook publishes nothing, even when its own inputs are unchanged, so it never
 * replaces what the newer build published, and a newer build that fails leaves the last
 * good product in place.
 *
 * The request file, `.<name>.request` next to the destination, names the latest
 * request. It is written and compared only under the destination's lock, so a
 * build that found its request current finishes its rename before a newer build can
 * register. Requests compare by equality: a build that activated or failed removes
 * the file while it still names its own request, so a destination at rest carries
 * none, and an absent file or a killed build's leftover leaves every older request
 * superseded just the same.
 */
class NamedDestination implements Destination {
	readonly name: string;
	readonly label: string;
	readonly shared = false;
	readonly #directory: string;
	readonly #file: string;
	readonly #token = `${process.pid} ${randomBytes(8).toString("hex")}`;
	#open = true;

	constructor(trace: Trace, output: string) {
		this.label = output;
		this.#directory = path.dirname(output);
		this.name = path.basename(output);
		this.#file = path.join(this.#directory, `.${this.name}.request`);
		if (statSync(output, { throwIfNoEntry: false })?.isDirectory() === true)
			throw new DestinationError(
				`${output} is a directory, so no executable can take its place; remove it or choose another name`,
			);
		try {
			mkdirSync(this.#directory, { recursive: true });
			this.#locked(trace, () => writeFileSync(this.#file, `${this.#token}\n`));
		} catch (error) {
			const { code } = error as NodeJS.ErrnoException;
			if (code === "EACCES" || code === "EPERM" || code === "EROFS")
				throw new DestinationError(
					`${this.#directory} can't be written, and the executable goes there; make it writable and build again`,
				);
			if (code === "EEXIST" || code === "ENOTDIR")
				throw new DestinationError(
					`${this.#directory} can't be created, because a file is in its place; remove it and build again`,
				);
			throw error;
		}
	}

	stage(trace: Trace): string {
		mkdirSync(this.#directory, { recursive: true });
		trace.stage("reclaim-staging", () =>
			reclaimDead(this.#directory, (entry) => temporaryOwner(this.name, entry)),
		);
		const staging = path.join(this.#directory, temporaryName(this.name, "staging"));
		mkdirSync(staging, { mode: 0o700 });
		return staging;
	}

	claim(): string {
		return this.label;
	}

	activate<T>(trace: Trace, work: () => T): T {
		return this.#locked(trace, () => {
			// First: it alone decides, and it spares a superseded build the input reads.
			const superseded = this.superseded();
			if (superseded !== undefined) throw superseded;
			return work();
		});
	}

	/** Runs `work` under the destination's publication lock. */
	#locked<T>(trace: Trace, work: () => T): T {
		const unlock = lockDestination(this.#directory, this.name, trace);
		try {
			return work();
		} finally {
			unlock();
		}
	}

	/**
	 * Without the lock the answer can only miss a newer request, never invent one: nobody
	 * but this build and newer ones writes or removes the file once it names this request.
	 */
	superseded(): Superseded | undefined {
		const latest = this.#latest();
		return latest === this.#token ? undefined : new Superseded(this.label, latest);
	}

	/** Ends the request, so the destination carries no request file at rest. */
	settle(): void {
		rmSync(this.#file, { force: true });
		this.#open = false;
	}

	/** Removes the request file when it still names this request. A newer build's stays. */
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
 * `programs/<digest>/<name>` in a cache. Builds of one entry never compete for it, since
 * only equal products share a path.
 */
class ProgramDestination implements Destination {
	readonly name: string;
	readonly label: string;
	readonly shared = true;
	readonly #cache: string;
	readonly #programs: string;

	constructor({ cache, program }: ProgramOutput) {
		this.name = program;
		this.label = program;
		this.#cache = path.resolve(cache);
		this.#programs = path.join(this.#cache, PROGRAM_DIRECTORY);
	}

	/** Cache maintenance knows the name too, and removes what no later build comes past. */
	stage(trace: Trace): string {
		mkdirSync(this.#programs, { recursive: true });
		trace.stage("reclaim-staging", () =>
			reclaimDead(this.#programs, (entry) => {
				const pid = /^\.publish-(\d+)-/.exec(entry)?.[1];
				return pid === undefined ? undefined : Number(pid);
			}),
		);
		return mkdtempSync(path.join(this.#programs, `.publish-${process.pid}-`));
	}

	claim(digest: string): string {
		const directory = path.join(this.#programs, digest);
		try {
			holdCacheArtifacts(this.#cache, [directory]);
		} catch (error) {
			const reason = diskFullOr(error, this.#cache);
			if (reason instanceof DiskFullError) throw reason;
			throw new DestinationError(
				`the cache at ${this.#cache} can't keep a program now: it is being cleared or can't be written`,
				{ cause: error },
			);
		}
		// The time a prune orders programs by.
		touchCacheEntry(directory);
		return path.join(directory, this.name);
	}

	retire(digest: string): void {
		discardPrograms(this.#cache, [path.join(this.#programs, digest, this.name)]);
	}

	activate<T>(_trace: Trace, work: () => T): T {
		return work();
	}

	settle(): void {}

	superseded(): undefined {
		return undefined;
	}

	withdraw(): void {}
}

/** A build that a newer build of its destination overtook; see `NamedDestination`. */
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

/** A product that can't be put where it has to go, with what to do about it. */
export class DestinationError extends Error {
	override readonly name = "DestinationError";
}

/** The failure of a build whose input changed after it read it. */
export class StaleInput extends Error {
	readonly input: string;

	constructor(input: string, output: string) {
		super(
			`${input} changed during the build; ${output} was not replaced, build again to publish the change`,
		);
		this.name = "StaleInput";
		this.input = input;
	}
}

/** What a build keeps beside its destination until it ends. */
type Temporary = "staging" | "claim" | "broken";

/**
 * The files of a user share the directory, and `.app.20250101.backup` could be one, so
 * what a later build may delete has a name that nobody else picks.
 */
function temporaryName(name: string, kind: Temporary): string {
	return `.${name}.${process.pid}.${randomBytes(8).toString("hex")}.maligator-${kind}`;
}

/** The pid in a name of `temporaryName`, or undefined for any other. */
function temporaryOwner(name: string, entry: string): number | undefined {
	const prefix = `.${name}.`;
	if (!entry.startsWith(prefix)) return undefined;
	const pid = /^(\d+)\.[0-9a-f]{16}\.maligator-(?:staging|claim|broken)$/.exec(
		entry.slice(prefix.length),
	)?.[1];
	return pid === undefined ? undefined : Number(pid);
}

/** Far longer than a publication takes, unless its process is suspended. */
const LOCK_WAIT_MS = 15_000;

/**
 * Takes the destination's publication lock, `.<name>.lock`, which names its owner by pid
 * and boot. It appears atomically with that content, as a hard link to a claim file the
 * build wrote first. A live owner holds it only to register a request, or to
 * recheck, rename and commit, so it is waited for; a dead owner's lock is broken.
 */
function lockDestination(directory: string, name: string, trace: Trace): () => void {
	const lock = path.join(directory, `.${name}.lock`);
	const claim = path.join(directory, temporaryName(name, "claim"));
	writeFileSync(claim, `${process.pid} ${bootTag()}\n`);
	const pause = new Int32Array(new SharedArrayBuffer(4));
	const startedAt = performance.now();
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
			if (performance.now() - startedAt > LOCK_WAIT_MS)
				throw new DestinationError(
					`${path.join(directory, name)} is being replaced by process ${owner}, which doesn't finish; end it and build again`,
				);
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
	const aside = path.join(directory, temporaryName(name, "broken"));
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

/** The pid a lock names, 0 when it names none of this boot, or undefined when it is gone. */
function lockOwner(lock: string): number | undefined {
	let text: string;
	try {
		text = readFileSync(lock, "utf8");
	} catch (error) {
		if (isMissing(error)) return undefined;
		throw error;
	}
	const [pid, boot] = text.trim().split(" ");
	return Number(pid) > 0 && isCurrentBoot(boot ?? "") ? Number(pid) : 0;
}

/** Removes the entries of `directory` whose name `owner` traces to a process that died. */
function reclaimDead(
	directory: string,
	owner: (entry: string) => number | undefined,
): void {
	for (const entry of readdirSync(directory)) {
		const pid = owner(entry);
		if (pid === undefined || !Number.isInteger(pid) || pid <= 0) continue;
		if (pid === process.pid || isAlive(pid)) continue;
		rmSync(path.join(directory, entry), { recursive: true, force: true });
	}
}

import { randomBytes } from "node:crypto";
import {
	accessSync,
	constants,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import * as path from "node:path";
import { isMissing, readWithIdentity, sha256 } from "../store/store.ts";
import type { FileIdentity, Store } from "../store/store.ts";
import type { RuntimePack } from "./pack.ts";
import { launch } from "./tools.ts";
import type { Trace } from "./trace.ts";

/**
 * Test-only: stop the build once it linked, so a test can resume, race or cancel it,
 * or kill it right before or right after the executable is replaced.
 */
export type PublishFault =
	| "stop-before-publish"
	| "kill-before-publish"
	| "kill-after-publish";

export interface LinkRequest {
	readonly pack: RuntimePack;
	/** Verified archives, in link order, holding exactly the product's families. */
	readonly inputs: ReadonlyArray<string>;
	/** Symbols in their required text order; `ld` places them first, in this order. */
	readonly order: ReadonlyArray<string>;
	readonly output: string;
	readonly store: Store;
	/**
	 * Rereads the build's inputs and returns the first one whose bytes differ from what
	 * the build read. A build with a changed input is stale and publishes nothing.
	 */
	readonly changedInput: () => string | undefined;
	/** Persists the records that describe the published product. */
	readonly commit: (product: PublishedProduct) => void;
	readonly fault?: PublishFault;
}

export interface PublishedProduct {
	readonly path: string;
	readonly digest: string;
	readonly size: number;
	/** Taken at the destination before its bytes were hashed. */
	readonly identity: FileIdentity;
}

/**
 * Links with Apple `ld`, found by name through `xcrun`, and publishes atomically.
 * `ld` writes into a private directory next to the destination under the final file
 * name, because its ad hoc signature embeds that name; the rename then replaces the
 * previous executable in one step, so a failed, cancelled or killed build leaves the
 * last good one intact. The staging directory carries the builder's pid, so a later
 * build can remove what a killed one left behind.
 *
 * Builds publishing to one destination take turns under its lock, which covers the
 * input recheck, the rename and the commit. A build that linked from inputs that
 * changed since therefore cannot replace a product that a newer build published,
 * and records always describe the executable they sit next to.
 */
export function linkAndPublish(trace: Trace, request: LinkRequest): PublishedProduct {
	const ld = findLinker(trace);
	const orderFile = request.store.putBlob(
		new TextEncoder().encode(`${request.order.join("\n")}\n`),
	);

	const directory = path.dirname(request.output);
	const name = path.basename(request.output);
	mkdirSync(directory, { recursive: true });
	trace.stage("reclaim-staging", () => reclaimStaging(directory, name));
	const staging = mkdtempSync(path.join(directory, `.${name}.${process.pid}.`));
	try {
		const staged = path.join(staging, name);
		const result = trace.stage("link", () => {
			trace.count("linkJobs");
			return launch(trace, "link", ld, [
				"-o",
				staged,
				"-order_file",
				orderFile.path,
				...request.inputs,
				...request.pack.linkInputs,
				...request.pack.linkArgs,
			]);
		});
		if (result.status !== 0) {
			// The toolchain may have moved under a resident session; look it up again next time.
			linker = undefined;
			throw new Error(`ld exited with ${result.status}:\n${result.stderr}`);
		}
		if (result.stderr.trim().length > 0)
			trace.details.linkerDiagnostics = result.stderr.trim();
		return trace.stage("publish", () => {
			if (!isExecutable(staged))
				throw new Error(`ld produced ${request.output} without execute permission`);
			if (request.fault === "stop-before-publish") process.kill(process.pid, "SIGSTOP");
			const unlock = lockDestination(directory, name, trace);
			try {
				const changed = request.changedInput();
				if (changed !== undefined) {
					throw new Error(
						`${changed} changed during the build; ${request.output} was not replaced, build again to publish the change`,
					);
				}
				if (request.fault === "kill-before-publish") process.kill(process.pid, "SIGKILL");
				renameSync(staged, request.output);
				if (request.fault === "kill-after-publish") process.kill(process.pid, "SIGKILL");
				// Hashed at the destination, after the rename that changes its identity, so
				// the records vouch for exactly the file a later build finds there.
				const { bytes, identity } = readWithIdentity(request.output);
				trace.count("productBytesHashed", bytes.length);
				trace.count("outputBytes", bytes.length);
				trace.mark("published");
				const product = {
					path: request.output,
					digest: sha256(bytes),
					size: bytes.length,
					identity,
				};
				request.commit(product);
				return product;
			} finally {
				unlock();
			}
		});
	} finally {
		rmSync(staging, { recursive: true, force: true });
	}
}

let linker: string | undefined;

/** Finds `ld` once per process, so a watch session does not pay for `xcrun` on every build. */
function findLinker(trace: Trace): string {
	if (linker !== undefined) return linker;
	const found = launch(trace, "find-linker", "/usr/bin/xcrun", [
		"--sdk",
		"macosx",
		"--find",
		"ld",
	]);
	if (found.status !== 0) throw new Error(`xcrun could not find ld:\n${found.stderr}`);
	linker = found.stdout.trim();
	return linker;
}

/**
 * Takes the destination's publication lock, `.<name>.lock`, which holds its owner's
 * pid. It appears atomically with that content, as a hard link to a claim file the
 * build wrote first. A live owner holds it only to recheck, rename and commit, so it
 * is waited for; a dead owner's lock is broken.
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

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

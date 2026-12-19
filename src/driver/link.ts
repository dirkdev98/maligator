import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
} from "node:fs";
import * as path from "node:path";
import { sha256 } from "../store/store.ts";
import type { Store } from "../store/store.ts";
import type { RuntimePack } from "./pack.ts";
import { launch } from "./tools.ts";
import type { Trace } from "./trace.ts";

/** Test-only: kill the build right before or right after the executable is replaced. */
export type PublishFault = "kill-before-publish" | "kill-after-publish";

export interface LinkRequest {
	readonly pack: RuntimePack;
	/** Verified archives, in link order, holding exactly the product's families. */
	readonly inputs: ReadonlyArray<string>;
	/** Symbols in their required text order; `ld` places them first, in this order. */
	readonly order: ReadonlyArray<string>;
	readonly output: string;
	readonly store: Store;
	readonly fault?: PublishFault;
}

export interface PublishedProduct {
	readonly path: string;
	readonly digest: string;
	readonly size: number;
}

/**
 * Links with Apple `ld`, found by name through `xcrun`, and publishes atomically.
 * `ld` writes into a private directory next to the destination under the final file
 * name, because its ad hoc signature embeds that name; the rename then replaces the
 * previous executable in one step, so a failed or killed build leaves the last good
 * one intact. The staging directory carries the builder's pid, so a later build can
 * remove what a killed one left behind.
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
			const bytes = readFileSync(staged);
			trace.count("productBytesHashed", bytes.length);
			trace.count("outputBytes", bytes.length);
			const digest = sha256(bytes);
			if (request.fault === "kill-before-publish") process.kill(process.pid, "SIGKILL");
			renameSync(staged, request.output);
			if (request.fault === "kill-after-publish") process.kill(process.pid, "SIGKILL");
			trace.mark("published");
			return { path: request.output, digest, size: bytes.length };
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

/** Removes staging directories of builds for this destination whose process is gone. */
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

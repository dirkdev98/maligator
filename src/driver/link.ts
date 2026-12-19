import { mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import * as path from "node:path";
import { sha256 } from "../store/store.ts";
import type { Store } from "../store/store.ts";
import type { RuntimePack } from "./pack.ts";
import { launch } from "./tools.ts";
import type { Trace } from "./trace.ts";

export interface LinkRequest {
	readonly pack: RuntimePack;
	/** Verified object paths, in link order. */
	readonly objects: ReadonlyArray<string>;
	/** Symbols in their required text order; `ld` places them first, in this order. */
	readonly order: ReadonlyArray<string>;
	readonly output: string;
	readonly store: Store;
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
 * previous executable in one step, so a failed link leaves the last good one intact.
 */
export function linkAndPublish(trace: Trace, request: LinkRequest): PublishedProduct {
	const linker = launch(trace, "find-linker", "/usr/bin/xcrun", [
		"--sdk",
		"macosx",
		"--find",
		"ld",
	]);
	if (linker.status !== 0) throw new Error(`xcrun could not find ld:\n${linker.stderr}`);
	const ld = linker.stdout.trim();
	const orderFile = request.store.putBlob(
		new TextEncoder().encode(`${request.order.join("\n")}\n`),
	);

	const directory = path.dirname(request.output);
	const staging = mkdtempSync(path.join(directory, `.${path.basename(request.output)}.`));
	try {
		const staged = path.join(staging, path.basename(request.output));
		const result = trace.stage("link", () => {
			trace.count("linkJobs");
			return launch(trace, "link", ld, [
				"-o",
				staged,
				"-order_file",
				orderFile.path,
				...request.objects,
				...request.pack.linkInputs,
				...request.pack.linkArgs,
			]);
		});
		if (result.status !== 0)
			throw new Error(`ld exited with ${result.status}:\n${result.stderr}`);
		if (result.stderr.trim().length > 0)
			trace.details.linkerDiagnostics = result.stderr.trim();
		return trace.stage("publish", () => {
			const bytes = readFileSync(staged);
			trace.count("productBytesHashed", bytes.length);
			trace.count("outputBytes", bytes.length);
			const digest = sha256(bytes);
			renameSync(staged, request.output);
			trace.mark("published");
			return { path: request.output, digest, size: bytes.length };
		});
	} finally {
		rmSync(staging, { recursive: true, force: true });
	}
}

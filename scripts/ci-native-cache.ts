import { hash, randomUUID } from "node:crypto";
import {
	appendFileSync,
	constants,
	copyFileSync,
	existsSync,
	linkSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { ARTIFACT_STORE_DIRECTORY } from "../src/cache-management.ts";
import { maligatorCacheDirectory } from "../src/cache-root.ts";

const usage = `usage: node scripts/ci-native-cache.ts import DIRECTORY [--shared]
       node scripts/ci-native-cache.ts export DIRECTORY --shared
       node scripts/ci-native-cache.ts export DIRECTORY [--without SHARED]
       node scripts/ci-native-cache.ts export DIRECTORY --pack-identities

Moves completed Rust libraries, runtime C objects and archives and the Test262 input
index between the Maligator cache and a GitHub Actions cache directory. All of them are
content-addressed: a restored entry whose inputs no longer match is never read, so a
stale snapshot only costs its download. import verifies every blob before publishing it
and keeps each one's last-use time. export keeps first the actions this job read, then
the objects in those archives. Older actions follow in stage order, newest first. A job line keeps older actions
used by its previous job. The shared snapshot keeps actions within 14 days of its
most recent use. When MALIGATOR_NATIVE_CACHE_JOB_STATUS is success, the job read
everything its next run needs, so export keeps only what it read or built. The
digest lets CI skip publishing an unchanged snapshot.

The lane owner publishes Rust libraries and runtime objects and archives in one shared
snapshot. --shared exports those stages. A job line leaves out entries in the
shared snapshot its job restored or exported (--without).`;

// Earlier stages are costlier to rebuild and are read first in a job, so a full
// snapshot keeps them before the cheaper ones that follow.
const STAGES = [
	"rust-library",
	"runtime-object",
	"runtime-archive",
	"test262-input-index",
];
// When the job that saved a line snapshot finished its imports; anything it read is newer.
const GENERATION = "generation.json";

const SHARED_STAGES = new Set(["rust-library", "runtime-object", "runtime-archive"]);
const PACK_IDENTITY_STAGES = new Set(["rust-library", "runtime-archive"]);
const RETENTION_MS = 14 * 24 * 60 * 60 * 1000;
// Snapshots compress about 3.5x in the Actions cache. The newest snapshot of every line
// and shared snapshot must stay inside the repository's 10 GB allowance, or eviction
// drops whole lines and their jobs start cold.
const LINE_MAX_BYTES = 3 * 1024 ** 3;
const SHARED_MAX_BYTES = 3 * 1024 ** 3;

interface Entry {
	manifest: string;
	stage: number;
	stageName: string;
	inputActions: Array<string>;
	outputs: Array<{ digest: string; size: number }>;
	mtimeMs: number;
	bytes: number;
}

function blob(root: string, digest: string): string {
	if (!/^[0-9a-f]{64}$/.test(digest)) throw new Error(`invalid blob digest: ${digest}`);
	return path.join(root, "blobs", "sha256", digest.slice(0, 2), digest.slice(2));
}

function readEntries(root: string): Array<Entry> {
	return STAGES.flatMap((stage, stageIndex) => {
		const directory = path.join(root, "actions", stage);
		let files: Array<string>;
		try {
			files = readdirSync(directory, { recursive: true, encoding: "utf8" });
		} catch {
			return [];
		}
		return files
			.filter((file) => file.endsWith(".json"))
			.flatMap((file) => {
				const manifest = path.join("actions", stage, file);
				try {
					const parsed = JSON.parse(readFileSync(path.join(root, manifest), "utf8")) as {
						outputs?: Array<{ digest?: unknown; size?: unknown }>;
						inputActions?: unknown;
					};
					const outputs = (parsed.outputs ?? []).map(({ digest, size }) => {
						if (
							typeof digest !== "string" ||
							!/^[0-9a-f]{64}$/.test(digest) ||
							typeof size !== "number" ||
							!Number.isSafeInteger(size)
						) {
							throw new Error("invalid output");
						}
						return { digest, size };
					});
					if (outputs.length === 0) return [];
					return [
						{
							manifest,
							stage: stageIndex,
							stageName: stage,
							inputActions: Array.isArray(parsed.inputActions)
								? parsed.inputActions.filter(
										(key): key is string => typeof key === "string",
									)
								: [],
							outputs,
							mtimeMs: statSync(path.join(root, manifest)).mtimeMs,
							bytes: outputs.reduce((total, output) => total + output.size, 0),
						},
					];
				} catch {
					return [];
				}
			});
	});
}

function snapshotDigest(entries: ReadonlyArray<Entry>): string {
	return hash(
		"sha256",
		JSON.stringify(
			entries
				.map((entry) => [
					entry.manifest,
					...entry.outputs.map((output) => output.digest),
					...(entry.inputActions.length > 0 ? [JSON.stringify(entry.inputActions)] : []),
				])
				.sort((left, right) => (left[0]! < right[0]! ? -1 : 1)),
		),
		"hex",
	);
}

function copyAtomically(
	source: string,
	destination: string,
	shareImmutableBlob = false,
): void {
	mkdirSync(path.dirname(destination), { recursive: true });
	const temporary = `${destination}.${process.pid}-${randomUUID()}`;
	try {
		if (shareImmutableBlob) {
			// Cache blobs are replaced atomically, never edited in place. Sharing them keeps
			// snapshot staging from allocating another copy of a multi-gigabyte cache.
			try {
				linkSync(source, temporary);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
				copyFileSync(source, temporary, constants.COPYFILE_FICLONE);
			}
		} else {
			copyFileSync(source, temporary, constants.COPYFILE_FICLONE);
		}
		renameSync(temporary, destination);
	} finally {
		rmSync(temporary, { force: true });
	}
}

function validBlob(file: string, digest: string, size: number): boolean {
	try {
		return (
			statSync(file).size === size && hash("sha256", readFileSync(file), "hex") === digest
		);
	} catch {
		return false;
	}
}

function appendGitHubFile(file: string | undefined, line: string): void {
	if (file !== undefined && file !== "") appendFileSync(file, `${line}\n`);
}

// Pack hits read archive identities and validate the copies already in the pack.
// The ordinary cache still requires the blobs before it can restore a library.
export function copyPackIdentities(
	source: string,
	destination: string,
	usedSinceMs = 0,
): number {
	const entries = readEntries(source).filter(
		(entry) => PACK_IDENTITY_STAGES.has(entry.stageName) && entry.mtimeMs >= usedSinceMs,
	);
	for (const { manifest } of entries)
		copyAtomically(path.join(source, manifest), path.join(destination, manifest));
	return entries.length;
}

export function importSnapshot(
	directory: string,
	root: string,
	part: "shared" | "line" = "line",
): void {
	const store = path.join(root, ARTIFACT_STORE_DIRECTORY);
	const imported: Array<Entry> = [];
	for (const entry of readEntries(directory)) {
		const valid = entry.outputs.every((output) =>
			validBlob(blob(directory, output.digest), output.digest, output.size),
		);
		if (!valid) {
			console.warn(`[ci-native-cache] skipped corrupt ${entry.manifest}`);
			continue;
		}
		for (const output of entry.outputs) {
			const destination = blob(store, output.digest);
			if (!validBlob(destination, output.digest, output.size)) {
				copyAtomically(blob(directory, output.digest), destination);
			}
		}
		const manifest = path.join(store, entry.manifest);
		copyAtomically(path.join(directory, entry.manifest), manifest);
		const lastUse = new Date(entry.mtimeMs);
		utimesSync(manifest, lastUse, lastUse);
		imported.push(entry);
	}
	const generation = path.join(directory, GENERATION);
	if (part === "line" && existsSync(generation)) {
		const { usedSinceMs } = JSON.parse(readFileSync(generation, "utf8")) as {
			usedSinceMs: number;
		};
		appendGitHubFile(
			process.env.GITHUB_ENV,
			`MALIGATOR_NATIVE_CACHE_PREVIOUS_USED_SINCE=${usedSinceMs}`,
		);
	}
	const bytes = imported.reduce((total, entry) => total + entry.bytes, 0);
	console.log(
		`[ci-native-cache] imported ${imported.length} actions (${mebibytes(bytes)}) from the ${part === "shared" ? "shared" : "job"} snapshot into ${root}`,
	);
	appendGitHubFile(
		process.env.GITHUB_ENV,
		`${part === "shared" ? "MALIGATOR_NATIVE_SHARED_RESTORED" : "MALIGATOR_NATIVE_CACHE_RESTORED"}=${imported.length === 0 ? "" : snapshotDigest(imported)}`,
	);
	// Restored manifests keep older times, so anything newer was read or built by this job.
	appendGitHubFile(
		process.env.GITHUB_ENV,
		`MALIGATOR_NATIVE_CACHE_IMPORTED_AT=${Date.now()}`,
	);
}

function mebibytes(bytes: number): string {
	return `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
}

/** The action manifests a restored snapshot holds. */
export function snapshotContents(directory: string): Set<string> {
	return new Set(readEntries(directory).map((entry) => entry.manifest));
}

export interface ExportOptions {
	maxBytes?: number;
	/** When this job's imports finished; without it every action counts as used. */
	usedSinceMs?: number;
	/**
	 * When the job that saved the restored line snapshot finished its imports. A line
	 * keeps older actions only if that job read them: one run that stops early keeps the
	 * next one warm, while actions of earlier compiler and runtime revisions, which no
	 * later job reads, leave the snapshot. Without it a line keeps no older actions.
	 */
	previousUsedSinceMs?: number;
	/** `shared` holds only the shared stages. */
	part?: "shared" | "line";
	/** Entries in the shared snapshot this job restored or exported. */
	withoutShared?: ReadonlySet<string>;
	/**
	 * The job ran to completion, so it read every entry its next run will. A snapshot
	 * then drops the actions the job left unread, which belong to earlier runtime
	 * revisions. A failed or cancelled job read only part of its work, so its snapshot
	 * keeps them for the next run.
	 */
	complete?: boolean;
}

/**
 * Snapshot what this job used first: the actions it read since `usedSinceMs`, then the
 * objects in those archives, then older actions.
 */
export function exportSnapshot(
	directory: string,
	root: string,
	options: ExportOptions = {},
): void {
	const part = options.part ?? "line";
	const maxBytes =
		options.maxBytes ?? (part === "shared" ? SHARED_MAX_BYTES : LINE_MAX_BYTES);
	const { usedSinceMs, previousUsedSinceMs, withoutShared, complete = false } = options;
	rmSync(directory, { recursive: true, force: true });
	const leftToShared = (key: string) =>
		part === "line" && withoutShared?.has(key) === true;
	const used = (mtimeMs: number) => usedSinceMs === undefined || mtimeMs >= usedSinceMs;
	const store = path.join(root, ARTIFACT_STORE_DIRECTORY);
	const allEntries = readEntries(store);
	// An archive hit bypasses its object lookups. A later source edit needs those
	// objects even when the archive and its members travel in different snapshots.
	const memberUse = new Map<string, number>();
	for (const entry of allEntries) {
		if (!used(entry.mtimeMs)) continue;
		for (const key of entry.inputActions)
			memberUse.set(key, Math.max(entry.mtimeMs, memberUse.get(key) ?? 0));
	}
	let leftBytes = 0;
	const entries = allEntries
		.filter((entry) => {
			if (part === "shared") return SHARED_STAGES.has(entry.stageName);
			if (!leftToShared(entry.manifest)) return true;
			leftBytes += entry.bytes;
			return false;
		})
		.map((entry) => ({
			...entry,
			lastUseMs: Math.max(
				entry.mtimeMs,
				memberUse.get(path.basename(entry.manifest, ".json")) ?? 0,
			),
		}))
		.sort((left, right) => left.stage - right.stage || right.lastUseMs - left.lastUseMs);
	const cutoff =
		entries.reduce((newest, entry) => Math.max(newest, entry.lastUseMs), 0) -
		RETENTION_MS;
	const exported: Array<Entry> = [];
	const breakdown = { used: 0, members: 0, older: 0 };
	const stageBytes = new Map<string, number>();
	let bytes = 0;
	const exportActions = (
		selected: typeof entries,
		category: "used" | "members" | "older",
	) => {
		for (const entry of selected) {
			if (entry.lastUseMs < cutoff || bytes + entry.bytes > maxBytes) continue;
			const sources = entry.outputs.map((output) => blob(store, output.digest));
			if (
				sources.some(
					(source, index) =>
						statSync(source, { throwIfNoEntry: false })?.size !==
						entry.outputs[index]!.size,
				)
			) {
				continue;
			}
			for (const [index, source] of sources.entries()) {
				copyAtomically(source, blob(directory, entry.outputs[index]!.digest), true);
			}
			const manifest = path.join(directory, entry.manifest);
			copyAtomically(path.join(store, entry.manifest), manifest);
			const lastUse = new Date(entry.lastUseMs);
			utimesSync(manifest, lastUse, lastUse);
			exported.push(entry);
			bytes += entry.bytes;
			breakdown[category] += entry.bytes;
			stageBytes.set(
				entry.stageName,
				(stageBytes.get(entry.stageName) ?? 0) + entry.bytes,
			);
		}
	};
	exportActions(
		entries.filter((entry) => used(entry.mtimeMs)),
		"used",
	);
	exportActions(
		entries.filter((entry) => !used(entry.mtimeMs) && used(entry.lastUseMs)),
		"members",
	);
	const olderSince = complete
		? Number.POSITIVE_INFINITY
		: part === "shared"
			? cutoff
			: (previousUsedSinceMs ?? Number.POSITIVE_INFINITY);
	exportActions(
		entries.filter((entry) => !used(entry.lastUseMs) && entry.lastUseMs >= olderSince),
		"older",
	);
	if (part === "line" && usedSinceMs !== undefined && exported.length > 0)
		writeFileSync(path.join(directory, GENERATION), JSON.stringify({ usedSinceMs }));
	const digest = exported.length === 0 ? "" : snapshotDigest(exported);
	console.log(
		`[ci-native-cache] exported ${exported.length} actions (${mebibytes(bytes)} of ${mebibytes(maxBytes)}) to the ${part === "shared" ? "shared" : "job"} snapshot ${directory}${digest === "" ? "" : ` · ${digest}`}`,
	);
	console.log(
		`[ci-native-cache] actions this job read ${mebibytes(breakdown.used)}, archive members ${mebibytes(breakdown.members)}, older actions ${mebibytes(breakdown.older)}${part === "line" ? `, left to the shared snapshot ${mebibytes(leftBytes)}` : ""}${complete ? "" : " (the job did not complete, so older entries stay)"}`,
	);
	console.log(
		`[ci-native-cache] actions by stage: ${
			STAGES.filter((stage) => stageBytes.has(stage))
				.map((stage) => `${stage} ${mebibytes(stageBytes.get(stage)!)}`)
				.join(", ") || "none"
		}`,
	);
	appendGitHubFile(process.env.GITHUB_OUTPUT, `digest=${digest}`);
}

function main(): void {
	const [command, directory, ...flags] = process.argv.slice(2);
	if (command === "-h" || command === "--help") {
		console.log(usage);
		process.exit(0);
	}
	if ((command !== "import" && command !== "export") || directory === undefined) {
		console.error(usage);
		process.exit(1);
	}
	const root = maligatorCacheDirectory();
	const snapshot = path.resolve(directory);
	if (command === "export" && flags.join(" ") === "--pack-identities") {
		const store = path.join(root, ARTIFACT_STORE_DIRECTORY);
		const usedSince = Number(process.env.MALIGATOR_NATIVE_CACHE_IMPORTED_AT) || 0;
		console.log(
			`[ci-native-cache] exported ${copyPackIdentities(store, snapshot, usedSince)} pack identities`,
		);
		return;
	}
	if (command === "import" && flags.length === 0) importSnapshot(snapshot, root);
	else if (command === "import" && flags.join(" ") === "--shared")
		importSnapshot(snapshot, root, "shared");
	else if (command === "export") {
		const time = (name: string) => {
			const value = Number(process.env[name]);
			return Number.isFinite(value) && value > 0 ? value : undefined;
		};
		const usedSinceMs = time("MALIGATOR_NATIVE_CACHE_IMPORTED_AT");
		const previousUsedSinceMs = time("MALIGATOR_NATIVE_CACHE_PREVIOUS_USED_SINCE");
		const complete = process.env.MALIGATOR_NATIVE_CACHE_JOB_STATUS === "success";
		if (flags.join(" ") === "--shared")
			exportSnapshot(snapshot, root, { part: "shared", usedSinceMs, complete });
		else if (flags.length === 2 && flags[0] === "--without")
			exportSnapshot(snapshot, root, {
				usedSinceMs,
				previousUsedSinceMs,
				withoutShared: snapshotContents(path.resolve(flags[1]!)),
				complete,
			});
		else if (flags.length === 0)
			exportSnapshot(snapshot, root, { usedSinceMs, previousUsedSinceMs, complete });
		else {
			console.error(usage);
			process.exit(1);
		}
	} else {
		console.error(usage);
		process.exit(1);
	}
}

if (
	process.argv[1] !== undefined &&
	path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
	main();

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

Moves completed Rust library, runtime C objects and archives, generated C and Wasm
actions, the product CLI binary and ThinLTO cache entries between the Maligator cache
and a GitHub Actions cache directory. All of them are content-addressed: a restored
entry whose inputs no longer match is never read, so a stale snapshot only costs its
download. import verifies every blob and ThinLTO entry before publishing it and keeps
each one's last-use time. export keeps first the actions this job read, then the
objects in those archives. ThinLTO entries in a job line come next.
Older actions follow in stage order, newest first. A job line keeps older actions
used by its previous job. The shared snapshot keeps actions within 14 days of its
most recent use. When MALIGATOR_NATIVE_CACHE_JOB_STATUS is success, the job read
everything its next run needs, so export keeps only what it read or built. The
digest lets CI skip publishing an unchanged snapshot.

The lane owner publishes Rust libraries and runtime objects and archives in one shared
snapshot. --shared exports those stages. A job line leaves out entries in the
shared snapshot its job restored or exported (--without).`;

// Earlier stages are costlier to rebuild and are read first in a job, so a full
// snapshot keeps them before the many cheap fixture objects that follow.
const STAGES = [
	"rust-library",
	"wasm-rust",
	"runtime-object",
	"runtime-archive",
	"wasm-object",
	"wasm-archive",
	"product-cli-binary",
	"generated-unit-slice",
	"generated-object",
	"wasm-link",
	"test262-input-index",
];
// Linkers write these and never touch them on a hit. A read advances only the access
// time, and only on file systems that record it, so recency is otherwise their write time.
const THINLTO = "thinlto";
const THINLTO_MANIFEST = "thinlto.json";
// When the job that saved a line snapshot finished its imports; anything it read is newer.
const GENERATION = "generation.json";

interface ThinLtoEntry {
	file: string;
	digest: string;
	size: number;
	mtimeMs: number;
}
const SHARED_STAGES = new Set(["rust-library", "runtime-object", "runtime-archive"]);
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
	createdAt?: number;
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
						createdAt?: unknown;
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
							createdAt:
								typeof parsed.createdAt === "number" ? parsed.createdAt : undefined,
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

function snapshotDigest(
	entries: ReadonlyArray<Entry>,
	thinLto: ReadonlyArray<ThinLtoEntry> = [],
): string {
	return hash(
		"sha256",
		JSON.stringify([
			...entries
				.map((entry) => [
					entry.manifest,
					...entry.outputs.map((output) => output.digest),
					...(entry.inputActions.length > 0 ? [JSON.stringify(entry.inputActions)] : []),
				])
				.sort((left, right) => (left[0]! < right[0]! ? -1 : 1)),
			...thinLto
				.map((entry) => [entry.file, entry.digest])
				.sort((left, right) => (left[0]! < right[0]! ? -1 : 1)),
		]),
		"hex",
	);
}

/**
 * ThinLTO cache files as `<cache key directory>/<entry>`, most recently used first.
 * `mtimeMs` is the write time, or the last read when `readsTracked`.
 */
function readThinLtoFiles(
	root: string,
	readsTracked: boolean,
): Array<{ file: string; size: number; mtimeMs: number; writtenMs: number }> {
	let directories: Array<string>;
	try {
		directories = readdirSync(path.join(root, THINLTO));
	} catch {
		return [];
	}
	return directories
		.flatMap((directory) => {
			let names: Array<string>;
			try {
				names = readdirSync(path.join(root, THINLTO, directory));
			} catch {
				return [];
			}
			return names
				.filter((name) => name.startsWith("llvmcache-"))
				.flatMap((name) => {
					const file = path.join(directory, name);
					const stats = statSync(path.join(root, THINLTO, file), {
						throwIfNoEntry: false,
					});
					return stats?.isFile() === true
						? [
								{
									file,
									size: stats.size,
									mtimeMs: readsTracked
										? Math.max(stats.mtimeMs, stats.atimeMs)
										: stats.mtimeMs,
									writtenMs: stats.mtimeMs,
								},
							]
						: [];
				});
		})
		.sort((left, right) => right.mtimeMs - left.mtimeMs);
}

/**
 * Whether a read advances a file's access time in `directory`. Linux relatime does when
 * the access time is not after the modification time, which import leaves equal; macOS
 * APFS does not, so there a ThinLTO hit leaves no trace.
 */
function readsAdvanceAccessTime(directory: string): boolean {
	const probe = path.join(directory, `.access-probe-${process.pid}-${randomUUID()}`);
	try {
		writeFileSync(probe, "probe");
		const past = new Date(Date.now() - 60 * 60 * 1000);
		utimesSync(probe, past, past);
		readFileSync(probe);
		return statSync(probe).atimeMs > past.getTime();
	} catch {
		return false;
	} finally {
		rmSync(probe, { force: true });
	}
}

function readThinLtoManifest(directory: string): Array<ThinLtoEntry> {
	try {
		const entries = JSON.parse(
			readFileSync(path.join(directory, THINLTO_MANIFEST), "utf8"),
		) as Array<ThinLtoEntry>;
		return entries.filter(
			(entry) =>
				typeof entry.file === "string" &&
				/^[0-9a-f]+[\\/]llvmcache-[\w-]+$/.test(entry.file) &&
				/^[0-9a-f]{64}$/.test(entry.digest) &&
				Number.isSafeInteger(entry.size) &&
				Number.isFinite(entry.mtimeMs),
		);
	} catch {
		return [];
	}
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
	const thinLto: Array<ThinLtoEntry> = [];
	for (const entry of readThinLtoManifest(directory)) {
		const source = path.join(directory, THINLTO, entry.file);
		if (!validBlob(source, entry.digest, entry.size)) {
			console.warn(`[ci-native-cache] skipped corrupt ThinLTO entry ${entry.file}`);
			continue;
		}
		const destination = path.join(root, THINLTO, entry.file);
		copyAtomically(source, destination);
		const lastUse = new Date(entry.mtimeMs);
		utimesSync(destination, lastUse, lastUse);
		thinLto.push(entry);
	}
	const bytes = [...imported, ...thinLto.map((entry) => ({ bytes: entry.size }))].reduce(
		(total, entry) => total + entry.bytes,
		0,
	);
	console.log(
		`[ci-native-cache] imported ${imported.length} actions and ${thinLto.length} ThinLTO entries (${mebibytes(bytes)}) from the ${part === "shared" ? "shared" : "job"} snapshot into ${root}`,
	);
	appendGitHubFile(
		process.env.GITHUB_ENV,
		`${part === "shared" ? "MALIGATOR_NATIVE_SHARED_RESTORED" : "MALIGATOR_NATIVE_CACHE_RESTORED"}=${imported.length + thinLto.length === 0 ? "" : snapshotDigest(imported, thinLto)}`,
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
	 * then drops what the job left unread: older actions, which belong to
	 * earlier compiler, runtime and fixture revisions, and ThinLTO entries no link read
	 * where the file system records reads. A failed or cancelled job read only part of
	 * its work, so its snapshot keeps them for the next run.
	 */
	complete?: boolean;
}

/**
 * Snapshot what this job used first: the actions it read since `usedSinceMs`, then the
 * objects in those archives. ThinLTO entries in a line precede older actions.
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
	const breakdown = { used: 0, members: 0, older: 0, thinLto: 0 };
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
	const thinLto: Array<ThinLtoEntry> = [];
	const thinLtoReuse = { read: 0, written: 0 };
	if (part === "line") {
		const thinLtoDirectory = path.join(root, THINLTO);
		const readsTracked =
			existsSync(thinLtoDirectory) && readsAdvanceAccessTime(thinLtoDirectory);
		const thinLtoFiles = readThinLtoFiles(root, readsTracked);
		// Restoring the product binary bypasses the linker. The next runtime edit
		// can still use the ThinLTO objects carried from the build that linked it.
		const restoredProductBinary =
			usedSinceMs !== undefined &&
			exported.some(
				(entry) =>
					entry.stageName === "product-cli-binary" &&
					used(entry.mtimeMs) &&
					entry.createdAt !== undefined &&
					entry.createdAt < usedSinceMs,
			);
		const thinLtoCutoff =
			complete && readsTracked && usedSinceMs !== undefined && !restoredProductBinary
				? usedSinceMs
				: (thinLtoFiles[0]?.mtimeMs ?? 0) - RETENTION_MS;
		for (const file of thinLtoFiles) {
			if (usedSinceMs !== undefined && file.mtimeMs >= usedSinceMs)
				thinLtoReuse[file.writtenMs >= usedSinceMs ? "written" : "read"] += file.size;
			if (file.mtimeMs < thinLtoCutoff || bytes + file.size > maxBytes) continue;
			const source = path.join(root, THINLTO, file.file);
			const destination = path.join(directory, THINLTO, file.file);
			copyAtomically(source, destination);
			const lastUse = new Date(file.mtimeMs);
			utimesSync(destination, lastUse, lastUse);
			thinLto.push({
				file: file.file,
				size: file.size,
				mtimeMs: file.mtimeMs,
				digest: hash("sha256", readFileSync(destination), "hex"),
			});
			bytes += file.size;
			breakdown.thinLto += file.size;
		}
		if (thinLto.length > 0) {
			mkdirSync(directory, { recursive: true });
			writeFileSync(path.join(directory, THINLTO_MANIFEST), JSON.stringify(thinLto));
		}
	}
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
	const digest =
		exported.length + thinLto.length === 0 ? "" : snapshotDigest(exported, thinLto);
	console.log(
		`[ci-native-cache] exported ${exported.length} actions and ${thinLto.length} ThinLTO entries (${mebibytes(bytes)} of ${mebibytes(maxBytes)}) to the ${part === "shared" ? "shared" : "job"} snapshot ${directory}${digest === "" ? "" : ` · ${digest}`}`,
	);
	console.log(
		`[ci-native-cache] actions this job read ${mebibytes(breakdown.used)}, archive members ${mebibytes(breakdown.members)}, older actions ${mebibytes(breakdown.older)}, ThinLTO ${mebibytes(breakdown.thinLto)}${part === "line" ? `, left to the shared snapshot ${mebibytes(leftBytes)}` : ""}${complete ? "" : " (the job did not complete, so older entries stay)"}`,
	);
	console.log(
		`[ci-native-cache] actions by stage: ${
			STAGES.filter((stage) => stageBytes.has(stage))
				.map((stage) => `${stage} ${mebibytes(stageBytes.get(stage)!)}`)
				.join(", ") || "none"
		}${part === "line" ? `; ThinLTO this job read ${mebibytes(thinLtoReuse.read)}, wrote ${mebibytes(thinLtoReuse.written)}` : ""}`,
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

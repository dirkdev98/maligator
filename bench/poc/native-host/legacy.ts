import { createHash } from "node:crypto";
import {
	copyFileSync,
	cpSync,
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import * as path from "node:path";
import { runCommand, withOutputTails } from "../controls/command.ts";
import { legacyRevision } from "../controls/legacy-tree.ts";
import { repositoryRoot } from "../manifest.ts";

/**
 * Native executables of benchmark entries, built once by the legacy compiler (the
 * pinned external native host) and reused across runs. A legacy production build
 * takes minutes, so each binary is keyed by the legacy revision, the build flags and
 * the bytes of every source it compiles, and is rebuilt only when one of them changes.
 *
 * The legacy compiler sees a private project that mirrors the repository layout of
 * the entry and its relative imports, so the entry imports the PoC sources with the
 * same specifiers on both hosts and nothing outside that project reaches the build.
 * Every build starts from an empty legacy cache, as the clean legacy-build control
 * does, so its time includes the runtime and Rust archives its program selects and
 * does not depend on which benchmark happened to build first.
 */

export const nativeHostRoot = path.join(repositoryRoot, ".cache", "poc", "native-host");
const buildsRoot = path.join(nativeHostRoot, "legacy");

const buildEnvironment = {
	MALIGATOR_CACHE_MAINTENANCE: "off",
	NODE_DISABLE_COMPILE_CACHE: "1",
	// The legacy release linked its macOS CLI for this minimum OS.
	MACOSX_DEPLOYMENT_TARGET: "15.0",
};
const buildFlags = ["--production", "--verbose"];

export interface SourceFile {
	/** Repository-relative path. */
	readonly path: string;
	readonly sha256: string;
}

export interface LegacyBuild {
	readonly argv: ReadonlyArray<string>;
	readonly env: Readonly<Record<string, string>>;
	readonly status: number | null;
	readonly wallMs: number;
	readonly userS?: number;
	readonly sysS?: number;
	readonly maxResidentBytes?: number;
	/** Stage, cache and size lines of the legacy CLI's verbose report. */
	readonly report: ReadonlyArray<string>;
	readonly runtimeCache: "hit" | "miss" | "unknown";
	readonly stderrTail: string;
}

export interface LegacyBinary {
	readonly name: string;
	readonly entry: string;
	readonly legacyRevision: string;
	readonly key: string;
	readonly sources: ReadonlyArray<SourceFile>;
	/** Absent when the build failed; `build` then holds the failure. */
	readonly executable?: {
		readonly path: string;
		readonly bytes: number;
		readonly sha256: string;
		readonly textSectionBytes?: number;
		readonly textSegmentBytes?: number;
		readonly dataSegmentBytes?: number;
		readonly linkeditSegmentBytes?: number;
	};
	readonly build: LegacyBuild;
	/** Whether this run reused a binary built by an earlier run. */
	readonly reused: boolean;
}

const sha256 = (bytes: Uint8Array | string) =>
	createHash("sha256").update(bytes).digest("hex");

const relativeImport = /(?:import|export)\s[^"']*?from\s+["'](\.{1,2}\/[^"']+)["']/g;

/** The entry and every file it reaches through relative imports, as repository paths. */
function sourceClosure(entry: string): Array<SourceFile> {
	const seen = new Map<string, string>();
	const pending = [path.resolve(repositoryRoot, entry)];
	while (pending.length > 0) {
		const file = pending.pop()!;
		const relative = path.relative(repositoryRoot, file);
		if (seen.has(relative)) continue;
		const text = readFileSync(file, "utf8");
		seen.set(relative, sha256(text));
		for (const match of text.matchAll(relativeImport))
			pending.push(path.resolve(path.dirname(file), match[1]!));
	}
	return [...seen]
		.map(([file, digest]) => ({ path: file, sha256: digest }))
		.sort((left, right) => (left.path < right.path ? -1 : 1));
}

function timeField(stderr: string, pattern: RegExp): number | undefined {
	const match = pattern.exec(stderr);
	return match ? Number(match[1]) : undefined;
}

const reportLine =
	/^(\[\+[^\]]+\] .*|\s+(Native phase|Compiler phase|Frontend|Runtime cache|Rust cache|Binary cache|Translation units|Generated C bytes|Functions|Instructions|Native compile jobs|Module parses).*|Built .*)$/;

function inspect(file: string) {
	const segments = runCommand("size", ["/usr/bin/size", "-m", file]).stdout;
	const segment = (name: string) => {
		const match = new RegExp(`^Segment ${name}: (\\d+)`, "m").exec(segments);
		return match ? Number(match[1]) : undefined;
	};
	const text = /Section __text: (\d+)/.exec(segments);
	return {
		bytes: statSync(file).size,
		sha256: sha256(readFileSync(file)),
		...(text ? { textSectionBytes: Number(text[1]) } : {}),
		textSegmentBytes: segment("__TEXT"),
		dataSegmentBytes: segment("__DATA"),
		linkeditSegmentBytes: segment("__LINKEDIT"),
	};
}

/**
 * Returns the legacy production build of `entry` (repository-relative), building it
 * when no binary for the same sources, flags and legacy revision exists. A failed
 * build is recorded and returned too, so the caller reports the first failure.
 */
export function legacyBinary(name: string, entry: string, tree: string): LegacyBinary {
	const sources = sourceClosure(entry);
	const key = sha256(
		JSON.stringify({ schema: 1, legacyRevision, buildFlags, buildEnvironment, sources }),
	).slice(0, 16);
	const directory = path.join(buildsRoot, `${name}-${key}`);
	const recordFile = path.join(directory, "binary.json");
	if (existsSync(recordFile)) {
		const recorded = JSON.parse(readFileSync(recordFile, "utf8")) as LegacyBinary;
		const executable = recorded.executable;
		if (
			executable &&
			existsSync(executable.path) &&
			sha256(readFileSync(executable.path)) === executable.sha256
		)
			return { ...recorded, reused: true };
	}

	rmSync(directory, { recursive: true, force: true });
	const project = path.join(directory, "project");
	mkdirSync(project, { recursive: true });
	writeFileSync(path.join(project, "package.json"), '{ "type": "module" }\n');
	for (const source of sources) {
		const target = path.join(project, source.path);
		mkdirSync(path.dirname(target), { recursive: true });
		cpSync(path.join(repositoryRoot, source.path), target);
	}
	const tmp = path.join(directory, "tmp");
	mkdirSync(tmp, { recursive: true });
	const cache = path.join(directory, "cache");
	const env = { ...buildEnvironment, MALIGATOR_CACHE_DIR: cache, TMPDIR: tmp };
	const record = runCommand(
		`legacy build ${name}`,
		[
			"/usr/bin/time",
			"-l",
			"/usr/bin/nice",
			"-n",
			"15",
			process.execPath,
			path.join(tree, "src", "index.ts"),
			"build",
			entry,
			...buildFlags,
			"--name",
			name,
		],
		{ cwd: project, env, keepOutput: 256 * 1024 * 1024 },
	);
	const report = [
		...new Set(record.stderr.split("\n").filter((line) => reportLine.test(line))),
	];
	const runtimeLine = report.find((line) => line.trim().startsWith("Runtime cache:"));
	const build: LegacyBuild = {
		argv: record.argv,
		env,
		status: record.status,
		wallMs: record.wallMs,
		...optional("userS", timeField(record.stderr, /([\d.]+) user/m)),
		...optional("sysS", timeField(record.stderr, /([\d.]+) sys/m)),
		...optional(
			"maxResidentBytes",
			timeField(record.stderr, /^\s*(\d+)\s+maximum resident set size/m),
		),
		report,
		runtimeCache: runtimeLine?.includes("hit")
			? "hit"
			: runtimeLine?.includes("miss")
				? "miss"
				: "unknown",
		// Compiler warnings fill most of stderr; a failure's first error is near the end.
		stderrTail: withOutputTails(record, 16 * 1024).stderr,
	};
	const reported = record.stdout.trim().split("\n").at(-1);
	const built = reported === undefined ? undefined : path.resolve(project, reported);
	let executable: LegacyBinary["executable"];
	if (
		record.status === 0 &&
		built !== undefined &&
		statSync(built, { throwIfNoEntry: false })?.isFile() === true
	) {
		// The binary moves out of the project so the build's own output can be dropped.
		const kept = path.join(directory, name);
		copyFileSync(built, kept);
		executable = { path: kept, ...inspect(kept) };
		rmSync(path.join(project, ".cache"), { recursive: true, force: true });
	}
	rmSync(tmp, { recursive: true, force: true });
	rmSync(cache, { recursive: true, force: true });
	const binary: LegacyBinary = {
		name,
		entry,
		legacyRevision,
		key,
		sources,
		...(executable ? { executable } : {}),
		build,
		reused: false,
	};
	writeFileSync(recordFile, `${JSON.stringify(binary, null, "\t")}\n`);
	return binary;
}

function optional<K extends string>(
	key: K,
	value: number | undefined,
): Partial<Record<K, number>> {
	return value === undefined ? {} : ({ [key]: value } as Record<K, number>);
}

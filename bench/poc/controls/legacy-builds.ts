/**
 * Legacy compiler controls: clean, single-slot, cache-disabled builds of the two-function
 * fixture and of the legacy product CLI, with Node as the output oracle.
 *
 * Clean and cache-disabled means a new, empty `MALIGATOR_CACHE_DIR`, project and TMPDIR
 * per build, Node's module compile cache off and cache maintenance off, so every runtime
 * object, Rust archive, frontend image and link is produced inside the timed command.
 * Single-slot means one compiler worker, one native build job, one Cargo job, one libuv
 * thread and, for production, `--compile-concurrency 1`.
 *
 *   node bench/poc/controls/legacy-builds.ts [--targets=fixture-development,fixture-production,cli]
 *     [--repeat=N] [--tree=<legacy export>] [--keep]
 */
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import * as path from "node:path";
import { captureRunManifest, repositoryRoot, writeResult } from "../manifest.ts";
import {
	integerFlag,
	runCommand,
	selectionFlag,
	withOutputTails,
	type CommandRecord,
} from "./command.ts";
import { legacyRevision, legacyTreeFlag } from "./legacy-tree.ts";

const targets = selectionFlag("targets", [
	"fixture-development",
	"fixture-production",
	"cli",
] as const);
const repeat = integerFlag("repeat", 1);
const keep = process.argv.includes("--keep");
const tree = legacyTreeFlag();
const fixture = path.join(repositoryRoot, "bench", "poc", "fixtures", "two-function");
const scratch = path.join(repositoryRoot, ".cache", "poc", "legacy", "builds");
// Compiler warnings fill most of stderr; the parsed report lines keep what matters.
const committedOutput = 16 * 1024;
const oracleInputs = ["7", "0", "-3", "2.5", "x", "9007199254740993"];

const singleSlot = {
	MALIGATOR_WORKERS: "1",
	MAL_BUILD_JOBS: "1",
	CARGO_BUILD_JOBS: "1",
	UV_THREADPOOL_SIZE: "1",
	MALIGATOR_CACHE_MAINTENANCE: "off",
	NODE_DISABLE_COMPILE_CACHE: "1",
	// The legacy release linked its macOS CLI for this minimum OS.
	MACOSX_DEPLOYMENT_TARGET: "15.0",
};

/**
 * Fields of `/usr/bin/time -l`. CPU times and peak RSS cover the build and every child it
 * waited for; instruction and cycle counts cover only the timed Node process.
 */
function timeReport(stderr: string) {
	const number = (pattern: RegExp) => {
		const match = pattern.exec(stderr);
		return match ? Number(match[1]) : undefined;
	};
	return {
		realS: number(/^\s*([\d.]+) real/m),
		userS: number(/([\d.]+) user/m),
		sysS: number(/([\d.]+) sys/m),
		maxResidentBytes: number(/^\s*(\d+)\s+maximum resident set size/m),
		instructionsRetired: number(/^\s*(\d+)\s+instructions retired/m),
		cyclesElapsed: number(/^\s*(\d+)\s+cycles elapsed/m),
		peakFootprintBytes: number(/^\s*(\d+)\s+peak memory footprint/m),
	};
}

function inspectExecutable(file: string) {
	const bytes = readFileSync(file);
	const segments = runCommand("size", ["/usr/bin/size", "-m", file]).stdout;
	const segment = (name: string) => {
		const match = new RegExp(`^Segment ${name}: (\\d+)`, "m").exec(segments);
		return match ? Number(match[1]) : undefined;
	};
	const text = /Section __text: (\d+)/.exec(segments);
	const signature = runCommand("codesign", ["/usr/bin/codesign", "-v", "--strict", file]);
	return {
		bytes: statSync(file).size,
		sha256: createHash("sha256").update(bytes).digest("hex"),
		textSegmentBytes: segment("__TEXT"),
		dataSegmentBytes: segment("__DATA"),
		linkeditSegmentBytes: segment("__LINKEDIT"),
		textSectionBytes: text ? Number(text[1]) : undefined,
		signatureValid: signature.status === 0,
		signatureCheck: signature.stderr.trim(),
	};
}

function directoryBytes(directory: string): number | undefined {
	const record = runCommand("du", ["/usr/bin/du", "-sk", directory]);
	const kib = Number(record.stdout.split("\t")[0]);
	return Number.isFinite(kib) ? kib * 1024 : undefined;
}

function oracle(project: string, executable: string) {
	return oracleInputs.map((input) => {
		const expected = runCommand(
			`node main.js ${input}`,
			[process.execPath, "main.js", input],
			{ cwd: project },
		);
		const actual = runCommand(`executable ${input}`, [executable, input], {
			cwd: project,
		});
		return {
			input,
			expected: { status: expected.status, stdout: expected.stdout },
			actual: {
				status: actual.status,
				stdout: actual.stdout,
				stderr: actual.stderr.slice(0, 2000),
			},
			matches: expected.status === actual.status && expected.stdout === actual.stdout,
		};
	});
}

// The legacy CLI's stage, cache and size lines; compiler warnings make up the rest of stderr.
const reportLine =
	/^(\[\+[^\]]+\] .*|\s+(Native phase|Compiler phase|Frontend|Runtime cache|Rust cache|Binary cache|Toolchain cache|Translation units|Generated C bytes|Functions|Instructions|Native compile jobs|Module parses|Development fragments|Target|C compiler|Rust compiler|Profile|Built|product CLI).*|Built .*|\[poc .*)$/;

function reportLines(record: CommandRecord): Array<string> {
	return [...new Set(record.stderr.split("\n").filter((line) => reportLine.test(line)))];
}

function cacheEvents(record: CommandRecord) {
	const text = `${record.stdout}\n${record.stderr}`;
	return {
		hits: (text.match(/cache hit/g) ?? []).length,
		misses: (text.match(/cache miss/g) ?? []).length,
	};
}

/** Splits `[poc <ms> ms] <message>` progress into stage start offsets. */
function progressStages(stderr: string) {
	return [...stderr.matchAll(/^\[poc (\d+) ms\] (.*)$/gm)].map((match) => ({
		atMs: Number(match[1]),
		message: match[2]!,
	}));
}

function buildFixture(mode: "development" | "production", root: string) {
	const project = path.join(root, "project");
	cpSync(fixture, project, { recursive: true });
	const env = {
		...singleSlot,
		MALIGATOR_CACHE_DIR: path.join(root, "cache"),
		TMPDIR: path.join(root, "tmp"),
	};
	mkdirSync(env.TMPDIR, { recursive: true });
	const record = runCommand(
		`legacy build ${mode}`,
		[
			"/usr/bin/time",
			"-l",
			"/usr/bin/nice",
			"-n",
			"15",
			process.execPath,
			path.join(tree, "src", "index.ts"),
			"build",
			"main.js",
			"--verbose",
			...(mode === "production" ? ["--production", "--compile-concurrency", "1"] : []),
		],
		{ cwd: project, env, keepOutput: 256 * 1024 * 1024 },
	);
	const reported = record.stdout.trim().split("\n").at(-1);
	const executable = reported === undefined ? undefined : path.resolve(project, reported);
	const exists =
		executable !== undefined &&
		statSync(executable, { throwIfNoEntry: false })?.isFile() === true;
	return {
		target: `fixture-${mode}`,
		command: withOutputTails(record, committedOutput),
		time: timeReport(record.stderr),
		report: reportLines(record),
		cache: cacheEvents(record),
		cacheBytes: directoryBytes(env.MALIGATOR_CACHE_DIR),
		projectCacheBytes: directoryBytes(path.join(project, ".cache")),
		executable: exists
			? { path: path.relative(root, executable), ...inspectExecutable(executable) }
			: undefined,
		oracle: exists ? oracle(project, executable) : undefined,
	};
}

function buildCli(root: string) {
	const out = path.join(root, "out");
	const env = {
		...singleSlot,
		MALIGATOR_CACHE_DIR: path.join(root, "cache"),
		TMPDIR: path.join(root, "tmp"),
	};
	mkdirSync(env.TMPDIR, { recursive: true });
	const record = runCommand(
		"legacy product CLI",
		[
			"/usr/bin/time",
			"-l",
			"/usr/bin/nice",
			"-n",
			"15",
			process.execPath,
			"--max-old-space-size=8192",
			path.join(import.meta.dirname, "legacy-product-cli.ts"),
			`--tree=${tree}`,
			`--out=${out}`,
		],
		{ env, keepOutput: 256 * 1024 * 1024 },
	);
	const executable = record.stdout.trim().split("\n").at(-1);
	const exists =
		executable !== undefined &&
		statSync(executable, { throwIfNoEntry: false })?.isFile() === true;
	const version = exists
		? runCommand("maligator --version", [executable, "--version"], { cwd: root })
		: undefined;
	const expectedVersion = (
		JSON.parse(readFileSync(path.join(tree, "package.json"), "utf8")) as {
			version: string;
		}
	).version;
	return {
		target: "cli",
		command: withOutputTails(record, committedOutput),
		time: timeReport(record.stderr),
		report: reportLines(record),
		stages: progressStages(record.stderr),
		cache: cacheEvents(record),
		cacheBytes: directoryBytes(env.MALIGATOR_CACHE_DIR),
		outBytes: directoryBytes(out),
		executable: exists
			? { path: path.relative(root, executable), ...inspectExecutable(executable) }
			: undefined,
		smoke: version && {
			status: version.status,
			stdout: version.stdout.trim(),
			matches: version.status === 0 && version.stdout.includes(expectedVersion),
			expectedVersion,
		},
	};
}

function toolIdentity() {
	const first = (record: CommandRecord) =>
		record.stdout.split("\n")[0]?.trim() || record.stderr.split("\n")[0]?.trim();
	return {
		legacyRevision,
		clang: first(runCommand("clang", ["/usr/bin/xcrun", "clang", "--version"])),
		// rustup resolves the toolchain pinned by the legacy runtime's rust-toolchain.toml here.
		rustc: first(
			runCommand("rustc", ["rustc", "--version"], {
				cwd: path.join(tree, "runtime", "rust"),
			}),
		),
		cargo: first(
			runCommand("cargo", ["cargo", "--version"], {
				cwd: path.join(tree, "runtime", "rust"),
			}),
		),
		environment: singleSlot,
	};
}

const identity = toolIdentity();
let failures = 0;
for (let round = 0; round < repeat; round++) {
	for (const target of targets) {
		const manifest = captureRunManifest(`legacy-build-${target}`, {
			round,
			repeat,
			...identity,
		});
		const root = path.join(
			scratch,
			`${target}-${manifest.startedAt.replaceAll(":", "-")}`,
		);
		mkdirSync(root, { recursive: true });
		try {
			const result =
				target === "cli"
					? buildCli(root)
					: buildFixture(
							target === "fixture-production" ? "production" : "development",
							root,
						);
			const passed =
				result.command.status === 0 &&
				result.executable !== undefined &&
				("oracle" in result
					? (result.oracle?.every((row) => row.matches) ?? false)
					: (result.smoke?.matches ?? false));
			if (!passed) failures++;
			writeResult(manifest, {
				...result,
				passed,
				scratch: keep ? path.relative(repositoryRoot, root) : undefined,
			});
			process.stdout.write(
				`${target}: exit ${String(result.command.status)}, ${(result.command.wallMs / 1000).toFixed(1)} s wall, ` +
					`${result.executable?.bytes ?? "no"} executable bytes, passed ${String(passed)}\n`,
			);
		} finally {
			if (!keep) rmSync(root, { recursive: true, force: true });
		}
	}
}
process.exitCode = failures === 0 ? 0 : 1;

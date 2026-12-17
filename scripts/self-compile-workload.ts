import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	copyFileSync,
	cpSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
	dominantFunction,
	independentFunctions,
} from "../bench/core-primary-workloads/generate.mts";
import { resolveBuildConfig } from "../src/build-config.ts";
import { pinnedClangProfile } from "../src/clang-profile-pins.ts";
import { stripCompactTypes } from "../src/compiler/frontend/compact-type-strip.ts";
import type { ProgramProfileRequest } from "../src/native-profile.ts";
import { parseMacPowerActivity } from "./agent-environment.ts";
import { cleanTestEnvironment } from "./test-environment.ts";

export const SELF_COMPILE_CONFIG = resolveBuildConfig({
	engine: { eval: false, realms: false, regexp: true, intl: { enabled: false } },
});

/**
 * The self-compile program's pinned clang profile, downloaded on first use. Benchmarks
 * build the program for production with it, as the release CLI builds with its own,
 * and never train first: a measurement then depends only on the checked-out revision.
 * A checkout from before the first profiled release pins none.
 */
export function selfCompileProfile(
	repositoryRoot = path.resolve(import.meta.dirname, ".."),
): ProgramProfileRequest | undefined {
	const profile = pinnedClangProfile(repositoryRoot, "self-compile");
	return profile === undefined ? undefined : { kind: "use", path: profile };
}

export function digestSelfCompileOutput(
	directory: string,
	normalizePaths: ReadonlyArray<string> = [],
): string {
	const digest = createHash("sha256");
	for (const name of readdirSync(directory).sort()) {
		if (name === "self-compile.malw") continue;
		digest.update(name);
		let source = readFileSync(path.join(directory, name), "utf8");
		for (const normalizePath of normalizePaths) {
			if (normalizePath.length > 0) {
				source = source.split(normalizePath).join("<self-compile-source>");
			}
		}
		digest.update(source);
	}
	return digest.digest("hex");
}

function sha256(value: string | Buffer): string {
	return createHash("sha256").update(value).digest("hex");
}

export function digestSelfCompileArtifacts(
	directory: string,
	stdout: string,
	stderr: string,
	paths: ReadonlyArray<readonly [string, string]>,
	requireEvidence = false,
) {
	const files = readdirSync(directory)
		.filter((file) => file.endsWith(".c"))
		.sort();
	const { optimizer, unitOrder, decisions } = JSON.parse(stdout) as {
		optimizer?: unknown;
		unitOrder?: Array<string>;
		decisions?: string;
	};
	const units = unitOrder ?? files;
	if (
		(requireEvidence &&
			(unitOrder === undefined || !/^[0-9a-f]{64}$/.test(decisions ?? ""))) ||
		!Array.isArray(units) ||
		!isDeepStrictEqual([...units].sort(), files)
	)
		throw new Error(`missing or invalid compiler evidence for ${directory}`);
	if (units.length === 0) throw new Error(`no C units in ${directory}`);
	const wire = readFileSync(path.join(directory, "self-compile.malw"));
	if (optimizer === null || typeof optimizer !== "object" || Array.isArray(optimizer))
		throw new Error(`missing optimizer report for ${directory}`);
	const diagnostics = paths
		.reduce((text, [from, to]) => text.replaceAll(from, to), stderr)
		.split(/\r?\n/)
		.filter((line) => !line.startsWith("[gc-stats] "))
		.join("\n")
		.trimEnd();
	return {
		cUnits: sha256(
			JSON.stringify(
				units.map((file) => [file, sha256(readFileSync(path.join(directory, file)))]),
			),
		),
		wire: sha256(wire),
		diagnostics: sha256(diagnostics),
		optimizationDecisions: sha256(
			JSON.stringify(
				decisions === undefined ? optimizer : { optimizer, decisions },
				(key, value: unknown) =>
					/(?:Ms|Ns)$/.test(key) && typeof value === "number" ? undefined : value,
			),
		),
	};
}

export function selfCompileEnvironment(): NodeJS.ProcessEnv {
	// Record exactly what is passed to the compiler without inheriting session credentials.
	const inherited = Object.fromEntries(
		["PATH", "HOME", "TMPDIR", "TMP", "TEMP"].flatMap((key) => {
			const value = process.env[key];
			return value === undefined ? [] : [[key, value]];
		}),
	);
	return cleanTestEnvironment(
		{ LC_ALL: "C", MAL_CORE_INSTRUMENTATION: "off" },
		inherited,
	);
}

function optionalCommand(executable: string, args: Array<string>): string | null {
	const result = spawnSync(executable, args, {
		encoding: "utf8",
		timeout: 5000,
		env: { ...process.env, LC_ALL: "C" },
	});
	return result.status === 0 ? result.stdout.trim() : null;
}

function optionalText(file: string): string | null {
	try {
		return readFileSync(file, "utf8").trim();
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code !== "ENOENT" && code !== "EACCES") throw error;
		return null;
	}
}

export function selfCompileHost() {
	const mac = process.platform === "darwin";
	const macHardware = mac
		? optionalCommand("/usr/sbin/sysctl", [
				"-n",
				"hw.model",
				"machdep.cpu.brand_string",
				"hw.physicalcpu",
			])?.split("\n")
		: undefined;
	const cpuTopology = mac ? null : optionalCommand("lscpu", ["-p=socket,core"]);
	const power = mac ? optionalCommand("/usr/bin/pmset", ["-g", "batt"]) : null;
	const cgroupPath = mac
		? undefined
		: optionalText("/proc/self/cgroup")?.match(/^0::(.*)$/m)?.[1];
	const cgroupLimits: Array<{
		group: string;
		cpuMax: string | null;
		memoryMax: string | null;
	}> = [];
	if (cgroupPath !== undefined) {
		const mount = "/sys/fs/cgroup";
		for (
			let group = path.resolve("/", cgroupPath.slice(1));
			;
			group = path.dirname(group)
		) {
			const cpuMax = optionalText(path.join(mount, group, "cpu.max"));
			const memoryMax = optionalText(path.join(mount, group, "memory.max"));
			if (cpuMax !== null || memoryMax !== null)
				cgroupLimits.push({ group, cpuMax, memoryMax });
			if (group === "/") break;
		}
	}
	return {
		hardware: {
			model:
				macHardware?.[0] ??
				(mac ? null : optionalText("/sys/devices/virtual/dmi/id/product_name")),
			cpu: macHardware?.[1] ?? os.cpus()[0]?.model ?? null,
			physicalCores: mac
				? Number(macHardware?.[2]) || null
				: cpuTopology === null
					? null
					: new Set(cpuTopology.split("\n").filter((line) => /^\d+,\d+$/.test(line)))
							.size || null,
			logicalCores: os.cpus().length,
			memoryBytes: os.totalmem(),
		},
		os: {
			platform: process.platform,
			arch: process.arch,
			release: os.release(),
			version: os.version(),
		},
		power: power === null ? { source: "unknown" } : parseMacPowerActivity(power),
		limits: {
			affinity: mac
				? { policy: "unenforced" }
				: {
						policy: "inherited",
						cpus:
							optionalText("/proc/self/status")?.match(
								/^Cpus_allowed_list:\s+(.*)$/m,
							)?.[1] ?? null,
					},
			cpuQuota: mac ? { policy: "unenforced" } : { policy: "inherited" },
			memoryCeiling: {
				policy: "inherited",
				addressSpaceKiB: optionalCommand("/bin/sh", ["-c", "ulimit -v"]),
			},
			cgroupLimits,
		},
	};
}

/** Static counts of root publication and runtime work spelled in emitted C. */
export interface EmittedCSummary {
	readonly codeUnits: number;
	readonly rootPublicationStores: number;
	readonly rootClears: number;
	readonly rootMasks: number;
	readonly wideRootMasks: number;
	readonly undefinedRegisterStores: number;
	readonly throwChecks: number;
	readonly runtimeCallSites: number;
}

const EMITTED_C_PATTERNS = {
	rootPublicationStores: /__gc_slots\[\d+\] = r\d+;/g,
	rootClears: /__gc_slots\[\d+\] = MAL_VALUE_UNDEFINED;/g,
	rootMasks: /\bMAL_ROOT_MASK(?:_ROW)?\(/g,
	wideRootMasks: /\bMAL_ROOT_MASK_ROW\(/g,
	// Entry zeroing and CREATE_UNDEFINED share this spelling.
	undefinedRegisterStores: /^ {4}r\d+ = MAL_VALUE_UNDEFINED;$/gm,
	// Older emitters spell the completion test inline.
	throwChecks: /MAL_THREW\(\)|vm->completion\.kind == MAL_COMPLETION_THROW/g,
	runtimeCallSites: /\bmal_[a-z0-9_]+\(/g,
} as const;

export function summarizeEmittedC(directory: string): EmittedCSummary {
	const counts = Object.fromEntries(
		Object.keys(EMITTED_C_PATTERNS).map((name) => [name, 0]),
	) as Record<keyof typeof EMITTED_C_PATTERNS, number>;
	let codeUnits = 0;
	for (const name of readdirSync(directory).sort()) {
		if (!name.endsWith(".c")) continue;
		const source = readFileSync(path.join(directory, name), "utf8");
		codeUnits += source.length;
		for (const [key, pattern] of Object.entries(EMITTED_C_PATTERNS))
			counts[key as keyof typeof EMITTED_C_PATTERNS] +=
				source.match(pattern)?.length ?? 0;
	}
	return { codeUnits, ...counts };
}

function copyStrippedTree(source: string, destination: string): void {
	mkdirSync(destination, { recursive: true });
	for (const entry of readdirSync(source, { withFileTypes: true })) {
		const from = path.join(source, entry.name);
		const to = path.join(destination, entry.name);
		if (entry.isDirectory()) {
			copyStrippedTree(from, to);
		} else if (/\.(?:ts|mts|cts)$/.test(entry.name)) {
			writeFileSync(to, stripCompactTypes(readFileSync(from, "utf8"), from));
		} else if (entry.isFile()) {
			copyFileSync(from, to);
		}
	}
}

export function prepareSelfCompileSource(
	root: string,
	sourceRoot = path.resolve("."),
): string {
	mkdirSync(root, { recursive: true });
	writeFileSync(path.join(root, "package.json"), '{"type":"module"}\n');
	copyStrippedTree(path.join(sourceRoot, "src"), path.join(root, "src"));
	mkdirSync(path.join(root, "bench"), { recursive: true });
	const fixture = path.join(sourceRoot, "bench/self-compile.mts");
	writeFileSync(
		path.join(root, "bench/self-compile.mts"),
		stripCompactTypes(readFileSync(fixture, "utf8"), fixture),
	);
	symlinkSync(
		path.join(sourceRoot, "node_modules"),
		path.join(root, "node_modules"),
		"dir",
	);
	return path.join(root, "bench/self-compile.mts");
}

export const SELF_COMPILE_WORKLOADS = {
	tiny: "cases/tiny.mjs",
	"many-independent": "cases/many-independent.mjs",
	"one-dominant": "cases/one-dominant.mjs",
	"closure-heavy": "cases/closure-heavy.mjs",
	"self-compile": "bench/self-compile.mts",
} as const;

export type SelfCompileWorkload = keyof typeof SELF_COMPILE_WORKLOADS;

interface FrozenSelfCompileInput {
	readonly schema: 1;
	readonly root: string;
	readonly sourceRevision: string;
	readonly entries: typeof SELF_COMPILE_WORKLOADS;
	readonly digests: {
		readonly source: string;
		readonly dependencies: string;
		readonly generated: string;
	};
}

function digestTree(directory: string): string {
	const files = new Array<readonly [string, string]>();
	const visit = (relative: string): void => {
		const absolute = path.join(directory, relative);
		const stat = lstatSync(absolute);
		if (stat.isDirectory()) {
			for (const name of readdirSync(absolute).sort()) visit(path.join(relative, name));
		} else if (stat.isFile()) {
			files.push([relative, sha256(readFileSync(absolute))]);
		} else {
			throw new Error(`frozen self-compile input contains a non-file: ${absolute}`);
		}
	};
	visit("");
	return sha256(JSON.stringify(files));
}

function frozenInputDigests(directory: string): FrozenSelfCompileInput["digests"] {
	return {
		source: digestTree(path.join(directory, "original")),
		dependencies: digestTree(path.join(directory, "program/node_modules")),
		generated: sha256(
			JSON.stringify(
				readdirSync(path.join(directory, "program"))
					.sort()
					.filter((name) => name !== "node_modules")
					.map((name) => [name, digestTree(path.join(directory, "program", name))]),
			),
		),
	};
}

function freezeDependencies(sourceRoot: string, destination: string): void {
	const lockfile = readFileSync(path.join(sourceRoot, "package-lock.json"));
	const { packages = {} } = JSON.parse(lockfile.toString("utf8")) as {
		packages?: Record<string, { dev?: boolean; optional?: boolean; version?: string }>;
	};
	mkdirSync(destination, { recursive: true });
	writeFileSync(path.join(destination, ".frozen-package-lock.json"), lockfile);
	for (const [location, entry] of Object.entries(packages)) {
		if (!location.startsWith("node_modules/") || entry.dev === true) continue;
		if (location.split("/").includes(".."))
			throw new Error(`invalid dependency location: ${location}`);
		const installed = path.join(sourceRoot, location);
		const present = lstatSync(installed, { throwIfNoEntry: false });
		if (present === undefined && entry.optional === true) continue;
		const { version } = JSON.parse(
			readFileSync(path.join(installed, "package.json"), "utf8"),
		) as { version?: string };
		if (version !== entry.version)
			throw new Error(`installed dependency differs from the lockfile: ${location}`);
		const frozen = path.join(path.dirname(destination), location);
		cpSync(installed, frozen, {
			recursive: true,
			dereference: true,
			filter: (file) => file === installed || path.basename(file) !== "node_modules",
		});
	}
}

export function freezeSelfCompileInput(
	destination: string,
	sourceRoot: string,
	sourceRevision: string,
): FrozenSelfCompileInput {
	const parent = path.dirname(destination);
	mkdirSync(parent, { recursive: true });
	const root = path.join(realpathSync(parent), path.basename(destination));
	if (lstatSync(root, { throwIfNoEntry: false }) !== undefined)
		throw new Error(`frozen self-compile input already exists: ${root}`);
	const staging = mkdtempSync(path.join(parent, ".freeze-self-compile-"));
	try {
		const program = path.join(staging, "program");
		const original = path.join(staging, "original");
		const fixtures = path.resolve(import.meta.dirname, "../bench/core-primary-workloads");
		const sourceDriver = path.join(sourceRoot, "bench/self-compile.mts");
		mkdirSync(original);
		cpSync(path.join(sourceRoot, "src"), path.join(original, "src"), { recursive: true });
		copyFileSync(sourceDriver, path.join(original, "self-compile.mts"));
		cpSync(fixtures, path.join(original, "cases"), { recursive: true });

		// Resolve module paths at the final root during each compile. Type stripping and
		// fixture generation finish before any timed process sees that root.
		mkdirSync(path.join(program, "bench"), { recursive: true });
		copyStrippedTree(path.join(original, "src"), path.join(program, "src"));
		writeFileSync(
			path.join(program, SELF_COMPILE_WORKLOADS["self-compile"]),
			stripCompactTypes(
				readFileSync(path.join(original, "self-compile.mts"), "utf8"),
				sourceDriver,
			),
		);
		writeFileSync(path.join(program, "package.json"), '{"type":"module"}\n');
		mkdirSync(path.join(program, "cases"));
		for (const file of ["tiny.mjs", "closure-heavy.mjs"])
			copyFileSync(path.join(original, "cases", file), path.join(program, "cases", file));
		writeFileSync(
			path.join(program, SELF_COMPILE_WORKLOADS["many-independent"]),
			independentFunctions(),
		);
		writeFileSync(
			path.join(program, SELF_COMPILE_WORKLOADS["one-dominant"]),
			dominantFunction(),
		);
		freezeDependencies(sourceRoot, path.join(program, "node_modules"));
		const input: FrozenSelfCompileInput = {
			schema: 1,
			root,
			sourceRevision,
			entries: SELF_COMPILE_WORKLOADS,
			digests: frozenInputDigests(staging),
		};
		writeFileSync(
			path.join(staging, "manifest.json"),
			`${JSON.stringify(input, null, 2)}\n`,
		);
		renameSync(staging, root);
		return input;
	} finally {
		rmSync(staging, { recursive: true, force: true });
	}
}

export function readFrozenSelfCompileInput(directory: string): FrozenSelfCompileInput {
	const input = JSON.parse(
		readFileSync(path.join(directory, "manifest.json"), "utf8"),
	) as FrozenSelfCompileInput;
	if (input.schema !== 1 || input.root !== realpathSync(directory))
		throw new Error(
			"frozen self-compile input must be used at its original absolute root",
		);
	if (
		!isDeepStrictEqual(input.entries, SELF_COMPILE_WORKLOADS) ||
		!isDeepStrictEqual(input.digests, frozenInputDigests(directory))
	)
		throw new Error("frozen self-compile input digests changed");
	return input;
}

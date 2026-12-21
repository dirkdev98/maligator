import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { maligatorCacheBaseDirectory } from "../../src/cache-root.ts";

/** Version of `RunManifest`; a reader rejects any other. */
export const RUN_MANIFEST_SCHEMA = 2;

/**
 * The pinned context of one PoC measurement. Every result file embeds it, so a
 * number can be traced to the exact source, toolchain, machine and power state that
 * produced it.
 */
export interface RunManifest {
	readonly schema: typeof RUN_MANIFEST_SCHEMA;
	readonly experiment: string;
	readonly command: ReadonlyArray<string>;
	readonly startedAt: string;
	readonly revision: string;
	/** Uncommitted paths at capture time; a dirty tree weakens the revision pin. */
	readonly dirty: ReadonlyArray<string>;
	/**
	 * Digest of the uncommitted bytes: the binary diff against `revision` and every
	 * untracked file. Two runs with equal revision and digest measured the same tree.
	 */
	readonly dirtyDigest?: string;
	/** The producer identity the driver keys its records with. */
	readonly compiler: string;
	readonly toolchain: {
		readonly node: string;
		readonly v8: string;
		readonly sdk?: { readonly version: string; readonly path: string };
		readonly linker?: { readonly path: string; readonly version: string };
		readonly pack?: PackIdentity;
	};
	readonly host: {
		readonly platform: NodeJS.Platform;
		readonly arch: string;
		readonly os: string;
		readonly osVersion?: string;
		readonly osBuild?: string;
		readonly model?: string;
		readonly cpu: string;
		readonly cores: number;
		readonly performanceCores?: number;
		readonly efficiencyCores?: number;
		readonly memoryBytes: number;
		readonly load: ReadonlyArray<number>;
	};
	readonly power: {
		/** `battery` also when the battery discharges on a weak adapter. */
		readonly context: "ac" | "battery" | "unknown";
		readonly batteryPercent?: number;
		readonly batteryState?: "charging" | "discharging" | "charged" | "unknown";
		readonly lowPowerMode?: boolean;
	};
	readonly cacheRoot?: string;
	readonly extra: Readonly<Record<string, unknown>>;
}

export interface PackIdentity {
	readonly path: string;
	readonly sha256: string;
	readonly identity: string;
	readonly abiVersion: number;
	readonly minimumOs: string;
	readonly sdkVersion: string;
}

export interface ManifestOptions {
	/** The runtime pack's `pack.json`, when the experiment links against one. */
	readonly pack?: string;
}

export const repositoryRoot = path.resolve(import.meta.dirname, "../..");

function run(tool: string, args: ReadonlyArray<string>): string | undefined {
	try {
		// Only the end: a leading space is the first column of `git status --porcelain`.
		return execFileSync(tool, args, {
			cwd: repositoryRoot,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
			maxBuffer: 256 * 1024 * 1024,
		}).trimEnd();
	} catch {
		return undefined;
	}
}

/** Read-only git: other sessions share the checkout, so never take the index lock. */
function git(args: ReadonlyArray<string>): string | undefined {
	return run("git", ["--no-optional-locks", ...args]);
}

function sha256(bytes: string | Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

function dirtyDigest(): string | undefined {
	const diff = git(["diff", "--binary", "HEAD"]);
	const untracked = git(["ls-files", "--others", "--exclude-standard", "-z"]);
	if (diff === undefined || untracked === undefined) return undefined;
	const files = untracked.split("\0").filter((file) => file.length > 0);
	if (diff.length === 0 && files.length === 0) return undefined;
	const hash = createHash("sha256").update(diff);
	for (const file of files.sort()) {
		let content: string;
		try {
			content = sha256(readFileSync(path.join(repositoryRoot, file)));
		} catch {
			content = "unreadable";
		}
		hash.update(`\0${file}\0${content}`);
	}
	return hash.digest("hex");
}

function darwinToolchain(): Pick<RunManifest["toolchain"], "sdk" | "linker"> {
	if (process.platform !== "darwin") return {};
	const sdkPath = run("/usr/bin/xcrun", ["--sdk", "macosx", "--show-sdk-path"]);
	const sdkVersion = run("/usr/bin/xcrun", ["--sdk", "macosx", "--show-sdk-version"]);
	const ld = run("/usr/bin/xcrun", ["--sdk", "macosx", "--find", "ld"]);
	// `ld -v` prints its version to stderr.
	const ldVersion =
		ld === undefined
			? undefined
			: spawnSync(ld, ["-v"], { encoding: "utf8" }).stderr.split("\n")[0]?.trim();
	return {
		...(sdkPath && sdkVersion ? { sdk: { version: sdkVersion, path: sdkPath } } : {}),
		...(ld ? { linker: { path: ld, version: ldVersion ?? "unknown" } } : {}),
	};
}

export function packIdentity(file: string): PackIdentity {
	const bytes = readFileSync(file);
	const pack = JSON.parse(bytes.toString("utf8")) as {
		identity: string;
		abiVersion: number;
		minimumOs: string;
		sdk: { version: string };
	};
	return {
		path: file,
		sha256: sha256(bytes),
		identity: pack.identity,
		abiVersion: pack.abiVersion,
		minimumOs: pack.minimumOs,
		sdkVersion: pack.sdk.version,
	};
}

function sysctlNumber(name: string): number | undefined {
	const value = Number(run("/usr/sbin/sysctl", ["-n", name]));
	return Number.isFinite(value) ? value : undefined;
}

function host(): RunManifest["host"] {
	const darwin = process.platform === "darwin";
	const optional = <K extends string, V>(key: K, value: V | undefined) =>
		(value === undefined ? {} : { [key]: value }) as Partial<Record<K, V>>;
	return {
		platform: process.platform,
		arch: process.arch,
		os: `${os.type()} ${os.release()}`,
		...optional(
			"osVersion",
			darwin ? run("/usr/bin/sw_vers", ["-productVersion"]) : undefined,
		),
		...optional(
			"osBuild",
			darwin ? run("/usr/bin/sw_vers", ["-buildVersion"]) : undefined,
		),
		...optional(
			"model",
			darwin ? run("/usr/sbin/sysctl", ["-n", "hw.model"]) : undefined,
		),
		cpu: os.cpus()[0]?.model ?? "unknown",
		cores: os.availableParallelism(),
		...optional(
			"performanceCores",
			darwin ? sysctlNumber("hw.perflevel0.physicalcpu") : undefined,
		),
		...optional(
			"efficiencyCores",
			darwin ? sysctlNumber("hw.perflevel1.physicalcpu") : undefined,
		),
		memoryBytes: os.totalmem(),
		load: os.loadavg(),
	};
}

/** Parses `pmset -g batt` and the `lowpowermode` line of `pmset -g`. */
export function parsePower(battery: string, settings: string): RunManifest["power"] {
	const source = /Now drawing from '([^']+)'/i.exec(battery)?.[1] ?? "";
	const percent = /\b(\d{1,3})%/.exec(battery)?.[1];
	const state = /\bdischarging\b/i.test(battery)
		? "discharging"
		: /\bcharging\b/i.test(battery)
			? "charging"
			: /\bcharged\b/i.test(battery)
				? "charged"
				: undefined;
	const lowPower = /^\s*lowpowermode\s+(\d)/m.exec(settings)?.[1];
	return {
		context:
			/battery/i.test(source) || state === "discharging"
				? "battery"
				: /ac power/i.test(source)
					? "ac"
					: "unknown",
		...(percent === undefined ? {} : { batteryPercent: Number(percent) }),
		...(state === undefined ? {} : { batteryState: state }),
		...(lowPower === undefined ? {} : { lowPowerMode: lowPower === "1" }),
	};
}

function power(): RunManifest["power"] {
	if (process.platform !== "darwin") return { context: "unknown" };
	return parsePower(
		run("/usr/bin/pmset", ["-g", "batt"]) ?? "",
		run("/usr/bin/pmset", ["-g"]) ?? "",
	);
}

/**
 * Asked of a child process: the bootstrap check imports this module for
 * `repositoryRoot`, and its import audit rejects any compiler dependency.
 */
function compilerIdentity(): string {
	return (
		run(process.execPath, [
			"--input-type=module",
			"-e",
			'const { compilerIdentity } = await import("./src/driver/identity.ts"); console.log(compilerIdentity());',
		]) ?? "unknown"
	);
}

/** Captures the host and toolchain without loading the compiler or inspecting Git. */
export function captureRunEnvironment(): Pick<
	RunManifest,
	"toolchain" | "host" | "power"
> {
	return {
		toolchain: { node: process.version, v8: process.versions.v8, ...darwinToolchain() },
		host: host(),
		power: power(),
	};
}

export function captureRunManifest(
	experiment: string,
	extra: Record<string, unknown> = {},
	options: ManifestOptions = {},
): RunManifest {
	const digest = dirtyDigest();
	const { toolchain, host, power } = captureRunEnvironment();
	return {
		schema: RUN_MANIFEST_SCHEMA,
		experiment,
		command: [process.execPath, ...process.execArgv, ...process.argv.slice(1)],
		startedAt: new Date().toISOString(),
		revision: git(["rev-parse", "HEAD"]) ?? "unknown",
		dirty: (git(["status", "--porcelain"]) ?? "")
			.split("\n")
			.filter((line) => line.length > 0),
		...(digest === undefined ? {} : { dirtyDigest: digest }),
		compiler: compilerIdentity(),
		toolchain: {
			...toolchain,
			...(options.pack === undefined ? {} : { pack: packIdentity(options.pack) }),
		},
		host,
		power,
		...(process.env.MALIGATOR_CACHE_DIR === undefined
			? {}
			: { cacheRoot: process.env.MALIGATOR_CACHE_DIR }),
		extra,
	};
}

/** Collects every shape violation, so one validation reports all of them. */
export class ShapeCheck {
	readonly problems: Array<string> = [];

	#fail(at: string, expected: string, value: unknown): void {
		const actual = Array.isArray(value)
			? "array"
			: value === null
				? "null"
				: typeof value;
		this.problems.push(`${at}: expected ${expected}, got ${actual}`);
	}

	object(value: unknown, at: string): value is Record<string, unknown> {
		if (typeof value === "object" && value !== null && !Array.isArray(value)) return true;
		this.#fail(at, "object", value);
		return false;
	}

	string(value: unknown, at: string): void {
		if (typeof value !== "string") this.#fail(at, "string", value);
	}

	number(value: unknown, at: string): void {
		if (typeof value !== "number" || !Number.isFinite(value))
			this.#fail(at, "finite number", value);
	}

	boolean(value: unknown, at: string): void {
		if (typeof value !== "boolean") this.#fail(at, "boolean", value);
	}

	array(value: unknown, at: string, item?: (entry: unknown, at: string) => void): void {
		if (!Array.isArray(value)) {
			this.#fail(at, "array", value);
			return;
		}
		if (item) value.forEach((entry, index) => item(entry, `${at}[${index}]`));
	}

	optional(
		record: Record<string, unknown>,
		key: string,
		at: string,
		check: (value: unknown, at: string) => void,
	): void {
		if (record[key] !== undefined) check(record[key], `${at}.${key}`);
	}

	oneOf(value: unknown, at: string, allowed: ReadonlyArray<unknown>): void {
		if (!allowed.includes(value))
			this.problems.push(`${at}: expected one of ${JSON.stringify(allowed)}`);
	}

	throwIfInvalid(what: string): void {
		if (this.problems.length > 0)
			throw new Error(`invalid ${what}:\n  ${this.problems.join("\n  ")}`);
	}
}

export function validateRunManifest(value: unknown): RunManifest {
	const check = new ShapeCheck();
	if (check.object(value, "manifest")) {
		const m = value;
		check.oneOf(m.schema, "manifest.schema", [RUN_MANIFEST_SCHEMA]);
		check.string(m.experiment, "manifest.experiment");
		check.array(m.command, "manifest.command", (entry, at) => check.string(entry, at));
		check.string(m.startedAt, "manifest.startedAt");
		check.string(m.revision, "manifest.revision");
		check.array(m.dirty, "manifest.dirty", (entry, at) => check.string(entry, at));
		check.optional(m, "dirtyDigest", "manifest", (v, at) => check.string(v, at));
		check.string(m.compiler, "manifest.compiler");
		if (check.object(m.toolchain, "manifest.toolchain")) {
			const t = m.toolchain;
			check.string(t.node, "manifest.toolchain.node");
			check.string(t.v8, "manifest.toolchain.v8");
			check.optional(t, "sdk", "manifest.toolchain", (v, at) => {
				if (check.object(v, at)) {
					check.string(v.version, `${at}.version`);
					check.string(v.path, `${at}.path`);
				}
			});
			check.optional(t, "linker", "manifest.toolchain", (v, at) => {
				if (check.object(v, at)) {
					check.string(v.path, `${at}.path`);
					check.string(v.version, `${at}.version`);
				}
			});
			check.optional(t, "pack", "manifest.toolchain", (v, at) => {
				if (check.object(v, at)) {
					for (const key of ["path", "sha256", "identity", "minimumOs", "sdkVersion"])
						check.string(v[key], `${at}.${key}`);
					check.number(v.abiVersion, `${at}.abiVersion`);
				}
			});
		}
		if (check.object(m.host, "manifest.host")) {
			const h = m.host;
			for (const key of ["platform", "arch", "os", "cpu"])
				check.string(h[key], `manifest.host.${key}`);
			for (const key of ["osVersion", "osBuild", "model"])
				check.optional(h, key, "manifest.host", (v, at) => check.string(v, at));
			check.number(h.cores, "manifest.host.cores");
			check.number(h.memoryBytes, "manifest.host.memoryBytes");
			for (const key of ["performanceCores", "efficiencyCores"])
				check.optional(h, key, "manifest.host", (v, at) => check.number(v, at));
			check.array(h.load, "manifest.host.load", (entry, at) => check.number(entry, at));
		}
		if (check.object(m.power, "manifest.power")) {
			const p = m.power;
			check.oneOf(p.context, "manifest.power.context", ["ac", "battery", "unknown"]);
			check.optional(p, "batteryPercent", "manifest.power", (v, at) =>
				check.number(v, at),
			);
			check.optional(p, "batteryState", "manifest.power", (v, at) =>
				check.oneOf(v, at, ["charging", "discharging", "charged", "unknown"]),
			);
			check.optional(p, "lowPowerMode", "manifest.power", (v, at) =>
				check.boolean(v, at),
			);
		}
		check.optional(m, "cacheRoot", "manifest", (v, at) => check.string(v, at));
		check.object(m.extra, "manifest.extra");
	}
	check.throwIfInvalid("run manifest");
	return value as RunManifest;
}

/** One result file: the manifest that pins the run and the experiment's own data. */
export interface ResultFile {
	readonly manifest: RunManifest;
	readonly data: unknown;
}

export function resultDirectory(experiment: string): string {
	return path.join(repositoryRoot, "bench", "poc", "results", experiment);
}

/**
 * Committed results name local directories by role rather than by absolute path,
 * so they stay comparable across machines and checkouts. Each directory matches in
 * both its given and its resolved spelling (macOS reaches temporary files through
 * `/private`), the most specific directory wins, and only a whole path matches: a
 * directory named `tmp` inside a checkout is not `/tmp`.
 */
export function withPortablePaths(value: unknown): unknown {
	const roots = new Map<string, string>();
	const add = (directory: string, name: string) => {
		let resolved = directory;
		try {
			resolved = realpathSync.native(directory);
		} catch {
			// A cache that was never created has only its given spelling.
		}
		for (const spelling of [directory, resolved])
			if (!roots.has(spelling)) roots.set(spelling, name);
	};
	add(repositoryRoot, "<repo>");
	add(maligatorCacheBaseDirectory(), "<cache>");
	add(os.tmpdir(), "<tmp>");
	if (process.platform !== "win32") add("/tmp", "<tmp>");
	add(os.homedir(), "~");
	const replacements = [...roots]
		.sort(([left], [right]) => right.length - left.length)
		.map(([directory, name]) => ({
			pattern: new RegExp(`(?<![\\w.-])${RegExp.escape(directory)}(?![\\w.-])`, "g"),
			name,
		}));
	const replace = (value: unknown): unknown => {
		if (typeof value === "string")
			return replacements.reduce(
				(text, { pattern, name }) => text.replace(pattern, name),
				value,
			);
		if (Array.isArray(value)) return value.map(replace);
		if (value !== null && typeof value === "object")
			return Object.fromEntries(
				Object.entries(value).map(([key, entry]) => [replace(key), replace(entry)]),
			);
		return value;
	};
	return replace(value);
}

/**
 * Writes one raw result under `bench/poc/results/<experiment>/` and prints its path.
 * Results are committed evidence, so the file name orders runs by start time; a
 * `variant` suffix tells apart experiments that share a directory. The manifest is
 * validated first: a result that cannot be traced is not evidence.
 */
export function writeResult(
	manifest: RunManifest,
	data: unknown,
	options: { readonly variant?: string } = {},
): string {
	validateRunManifest(manifest);
	const directory = resultDirectory(manifest.experiment);
	mkdirSync(directory, { recursive: true });
	const stamp = manifest.startedAt.replaceAll(":", "-").replace(/\.\d+Z$/, "Z");
	const suffix = options.variant === undefined ? "" : `-${options.variant}`;
	const file = path.join(
		directory,
		`${stamp}-${manifest.host.platform}-${manifest.host.arch}${suffix}.json`,
	);
	const result = withPortablePaths({ manifest, data });
	writeFileSync(file, `${JSON.stringify(result, null, "\t")}\n`, {
		flag: "wx",
	});
	process.stdout.write(`result: ${path.relative(repositoryRoot, file)}\n`);
	return file;
}

/** Reads a result written by `writeResult`, rejecting any other manifest version. */
export function readResult(file: string): ResultFile {
	const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
	const check = new ShapeCheck();
	if (check.object(parsed, file) && !("data" in parsed))
		check.problems.push(`${file}: no data`);
	check.throwIfInvalid("result file");
	const result = parsed as { manifest: unknown; data: unknown };
	return { manifest: validateRunManifest(result.manifest), data: result.data };
}

/** Paired summary of alternating A/B timings: median difference and a bootstrap 95% interval. */
export function pairedSummary(
	baseline: ReadonlyArray<number>,
	candidate: ReadonlyArray<number>,
	resamples = 10_000,
): { pairs: number; medianDelta: number; low: number; high: number } {
	if (baseline.length !== candidate.length || baseline.length === 0) {
		throw new Error("paired summary needs equal, non-empty series");
	}
	const deltas = candidate.map((value, index) => value - baseline[index]!);
	const median = (values: ReadonlyArray<number>) => {
		const sorted = [...values].sort((left, right) => left - right);
		const middle = sorted.length >> 1;
		return sorted.length % 2 === 1
			? sorted[middle]!
			: (sorted[middle - 1]! + sorted[middle]!) / 2;
	};
	// A fixed seed keeps the interval reproducible from the committed raw series.
	let state = 0x9e3779b9;
	const random = () => {
		state = (Math.imul(state ^ (state >>> 15), 0x2c1b3c6d) + 0x297a2d39) >>> 0;
		return state / 4294967296;
	};
	const medians: Array<number> = [];
	for (let round = 0; round < resamples; round++) {
		const sample = deltas.map(() => deltas[Math.floor(random() * deltas.length)]!);
		medians.push(median(sample));
	}
	medians.sort((left, right) => left - right);
	return {
		pairs: deltas.length,
		medianDelta: median(deltas),
		low: medians[Math.floor(resamples * 0.025)]!,
		high: medians[Math.floor(resamples * 0.975)]!,
	};
}

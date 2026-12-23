import { execFileSync, spawnSync } from "node:child_process";
import { hash, randomUUID } from "node:crypto";
import {
	constants,
	copyFileSync,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { captureRunEnvironment } from "../bench/poc/manifest.ts";
import type { RuntimeJobPolicy } from "../src/runtime-build.ts";
import type { PreparedPack } from "../src/runtime-pack/prepare.ts";

const root = path.resolve(import.meta.dirname, "..");
const seedNodeVersion = "26.13.0";
const removalCommit = "dcca4924251b8ecb183ee196871de6480fab8e4d";
const packJobs = 8;
const packBaseline = "bench/poc/results/bootstrap/2026-12-20T12-44-46Z-darwin-arm64.json";
const maxPackRegressionPercent = 5;
type RunEnvironment = ReturnType<typeof captureRunEnvironment>;

function packTimingMismatch(
	current: RunEnvironment,
	baseline: RunEnvironment,
): Array<string> {
	const reasons: Array<string> = [];
	const { host, toolchain, power } = current;
	if (
		host.platform !== baseline.host.platform ||
		host.arch !== baseline.host.arch ||
		host.model !== baseline.host.model ||
		host.cpu !== baseline.host.cpu ||
		host.cores !== baseline.host.cores ||
		host.osBuild !== baseline.host.osBuild
	)
		reasons.push("host or OS differs from baseline");
	if (
		toolchain.node !== baseline.toolchain.node ||
		toolchain.sdk?.version !== baseline.toolchain.sdk?.version ||
		toolchain.linker?.version !== baseline.toolchain.linker?.version
	)
		reasons.push("Node, SDK or linker differs from baseline");
	if (
		power.context !== baseline.power.context ||
		power.lowPowerMode !== baseline.power.lowPowerMode
	)
		reasons.push("power settings differ from baseline");
	return reasons;
}

/** An indicative overrun is reported but only a matched overrun fails the check. */
export function comparePackTiming(
	wallMs: number,
	baselineMs: number,
	mismatch: ReadonlyArray<string>,
) {
	const deltaPercent = ((wallMs - baselineMs) / baselineMs) * 100;
	const overLimit = (wallMs - baselineMs) * 100 > baselineMs * maxPackRegressionPercent;
	return {
		wallMs,
		baselineMs,
		deltaPercent,
		maxRegressionPercent: maxPackRegressionPercent,
		status:
			mismatch.length > 0 ? "indicative" : overLimit ? "regression" : "within-limit",
		overLimit,
		mismatch,
	};
}

export interface CommandResult {
	status: number | null;
	stdout: string;
	stderr: string;
	wallMs: number;
	userCpuMs: number;
	systemCpuMs: number;
	peakRssBytes: number;
}

export interface PackReport {
	prepared: PreparedPack;
	/** Each runtime build phase with the time it ended, from the start of preparation. */
	buildPhases: Array<{
		phase: string;
		endMs: number;
		durationMs: number;
		units?: number;
	}>;
	cObjectsBuilt: number;
	cCompile: Pick<CommandResult, "wallMs" | "userCpuMs" | "systemCpuMs" | "peakRssBytes">;
	rustBuilds: number;
	shimObjectsBuilt: number;
}

function git(args: ReadonlyArray<string>): string {
	return execFileSync("/usr/bin/git", args, { cwd: root, encoding: "utf8" }).trimEnd();
}

export function extractTree(tree: string, directory: string, archive: string): void {
	mkdirSync(directory, { recursive: true });
	execFileSync("/usr/bin/git", ["archive", "--output", archive, tree], { cwd: root });
	execFileSync("/usr/bin/tar", ["-xf", archive, "-C", directory], {
		env: { PATH: "/usr/bin:/bin" },
	});
}

/** Links the checkout's installed dependencies into a source export. */
export function linkDependencies(exportRoot: string): void {
	symlinkSync(
		realpathSync(path.join(root, "node_modules")),
		path.join(exportRoot, "node_modules"),
		"dir",
	);
}

/**
 * An isolated home, Cargo home, rustup home, tool directory and caches under
 * `scratch`, with only the export's pinned toolchain and the registry's crate archives.
 */
export function provision(exportRoot: string, scratch: string): NodeJS.ProcessEnv {
	const home = path.join(scratch, "home");
	const cargo = path.join(scratch, "cargo");
	const tools = path.join(scratch, "tools");
	const temporary = path.join(scratch, "tmp");
	for (const directory of [home, cargo, tools, temporary]) mkdirSync(directory);

	symlinkSync(process.execPath, path.join(tools, "node"));
	const npm =
		process.env.npm_execpath ?? path.join(path.dirname(process.execPath), "npm");
	symlinkSync(realpathSync(npm), path.join(tools, "npm"));
	const pin = /^channel = "([^"]+)"$/m.exec(
		readFileSync(path.join(exportRoot, "runtime/rust/rust-toolchain.toml"), "utf8"),
	)?.[1];
	if (pin === undefined) throw new Error("Missing Rust toolchain pin");
	const rustup = execFileSync("/usr/bin/which", ["rustup"], { encoding: "utf8" }).trim();
	const rustc = execFileSync(rustup, ["which", "--toolchain", pin, "rustc"], {
		encoding: "utf8",
	}).trim();
	const toolchain = path.resolve(rustc, "../..");
	const rustupHome = path.join(scratch, "rustup");
	mkdirSync(path.join(rustupHome, "toolchains"), { recursive: true });
	symlinkSync(
		toolchain,
		path.join(rustupHome, "toolchains", path.basename(toolchain)),
		"dir",
	);
	symlinkSync(realpathSync(rustup), path.join(tools, "rustup"));

	// Cargo writes locks and unpacks sources even offline. Seed dependency inputs only.
	const registry = path.join(
		process.env.CARGO_HOME ?? path.join(os.homedir(), ".cargo"),
		"registry",
	);
	for (const entry of ["cache", "index"]) {
		cpSync(path.join(registry, entry), path.join(cargo, "registry", entry), {
			recursive: true,
			mode: constants.COPYFILE_FICLONE,
		});
	}
	return {
		PATH: `${tools}:/usr/bin:/bin:/usr/sbin:/sbin`,
		HOME: home,
		TMPDIR: temporary,
		XDG_CACHE_HOME: path.join(scratch, "xdg-cache"),
		XDG_CONFIG_HOME: path.join(scratch, "xdg-config"),
		MALIGATOR_CACHE_DIR: path.join(scratch, "maligator"),
		MALIGATOR_PREBUILT_RUNTIME_DIR: "",
		NODE_COMPILE_CACHE: path.join(scratch, "node-cache"),
		npm_config_cache: path.join(scratch, "npm-cache"),
		npm_config_offline: "true",
		CARGO_HOME: cargo,
		CARGO_NET_OFFLINE: "true",
		RUSTUP_HOME: rustupHome,
		ZIG_GLOBAL_CACHE_DIR: path.join(scratch, "zig-global"),
		ZIG_LOCAL_CACHE_DIR: path.join(scratch, "zig-local"),
		LC_ALL: "C",
	};
}

/** Runs `tool` in `profile`'s sandbox, with its wall time, CPU time and peak RSS. */
export function timed(
	cwd: string,
	env: NodeJS.ProcessEnv,
	profile: string,
	tool: string,
	args: ReadonlyArray<string>,
): CommandResult {
	const start = performance.now();
	const result = spawnSync(
		"/usr/bin/time",
		["-lp", "/usr/bin/sandbox-exec", "-p", profile, tool, ...args],
		{ cwd, env, encoding: "utf8", maxBuffer: 8 * 1024 ** 2 },
	);
	if (result.error !== undefined) throw result.error;
	const time =
		/^real [\d.]+\nuser ([\d.]+)\nsys ([\d.]+)\n\s*(\d+)\s+maximum resident set size/m.exec(
			result.stderr,
		);
	if (time === null)
		throw new Error(`Missing resource accounting for ${tool}: ${result.stderr}`);
	return {
		status: result.status,
		stdout: result.stdout,
		stderr: result.stderr.slice(0, time.index),
		wallMs: performance.now() - start,
		userCpuMs: Number(time[1]) * 1000,
		systemCpuMs: Number(time[2]) * 1000,
		peakRssBytes: Number(time[3]),
	};
}

/** A sandbox without network access that writes only below `scratch`. */
export function sandboxProfile(scratch: string): string {
	// Apple's strip creates its intermediate in /tmp independently of TMPDIR. The
	// /usr/bin tool shims cache their lookups in the per-user temporary directory,
	// replacing the cache through a sibling file. The isolated home misses that
	// cache, and while it is read-only every compiler call repeats the lookup.
	const xcrunCache = path.join(
		realpathSync(
			execFileSync("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"], {
				encoding: "utf8",
			}).trim(),
		),
		"xcrun_db",
	);
	const xcrunCachePattern = `^${xcrunCache.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(-[A-Za-z0-9]+)?$`;
	return `(version 1) (allow default) (deny network*) (deny file-write*) (allow file-write* (subpath ${JSON.stringify(scratch)}) (literal "/dev/null") (regex #"^/private/tmp/strip[.]") (regex #"${xcrunCachePattern}"))`;
}

export function requireSuccess(result: CommandResult, phase: string): void {
	if (result.status !== 0)
		throw new Error(
			`${phase} exited ${result.status}\n${result.stderr || result.stdout}`,
		);
}

/**
 * Writes standalone consumers of the declarations in this tree. Both import the
 * package by name, as an installed consumer does, and read every value export the
 * platform catalog promises: the public one through the published module sets only,
 * the internal one with the host module sets runtime libraries compile against.
 */
async function writeDeclarationConsumers(directory: string): Promise<void> {
	const { PLATFORM_MODULES } = await import("../src/platform/catalog.ts");
	mkdirSync(path.join(directory, "node_modules"), { recursive: true });
	symlinkSync(root, path.join(directory, "node_modules", "maligator"), "dir");
	writeFileSync(path.join(directory, "package.json"), '{ "type": "module" }\n');
	const consumer = (internal: boolean) => {
		const modules = PLATFORM_MODULES.filter(
			(entry) => (entry.internal === true) === internal,
		);
		return [
			...(internal
				? modules.map(
						(entry) =>
							`/// <reference path=${JSON.stringify(path.join(root, "src", entry.declarationFile))} />`,
					)
				: []),
			'import { defineBuild } from "maligator";',
			...modules.map(
				(entry, index) => `import * as module${index} from ${JSON.stringify(entry.id)};`,
			),
			"export const config = defineBuild({ engine: { eval: false } });",
			"export const values = [",
			...modules.flatMap((entry, index) =>
				entry.exports.map((value) => `\tmodule${index}.${value.name},`),
			),
			"];",
			"",
		].join("\n");
	};
	writeFileSync(path.join(directory, "public.mts"), consumer(false));
	writeFileSync(path.join(directory, "internal.mts"), consumer(true));
}

function snapshot(root: string, files: ReadonlyArray<string>): Record<string, string> {
	return Object.fromEntries(
		[...files]
			.sort()
			.map((file) => [file, hash("sha256", readFileSync(path.join(root, file)), "hex")]),
	);
}

async function prepareSeed(output: string, jobPolicy?: RuntimeJobPolicy): Promise<void> {
	const { preparePack } = await import("../src/runtime-pack/prepare.ts");
	const started = performance.now();
	const buildPhases: PackReport["buildPhases"] = [];
	let cObjectsBuilt = 0;
	let rustBuilds = 0;
	const cCompile = { wallMs: 0, userCpuMs: 0, systemCpuMs: 0, peakRssBytes: 0 };
	const prepared = preparePack({
		store: output,
		...(jobPolicy === undefined ? {} : { jobPolicy }),
		onBuildPhase(event) {
			buildPhases.push({
				phase: event.phase,
				endMs: Math.round(performance.now() - started),
				durationMs: Math.round(event.durationMs),
				...(event.units === undefined ? {} : { units: event.units }),
			});
			if (event.phase === "runtime C object compile") {
				cObjectsBuilt += event.units ?? 0;
				cCompile.wallMs += event.durationMs;
			}
		},
		onCommand({ tool, args }) {
			if (path.basename(tool) === "cargo" && args.includes("build")) rustBuilds++;
		},
		onCommandResource(event) {
			if (!event.args.includes("-c")) return;
			cCompile.userCpuMs += event.userCpuMs;
			cCompile.systemCpuMs += event.systemCpuMs;
			cCompile.peakRssBytes = Math.max(cCompile.peakRssBytes, event.peakRssBytes ?? 0);
		},
	});
	const result: PackReport = {
		prepared,
		buildPhases,
		cObjectsBuilt,
		cCompile,
		rustBuilds,
		shimObjectsBuilt: prepared.hit ? 0 : 2,
	};
	process.stdout.write(`${JSON.stringify(result)}\n`);
}

function bootstrap(): void {
	const flags = process.argv.slice(2);
	if (
		new Set(flags).size !== flags.length ||
		flags.some((flag) => flag !== "--index" && flag !== "--matched-pack-load")
	)
		throw new Error("usage: npm run bootstrap:check -- [--index] [--matched-pack-load]");
	if (process.platform !== "darwin" || process.arch !== "arm64")
		throw new Error("The bootstrap pack requires a Darwin arm64 builder");
	if (process.versions.node !== seedNodeVersion)
		throw new Error(
			`Bootstrap requires Node ${seedNodeVersion}, received ${process.versions.node}`,
		);

	const scratch = mkdtempSync(
		path.join(realpathSync(os.tmpdir()), "maligator-bootstrap-"),
	);
	const exportRoot = path.join(scratch, "tree");
	const archive = path.join(scratch, "source.tar");
	const evidence = path.join(root, ".cache", "bootstrap-check", randomUUID());
	const failures: Array<string> = [];
	const measurements: Record<string, CommandResult> = {};
	const report: Record<string, unknown> = {
		schema: 2,
		node: process.versions.node,
		failures,
		measurements,
	};
	const check = (phase: string, run: () => void) => {
		try {
			run();
		} catch (error) {
			failures.push(
				`${phase}: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	};
	try {
		mkdirSync(evidence, { recursive: true });
		const revision = git(["rev-parse", "HEAD"]);
		const tree = flags.includes("--index")
			? git(["write-tree"])
			: git(["rev-parse", "HEAD^{tree}"]);
		Object.assign(report, { revision, tree });
		extractTree(tree, exportRoot, archive);
		linkDependencies(exportRoot);
		const provisionStarted = performance.now();
		const env = provision(exportRoot, scratch);
		report.provisionWallMs = performance.now() - provisionStarted;
		const importLog = path.join(scratch, "imports.jsonl");
		const bootstrapScript = "scripts/bootstrap-check.ts";
		Object.assign(env, {
			NODE_OPTIONS: `--import=${pathToFileURL(path.join(exportRoot, "scripts/bootstrap-import-audit.ts")).href}`,
			MAL_BOOTSTRAP_IMPORT_LOG: importLog,
		});
		const sandbox = sandboxProfile(scratch);
		const run = (
			phase: string,
			tool: string,
			args: ReadonlyArray<string>,
			extraEnv?: NodeJS.ProcessEnv,
		) =>
			(measurements[phase] = timed(
				exportRoot,
				{ ...env, ...extraEnv },
				sandbox,
				tool,
				args,
			));
		const node = path.join(scratch, "tools", "node");
		const manifest = JSON.parse(
			readFileSync(path.join(exportRoot, "package.json"), "utf8"),
		) as {
			scripts: Record<string, string>;
		};
		const command = manifest.scripts["generate:all"];
		report.regenerationCommand = command;
		let regenerated = false;
		check("regeneration", () => {
			if (command === undefined)
				throw new Error("package.json has no generate:all script");
			const list = run("generatorOutputs", "/bin/sh", ["-ec", `${command} --list`]);
			requireSuccess(list, "list generator outputs");
			const generated = list.stdout
				.trim()
				.split("\n")
				.map((file) => path.relative(exportRoot, path.resolve(exportRoot, file)));
			if (
				generated.some(
					(file) => file === "" || file === ".." || file.startsWith(`..${path.sep}`),
				)
			)
				throw new Error("Generator listed an output outside the source export");
			const regenerate = (phase: string) => {
				for (const file of generated) {
					// The native entry generator can add an include to a handwritten C input.
					if (!file.endsWith(".c")) rmSync(path.join(exportRoot, file), { force: true });
				}
				requireSuccess(run(phase, "/bin/sh", ["-ec", command]), phase);
				return snapshot(exportRoot, generated);
			};
			const first = regenerate("regenerateCold");
			const second = regenerate("regenerateAgain");
			if (JSON.stringify(first) !== JSON.stringify(second))
				throw new Error("Generated file bytes differ on clean regeneration");
			report.generated = second;
			regenerated = true;
		});
		if (!regenerated) {
			// Still exercise the native path when the generator fails. The report
			// records that this pass used committed generated inputs.
			rmSync(exportRoot, { recursive: true, force: true });
			extractTree(tree, exportRoot, archive);
			linkDependencies(exportRoot);
		}
		report.runtimeInput = regenerated ? "regenerated" : "committed";
		check("declarations", () => {
			const consumers = path.join(scratch, "consumers");
			requireSuccess(
				run("declarationConsumers", node, [
					bootstrapScript,
					"--declaration-consumers",
					consumers,
				]),
				"declaration consumers",
			);
			for (const consumer of ["public", "internal"])
				requireSuccess(
					run(`declarations-${consumer}`, node, [
						"node_modules/typescript/bin/tsc",
						"--ignoreConfig",
						"--noEmit",
						"--strict",
						"--module",
						"nodenext",
						path.join(consumers, `${consumer}.mts`),
					]),
					`standalone ${consumer} declaration consumer`,
				);
		});

		const packStore = path.join(scratch, "packs");
		check("runtime, link and smoke", () => {
			const prepare = (phase: string) => {
				const result = run(
					phase,
					node,
					[bootstrapScript, "--prepare-pack", packStore, "shared"],
					{
						MAL_BUILD_JOBS: String(packJobs),
					},
				);
				requireSuccess(result, phase);
				return { result, packReport: JSON.parse(result.stdout) as PackReport };
			};
			const baseline = JSON.parse(
				readFileSync(path.join(exportRoot, packBaseline), "utf8"),
			) as {
				manifest: RunEnvironment;
				data: { summary: { wallMs: { candidateMedian: number } } };
			};
			const environment = captureRunEnvironment();
			const mismatch = packTimingMismatch(environment, baseline.manifest);
			// Load averages include the preceding bootstrap steps and cannot show whether
			// other work ran during the sample. The operator must establish comparable load.
			if (!flags.includes("--matched-pack-load"))
				mismatch.push("host load was not matched");
			const loadBefore = os.loadavg();
			const { result: coldResult, packReport: cold } = prepare("runtimeCold");
			const loadAfter = os.loadavg();
			const comparison = comparePackTiming(
				coldResult.wallMs,
				baseline.data.summary.wallMs.candidateMedian,
				mismatch,
			);
			report.coldPackComparison = {
				...comparison,
				baseline: packBaseline,
				jobPolicy: "shared",
				jobs: packJobs,
				environment,
				loadBefore,
				loadAfter,
				importAudit: true,
			};
			const timing =
				`Cold pack preparation: ${(comparison.wallMs / 1000).toFixed(2)} s vs ${(comparison.baselineMs / 1000).toFixed(2)} s baseline ` +
				`(${comparison.deltaPercent.toFixed(2)}%, ${comparison.status}, ${packJobs} shared jobs)`;
			const detail = comparison.overLimit
				? `, above the ${maxPackRegressionPercent}% regression threshold`
				: "";
			process.stderr.write(`${timing}${detail}\n`);
			if (comparison.status === "regression")
				failures.push("Cold pack preparation exceeded the matched regression threshold");
			const { pack, includeDirectory } = cold.prepared;
			report.coldPack = {
				buildPhases: cold.buildPhases,
				cObjectsBuilt: cold.cObjectsBuilt,
				cCompile: cold.cCompile,
				rustBuilds: cold.rustBuilds,
				shimObjectsBuilt: cold.shimObjectsBuilt,
				objectCount: pack.objectCount,
				phasesMs: cold.prepared.phasesMs,
			};
			const fixture = "bench/poc/pack/test-app/bootstrap.c";
			const object = path.join(scratch, "bootstrap-smoke.o");
			const executable = path.join(scratch, "bootstrap-smoke");
			requireSuccess(
				run("smokeCompile", "/usr/bin/clang", [
					"-std=c2x",
					"-arch",
					"arm64",
					`-mmacosx-version-min=${pack.minimumOs}`,
					"-I",
					includeDirectory,
					"-c",
					fixture,
					"-o",
					object,
				]),
				"C smoke compile",
			);
			requireSuccess(
				run("link", "/usr/bin/ld", [
					"-o",
					executable,
					object,
					...pack.linkInputs,
					...pack.linkArgs,
				]),
				"seed link",
			);
			const smoke = run("smoke", executable, [], { MAL_GC_AT_EXIT: "1" });
			requireSuccess(smoke, "allocation and isolate teardown");
			const thrown = run("smokeException", executable, ["throw"], {
				MAL_GC_AT_EXIT: "1",
			});
			if (
				smoke.stdout !== "bootstrap allocation ok\n" ||
				thrown.stdout !== smoke.stdout ||
				thrown.status !== 1 ||
				!thrown.stderr.includes("TypeError")
			)
				throw new Error(`Unexpected smoke results: ${JSON.stringify([smoke, thrown])}`);
			const { packReport: unchanged } = prepare("runtimeUnchanged");
			report.unchangedPack = {
				hit: unchanged.prepared.hit,
				cObjectsBuilt: unchanged.cObjectsBuilt,
				rustBuilds: unchanged.rustBuilds,
				shimObjectsBuilt: unchanged.shimObjectsBuilt,
				objectCount: unchanged.prepared.pack.objectCount,
			};
			if (
				!unchanged.prepared.hit ||
				unchanged.cObjectsBuilt !== 0 ||
				unchanged.rustBuilds !== 0 ||
				unchanged.shimObjectsBuilt !== 0 ||
				unchanged.prepared.pack.identity !== pack.identity
			)
				throw new Error("The unchanged runtime pack rebuilt objects");
			const exportedPack = path.join(evidence, "pack");
			cpSync(path.dirname(cold.prepared.packJson), exportedPack, {
				recursive: true,
			});
			report.packManifest = path.join(exportedPack, "pack.json");
		});

		check("compiler removal", () => {
			if (git(["ls-tree", removalCommit, "src/compiler"]) !== "")
				throw new Error(`src/compiler exists at ${removalCommit}`);
			report.removalCommit = removalCommit;
		});
		check("release prebuild imports", () => {
			requireSuccess(
				run("prebuildImports", node, [
					"--input-type=module",
					"-e",
					'await import("./scripts/prebuild-runtime.ts")',
				]),
				"release prebuild import",
			);
		});
		check("unsupported compilation", () => {
			const input = path.join(scratch, "unsupported.js");
			const output = path.join(scratch, "unsupported-artifact");
			const sentinel = path.join(output, "previous");
			const previous = "previous destination\n";
			writeFileSync(input, "console.log(42);\n");
			const args = ["src/index.ts", "build", input, "--production", "--artifact", output];
			const missing = run("unsupportedMissing", node, args);
			if (existsSync(output))
				throw new Error("Unsupported compilation created the destination");
			mkdirSync(output);
			writeFileSync(sentinel, previous);
			const before = statSync(sentinel, { bigint: true });
			const existing = run("unsupportedExisting", node, args);
			const after = statSync(sentinel, { bigint: true });
			if (
				readdirSync(output).join("\n") !== "previous" ||
				readFileSync(sentinel, "utf8") !== previous ||
				before.ino !== after.ino ||
				before.mode !== after.mode ||
				before.mtimeNs !== after.mtimeNs
			)
				throw new Error("Unsupported compilation changed an existing destination");
			if (
				missing.status !== 1 ||
				existing.status !== missing.status ||
				existing.stderr !== missing.stderr ||
				!/\bMAL_COMPILER_UNAVAILABLE\b/.test(missing.stderr)
			)
				throw new Error(
					`Expected a stable unsupported-compilation error, got ${missing.status}: ${missing.stderr}`,
				);
			report.unsupportedCompilation = {
				code: "MAL_COMPILER_UNAVAILABLE",
				status: missing.status,
			};
		});
		check("legacy imports", () => {
			// The new compiler reuses some removed paths; the audit bans that directory itself.
			const removed = new Set(
				git([
					"diff",
					"--name-only",
					"--diff-filter=D",
					`${removalCommit}^`,
					removalCommit,
				])
					.split("\n")
					.filter((file) => !file.startsWith("src/compiler/")),
			);
			const legacy = new Set(
				readFileSync(importLog, "utf8")
					.trim()
					.split("\n")
					.map((line) => (JSON.parse(line) as [string | null, string])[1])
					.filter((file) => removed.has(file)),
			);
			if (legacy.size > 0)
				throw new Error(
					`Bootstrap imported files the compiler removal deleted: ${[...legacy].join(", ")}`,
				);
		});
		if (existsSync(importLog))
			copyFileSync(importLog, path.join(evidence, "imports.jsonl"));
		const seedPhases = [
			"regenerateCold",
			"runtimeCold",
			"smokeCompile",
			"link",
			"smoke",
			"smokeException",
		];
		if (seedPhases.every((phase) => measurements[phase] !== undefined)) {
			const seedWallMs = seedPhases.reduce(
				(total, phase) => total + measurements[phase]!.wallMs,
				0,
			);
			report.seedWallMs = seedWallMs;
			process.stderr.write(`Full seed build: ${(seedWallMs / 1000).toFixed(2)} s\n`);
		}
	} catch (error) {
		failures.push(error instanceof Error ? error.message : String(error));
	} finally {
		rmSync(scratch, { recursive: true, force: true });
		const output = path.join(evidence, "report.json");
		writeFileSync(output, `${JSON.stringify(report, null, 2)}\n`);
		process.stdout.write(`${output}\n`);
	}
	if (failures.length > 0) {
		for (const failure of failures) process.stderr.write(`${failure}\n`);
		process.exitCode = 1;
	}
}

if (import.meta.main) {
	const [mode, output, jobPolicy] = process.argv.slice(2);
	if (jobPolicy !== undefined && jobPolicy !== "shared" && jobPolicy !== "oversubscribed")
		throw new Error(`unknown runtime job policy: ${jobPolicy}`);
	if (mode === "--prepare-pack" && output !== undefined)
		await prepareSeed(output, jobPolicy);
	else if (mode === "--declaration-consumers" && output !== undefined)
		await writeDeclarationConsumers(output);
	else bootstrap();
}

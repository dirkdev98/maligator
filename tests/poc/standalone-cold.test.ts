import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readPack } from "../../src/driver/pack.ts";
import {
	prepareStandaloneTemplate,
	standaloneTemplateRoot,
} from "../../src/driver/standalone/template.ts";
import { SPAWN_LOG } from "../fixtures/standalone-cold/spawn-trace.ts";
import type { SpawnLogEntry } from "../fixtures/standalone-cold/spawn-trace.ts";
import { buildsNative, hostTarget, preparedPack } from "./support.ts";

const repositoryRoot = path.resolve(import.meta.dirname, "../..");
const cli = path.join(repositoryRoot, "src/driver/cli.ts");
const fixture = path.join(repositoryRoot, "bench/poc/fixtures/two-function/main.js");
const preload = path.join(
	repositoryRoot,
	"tests/fixtures/standalone-cold/spawn-trace.ts",
);
const INPUTS = [["7"], ["-1"], ["1.5"], ["abc"], []];
// Preparing the pack compiles the runtime when the artifact cache lacks it.
const PREPARE_TIMEOUT_MS = 20 * 60_000;
/** What `--link linker` starts to find its linker, and how it fails without one. */
const LINKER_LOOKUP =
	hostTarget === "aarch64-apple-darwin"
		? {
				programs: ["/usr/bin/xcrun"],
				// xcrun's wording for a missing developer directory varies between releases.
				failure: /xcrun could not find ld:\nxcrun: error: [^\n]*DEVELOPER_DIR/,
			}
		: {
				programs: ["ld.lld"],
				failure: new RegExp(
					`ld\\.lld is not on PATH; linking for ${hostTarget} needs it`,
				),
			};

interface BuildTrace {
	readonly workerThreads: ReadonlyArray<{
		readonly threadId: number;
		readonly readyMs?: number;
	}>;
	readonly details: { readonly installers: ReadonlyArray<string> };
}

interface TracedBuild {
	readonly status: number | null;
	readonly stderr: string;
	readonly pid: number;
	readonly log: ReadonlyArray<SpawnLogEntry>;
}

describe.skipIf(!buildsNative)(`cold standalone ${hostTarget} builds`, () => {
	let scratch: string;
	let packJson: string;
	/** Holds only `node`, the one program the stripped environment can find by name. */
	let bin: string;
	let stripped: NodeJS.ProcessEnv;
	let control: string;
	let standalone: string;
	let standaloneBuild: TracedBuild;
	let linkerBuild: TracedBuild;

	/**
	 * Builds the fixture in the stripped environment through the `node` link, with
	 * helper threads, logging every process any of its threads starts.
	 */
	const tracedBuild = (output: string, link: string): TracedBuild => {
		const log = `${output}.spawns.jsonl`;
		const result = spawnSync(
			path.join(bin, "node"),
			[cli, "build", fixture, "-o", output, "--pack", packJson, "--link", link].concat([
				"--workers",
				"2",
				"--trace",
				`${output}.json`,
			]),
			{ encoding: "utf8", env: { ...stripped, [SPAWN_LOG]: log } },
		);
		return {
			status: result.status,
			stderr: result.stderr,
			pid: result.pid,
			log: existsSync(log)
				? readFileSync(log, "utf8")
						.split("\n")
						.filter((line) => line !== "")
						.map((line) => JSON.parse(line) as SpawnLogEntry)
				: [],
		};
	};
	/** The programs a build started other than Node, as they were named. */
	const programsOtherThanNode = (build: TracedBuild) => {
		const node = realpathSync(process.execPath);
		return build.log.flatMap((entry) => {
			if (entry.event !== "start") return [];
			const file = entry.file.includes("/")
				? path.resolve(entry.file)
				: path.join(bin, entry.file);
			return existsSync(file) && realpathSync(file) === node ? [] : [entry.file];
		});
	};
	const run = (executable: string, args: ReadonlyArray<string>) => {
		const result = spawnSync(executable, args, { encoding: "utf8" });
		return { stdout: result.stdout, status: result.status };
	};

	beforeAll(() => {
		scratch = mkdtempSync(path.join(os.tmpdir(), "mal-standalone-cold-test-"));
		packJson = preparedPack();
		control = path.join(scratch, "control");
		const linked = spawnSync(
			process.execPath,
			[cli, "build", fixture, "-o", control, "--pack", packJson, "--link", "linker"]
				.concat(["--store", path.join(scratch, "control-store")])
				.concat(["--trace", `${control}.json`]),
			{ encoding: "utf8" },
		);
		if (linked.status !== 0)
			throw new Error(`the control build failed:\n${linked.stderr}`);
		const controlTrace = JSON.parse(
			readFileSync(`${control}.json`, "utf8"),
		) as BuildTrace;

		// The application cache starts with nothing but the template, prepared here
		// with the normal environment's linker; the build then uses its default store.
		const cache = path.join(scratch, "cache");
		prepareStandaloneTemplate(readPack(packJson), {
			installers: controlTrace.details.installers,
			root: standaloneTemplateRoot({ MALIGATOR_CACHE_DIR: cache }),
		});

		bin = path.join(scratch, "bin");
		mkdirSync(bin);
		symlinkSync(process.execPath, path.join(bin, "node"));
		for (const directory of ["home", "tmp", "out"])
			mkdirSync(path.join(scratch, directory));
		// Built from nothing, so no compiler, linker, SDK or toolchain variable of the
		// test's own environment reaches the build.
		stripped = {
			PATH: bin,
			HOME: path.join(scratch, "home"),
			TMPDIR: path.join(scratch, "tmp"),
			DEVELOPER_DIR: path.join(scratch, "missing"),
			SDKROOT: path.join(scratch, "missing"),
			MALIGATOR_CACHE_DIR: cache,
			// A first build into an empty cache starts a detached maintenance process,
			// which would still be writing into `scratch` when the test removes it.
			MALIGATOR_CACHE_MAINTENANCE: "off",
			NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
		};
		standalone = path.join(scratch, "out", "standalone");
		standaloneBuild = tracedBuild(standalone, "standalone");
		if (standaloneBuild.status !== 0)
			throw new Error(`the standalone build failed:\n${standaloneBuild.stderr}`);
		linkerBuild = tracedBuild(path.join(scratch, "out", "linked"), "linker");
	}, PREPARE_TIMEOUT_MS);

	afterAll(() => {
		if (scratch !== undefined) rmSync(scratch, { recursive: true, force: true });
	});

	it("starts no process but node from the coordinator or any helper thread", () => {
		const trace = JSON.parse(readFileSync(`${standalone}.json`, "utf8")) as BuildTrace;
		const helpers = trace.workerThreads
			.filter((worker) => worker.readyMs !== undefined)
			.map((worker) => worker.threadId);
		const traced = new Set(
			standaloneBuild.log.flatMap((entry) =>
				entry.event === "loaded" && entry.pid === standaloneBuild.pid
					? [entry.threadId]
					: [],
			),
		);
		expect(helpers).not.toEqual([]);
		expect([0, ...helpers].filter((thread) => !traced.has(thread))).toEqual([]);
		expect(programsOtherThanNode(standaloneBuild)).toEqual([]);
	});

	it.each(INPUTS.map((args) => ({ args })))(
		"prints and exits as the linker-built control for $args",
		({ args }) => {
			expect(run(standalone, args)).toEqual(run(control, args));
		},
	);

	it.runIf(process.platform === "darwin")(
		"carries a signature that strict verification accepts",
		() => {
			expect(
				spawnSync("codesign", ["--verify", "--strict", standalone], { encoding: "utf8" }),
			).toMatchObject({ status: 0, stderr: "" });
		},
	);

	it("fails a linker build in the same environment, which finds no linker", () => {
		expect({
			status: linkerBuild.status,
			published: existsSync(path.join(scratch, "out", "linked")),
			started: programsOtherThanNode(linkerBuild),
		}).toEqual({ status: 1, published: false, started: LINKER_LOOKUP.programs });
		expect(linkerBuild.stderr).toMatch(LINKER_LOOKUP.failure);
	});

	it("reports the missing linker with the standalone alternative instead of a stack trace", () => {
		expect(linkerBuild.stderr).toContain("build with --link standalone");
		expect(linkerBuild.stderr).not.toMatch(/^\s+at /m);
	});
});

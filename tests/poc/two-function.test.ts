import { spawnSync } from "node:child_process";
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { PACK_ABI_VERSION } from "../../src/compiler/abi.ts";

const repositoryRoot = path.resolve(import.meta.dirname, "../..");
const cli = path.join(repositoryRoot, "src/driver/cli.ts");
const fixture = path.join(repositoryRoot, "bench/poc/fixtures/two-function");
const canLink = process.platform === "darwin" && process.arch === "arm64";
const INPUTS = [["7"], ["0"], ["-1"], ["1.5"], ["2147483647"], ["abc"], []];

interface BuildTrace {
	readonly mode: string;
	readonly counters: Record<string, number>;
	readonly families: ReadonlyArray<{ id: string; action: string; worker?: number }>;
}

const scratch: Array<string> = [];
afterAll(() => {
	for (const directory of scratch) rmSync(directory, { recursive: true, force: true });
});

function workspace() {
	const root = mkdtempSync(path.join(tmpdir(), "mal-poc-two-function-"));
	scratch.push(root);
	const source = path.join(root, "source");
	cpSync(fixture, source, { recursive: true });
	mkdirSync(path.join(root, "out"));
	return {
		root,
		source,
		store: path.join(root, "store"),
		output: path.join(root, "out", "app"),
	};
}

function build(
	space: ReturnType<typeof workspace>,
	pack: string,
	extra: ReadonlyArray<string> = [],
) {
	const traceFile = path.join(space.root, `trace-${Date.now()}-${Math.random()}.json`);
	const result = spawnSync(
		process.execPath,
		[
			cli,
			"build",
			path.join(space.source, "main.js"),
			"-o",
			space.output,
			"--pack",
			pack,
			"--store",
			space.store,
			"--trace",
			traceFile,
			...extra,
		],
		{ encoding: "utf8" },
	);
	return {
		status: result.status,
		stderr: result.stderr,
		trace: JSON.parse(readFileSync(traceFile, "utf8")) as BuildTrace,
	};
}

function run(command: string, args: ReadonlyArray<string>) {
	const result = spawnSync(command, args, { encoding: "utf8" });
	return { stdout: result.stdout, status: result.status };
}

function emittedFamilies(trace: BuildTrace): Array<string> {
	return trace.families
		.filter((family) => family.action === "emitted")
		.map((family) => family.id);
}

describe.skipIf(!canLink)("native two-function build", () => {
	let pack = "";
	// Preparing the pack compiles the runtime once per checkout; application builds only link.
	beforeAll(() => {
		const prepared =
			process.env.MALIGATOR_POC_PACK ??
			spawnSync(
				process.execPath,
				[path.join(repositoryRoot, "bench/poc/pack/prepare.ts")],
				{
					encoding: "utf8",
				},
			)
				.stdout.trim()
				.split("\n")
				.at(-1);
		if (!prepared) throw new Error("runtime pack preparation printed no pack.json");
		pack = prepared;
	}, 30 * 60_000);

	test("two helpers emit the functions and the executable prints what Node prints", () => {
		const space = workspace();
		const { status, stderr, trace } = build(space, pack, ["--workers", "2"]);
		expect(status, stderr).toBe(0);
		expect(new Set(trace.families.map((family) => family.worker)).size).toBeGreaterThan(
			1,
		);
		for (const args of INPUTS) {
			expect(run(space.output, args), args.join(" ")).toEqual(
				run(process.execPath, [path.join(space.source, "main.js"), ...args]),
			);
		}
	});

	test("an unchanged rebuild in a new process opens no body and launches nothing", () => {
		const space = workspace();
		const workers = ["--workers", "2"];
		expect(build(space, pack, workers).status).toBe(0);
		const before = readFileSync(space.output);
		const { status, stderr, trace } = build(space, pack, workers);
		expect(status, stderr).toBe(0);
		expect(trace.mode).toBe("unchanged");
		expect(trace.counters).toMatchObject({
			bodyOpens: 0,
			parses: 0,
			emissions: 0,
			jobs: 0,
			workerLaunches: 0,
			linkJobs: 0,
			toolLaunches: 0,
		});
		expect(readFileSync(space.output).equals(before)).toBe(true);
	});

	test("a missing executable is reassembled from records without emitting", () => {
		const space = workspace();
		const workers = ["--workers", "2"];
		expect(build(space, pack, workers).status).toBe(0);
		const before = readFileSync(space.output);
		rmSync(space.output);
		const { status, stderr, trace } = build(space, pack, workers);
		expect(status, stderr).toBe(0);
		expect(trace.mode).toBe("relinked");
		expect(trace.counters).toMatchObject({
			parses: 0,
			emissions: 0,
			jobs: 0,
			workerLaunches: 0,
			linkJobs: 1,
		});
		expect(readFileSync(space.output).equals(before)).toBe(true);
	});

	test("editing left changes the output and re-emits only left", () => {
		const space = workspace();
		expect(build(space, pack).status).toBe(0);
		expect(run(space.output, ["7"]).stdout).toBe("8 14\n");
		writeFileSync(
			path.join(space.source, "left.js"),
			"export function left(n) { return n + 3 }\n",
		);
		const { trace } = build(space, pack);
		expect(emittedFamilies(trace)).toEqual(["left.js#left"]);
		expect(trace.counters.parses).toBe(1);
		expect(run(space.output, ["7"]).stdout).toBe("10 14\n");
	});
});

test("unsupported syntax is rejected with its location and produces no executable", () => {
	const space = workspace();
	const pack = path.join(space.root, "pack.json");
	writeFileSync(
		pack,
		JSON.stringify({
			abiVersion: PACK_ABI_VERSION,
			identity: "no-link-inputs",
			linkInputs: [],
			linkArgs: [],
			minimumOs: "15.0",
			sdk: { version: "15.0", path: "/nonexistent" },
		}),
	);
	writeFileSync(
		path.join(space.source, "left.js"),
		"export function left(n) { return n ** 2 }\n",
	);
	const { status, stderr, trace } = build(space, pack);
	expect(status).toBe(1);
	expect(stderr).toContain("left.js:1:34: unsupported binary operator `**`");
	expect(trace.counters.linkJobs).toBe(0);
	expect(existsSync(space.output)).toBe(false);
});

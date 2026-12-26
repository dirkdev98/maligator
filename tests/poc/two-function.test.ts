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
import { readElf } from "../../src/compiler/elf.ts";
import { INSTALLERS } from "../../src/driver/image/installers.ts";
import {
	PACK_HOST_IMPORT_SLOTS,
	PACK_MANIFEST_SCHEMA,
	linuxPackBaseline,
} from "../../src/driver/pack.ts";
import type { FamilyTrace } from "../../src/driver/trace.ts";
import { LINKER_EXECUTABLE } from "../../src/linker-release.ts";
import { buildsNative, preparedPack } from "./support.ts";

const repositoryRoot = path.resolve(import.meta.dirname, "../..");
const cli = path.join(repositoryRoot, "src/driver/cli.ts");
const fixture = path.join(repositoryRoot, "bench/poc/fixtures/two-function");
const INPUTS = [["7"], ["0"], ["-1"], ["1.5"], ["2147483647"], ["abc"], []];

interface BuildTrace {
	readonly mode: string;
	readonly counters: Record<string, number>;
	readonly families: ReadonlyArray<
		Pick<FamilyTrace, "id" | "action" | "worker" | "symbol">
	>;
	readonly launches: ReadonlyArray<{ argv: ReadonlyArray<string> }>;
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
	env: NodeJS.ProcessEnv = process.env,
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
		{ encoding: "utf8", env },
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

/** A pack manifest for `target` that links no runtime: enough to emit and link, not to run. */
function runtimelessPack(
	space: ReturnType<typeof workspace>,
	target: Record<string, unknown>,
): string {
	const pack = path.join(space.root, "pack.json");
	writeFileSync(
		pack,
		JSON.stringify({
			schema: PACK_MANIFEST_SCHEMA,
			abiVersion: PACK_ABI_VERSION,
			hostImportSlots: PACK_HOST_IMPORT_SLOTS,
			identity: "no-link-inputs",
			linkInputs: [],
			linkArgs: [],
			installers: INSTALLERS.map(({ name }) => name),
			intlData: { path: "intl/index.json", size: 0, sha256: "0".repeat(64) },
			files: [],
			...target,
		}),
	);
	return pack;
}

const DARWIN = {
	target: "aarch64-apple-darwin",
	minimumOs: "15.0",
	sdk: { version: "15.0", path: "/nonexistent" },
};

function emittedFamilies(trace: BuildTrace): Array<string> {
	return trace.families
		.filter((family) => family.action === "emitted")
		.map((family) => family.id);
}

describe.skipIf(!buildsNative)("native two-function build", () => {
	let pack = "";
	beforeAll(() => {
		pack = preparedPack();
	}, 30 * 60_000);

	test("two helpers emit the functions and the executable prints what Node prints", () => {
		const space = workspace();
		const { status, stderr, trace } = build(space, pack, ["--workers", "2"]);
		expect(status, stderr).toBe(0);
		const workers = trace.families
			.filter(({ action }) => action === "emitted")
			.map(({ worker }) => worker)
			.filter((worker) => typeof worker === "number");
		expect(new Set(workers).size).toBeGreaterThan(1);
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
			bodyOpens: 0,
			parses: 0,
			emissions: 0,
			jobs: 0,
			workerLaunches: 0,
			linkJobs: 1,
		});
		expect(readFileSync(space.output).equals(before)).toBe(true);
		const control = {
			...space,
			store: path.join(space.root, "control-store"),
			output: path.join(space.root, "control", "app"),
		};
		expect(build(control, pack, ["--workers", "0", "--persist", "off"]).status).toBe(0);
		expect(readFileSync(space.output).equals(readFileSync(control.output))).toBe(true);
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

test("a syntax error in a static dependency fails the build even if it is also imported dynamically", () => {
	const space = workspace();
	const pack = runtimelessPack(space, DARWIN);
	writeFileSync(
		path.join(space.source, "left.js"),
		'export function left(n) { import("./right.js"); return n }\n',
	);
	writeFileSync(path.join(space.source, "right.js"), "export const right = ;\n");
	const { status, stderr, trace } = build(space, pack);
	expect(status).toBe(1);
	expect(stderr).toMatch(/^right\.js:1:\d+: syntax error/m);
	expect(trace.counters.linkJobs).toBe(0);
	expect(existsSync(space.output)).toBe(false);
});

test("a pack prepared for another target fails the build before anything is emitted", () => {
	const space = workspace();
	const pack = runtimelessPack(space, DARWIN);
	const { status, stderr, trace } = build(space, pack, [
		"--target",
		"x86_64-unknown-linux-gnu",
	]);
	expect(status).not.toBe(0);
	for (const detail of [pack, DARWIN.target, "x86_64-unknown-linux-gnu"])
		expect(stderr).toContain(detail);
	expect(trace.counters.emissions ?? 0).toBe(0);
	expect(existsSync(space.output)).toBe(false);
});

describe("x86_64-unknown-linux-gnu build", () => {
	const ELF_EXECUTABLE = 2;
	const EM_X86_64 = 62;
	// The entry pulls the families out of their archives; the helpers stay unresolved.
	const LINUX = {
		target: "x86_64-unknown-linux-gnu",
		...linuxPackBaseline("x86_64-unknown-linux-gnu"),
		linkArgs: ["--entry=mal_app_main", "--unresolved-symbols=ignore-all"],
	};
	const linuxBuild = (space: ReturnType<typeof workspace>) =>
		build(space, runtimelessPack(space, LINUX), ["--target", "x86_64-unknown-linux-gnu"]);

	test("--target emits x86-64 ELF families and links them in symbol order", () => {
		const space = workspace();
		const { status, stderr, trace } = linuxBuild(space);
		expect(status, stderr).toBe(0);
		expect(trace.counters.emissions).toBe(trace.families.length);
		const tools = trace.launches.map((launch) => path.basename(launch.argv[0]!));
		expect(tools).toEqual([LINKER_EXECUTABLE]);
		const argv = trace.launches[0]!.argv;
		const order = readFileSync(argv[argv.indexOf("--symbol-ordering-file") + 1]!, "utf8")
			.trim()
			.split("\n");
		const helpers = ["left.js#left", "right.js#right"];
		const symbols = helpers.map((id) => {
			const family = trace.families.find(
				(family) => family.id === id && family.action === "emitted",
			);
			expect(family?.symbol, id).toEqual(expect.any(String));
			return family!.symbol;
		});
		expect(new Set(symbols).size).toBe(helpers.length);
		expect(order).toEqual(expect.arrayContaining(symbols));
		const executable = readElf(readFileSync(space.output));
		expect(executable.type).toBe(ELF_EXECUTABLE);
		expect(executable.machine).toBe(EM_X86_64);
		const address = new Map(
			executable.symbols.map((symbol) => [symbol.name, symbol.value]),
		);
		const placed = order.map((symbol) => address.get(symbol));
		expect(
			placed.every((value) => value !== undefined && value > 0),
			order.join(" "),
		).toBe(true);
		expect(placed).toEqual([...placed].sort((left, right) => left! - right!));
	});

	test("an x86-64 executable is kept while its bytes match and linked again once they differ", () => {
		const space = workspace();
		expect(linuxBuild(space).status).toBe(0);
		const linked = readFileSync(space.output);
		const kept = linuxBuild(space);
		expect(kept.status, kept.stderr).toBe(0);
		expect(kept.trace.mode).toBe("unchanged");
		expect(kept.trace.counters.linkJobs).toBe(0);
		const damaged = Buffer.from(linked);
		damaged[damaged.length - 1] = damaged[damaged.length - 1]! ^ 0xff;
		writeFileSync(space.output, damaged);
		const relinked = linuxBuild(space);
		expect(relinked.status, relinked.stderr).toBe(0);
		expect(relinked.trace.mode).toBe("relinked");
		expect(relinked.trace.counters).toMatchObject({ emissions: 0, linkJobs: 1 });
		expect(readFileSync(space.output).equals(linked)).toBe(true);
	});
});

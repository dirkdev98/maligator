import { spawnSync } from "node:child_process";
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { MODULE_BODY } from "../../src/compiler/graph.ts";
import { Op } from "../../src/compiler/ir.ts";
import { runtime } from "../../src/compiler/runtime-operations.ts";
import { prepareRunner, runnerForImage } from "../../src/runtime-pack/runner.ts";
import { analyzeProgram } from "../compiler/program.ts";
import { INTEGER_SWITCHES } from "./integer-switches.ts";
import { buildsNative, preparedPack } from "./support.ts";

const repositoryRoot = path.resolve(import.meta.dirname, "../..");
const cli = path.join(repositoryRoot, "src/driver/cli.ts");
const fixture = path.join(repositoryRoot, "bench/poc/fixtures/two-function");
const INPUTS = [["7"], ["0"], ["-1"], ["1.5"], ["2147483647"], ["abc"], []];

/** Closures over owner bindings and loop iterations, with their names, lengths and receivers. */
const CLOSURES = `import { left } from "./left.js"
const n = Number(process.argv[2])
const scale = left(2)
const reads = []
for (let i = 0; i < 3 && reads.push(() => i * scale + n); i++) {}
const point = {
  x: n,
  sum() { return this.x + scale },
  get twice() { return this.x * 2 },
  set twice(value) { this.x = value / 2 },
}
point.twice = n + 4
const add = (a, b = 1) => a + b + scale
const Obj = point.constructor
const accessor = Obj.getOwnPropertyDescriptor(point, Obj.keys(point)[2])
console.log(reads[0](), reads[1](), reads[2](), point.sum(), point.twice, add(n), add.name, add.length)
console.log(accessor.get.name, accessor.set.name, point.sum.name, [3, 1, 2].map((value) => value * scale).join())
`;

/** A caught throw two calls below a getter that a closure reads, in another module. */
const NESTED = `function inner(x) {
	const missing = x > 1 ? undefined : { v: x };
	return missing.v;
}

export function outer(x) {
	return inner(x + 1) * 2;
}
`;
const CAUGHT = `import { outer } from "./nested.js"
const holder = {
  get value() {
    return outer(Number(process.argv[2]))
  },
}
function makeReader(target) {
  return () => target.value
}
const read = makeReader(holder)
try {
  console.log(read())
} catch (error) {
  console.log(error.stack)
}
`;

/** Asks for each answer of `typeof`, and for any other, of a value of each kind. */
const KINDS = `
const values = [undefined, null, {}, [1], true, 2.5, "text", Symbol.iterator, 3n, () => 1, new Proxy(class {}, {})]
for (const x of values)
  console.log(
    typeof x === "undefined", typeof x === "object", typeof x === "boolean", typeof x === "number",
    typeof x === "string", typeof x === "symbol", typeof x === "bigint", typeof x === "function",
    typeof x !== "object", "function" != typeof x, x === "text", x !== "text",
  )
`;

const NUMBER_VERSIONS = `
function compare(x, y) {
  if (x === null || x === undefined) return 5
  if (y === null || y === undefined) return 6
  if (typeof x === "symbol") return 7
  if (typeof y === "symbol") return 8
  return x > y ? 1 : x < y ? -1 : 0
}
const values = [1, 2.5, "3", null]
const results = []
for (let i = 0; i < values.length; i++)
  for (let j = 0; j < values.length; j++) {
    const a = values[i], b = values[j]
    if (a !== b) results.push(compare(a, b))
    else results.push(compare(b, a))
  }
console.log(results.join())
`;

/**
 * The frames of a stack trace that lie in the modules under `source`, as the function
 * name and the location from `source`.
 */
function programFrames(trace: string, source: string): Array<string> {
	const root = `${pathToFileURL(realpathSync(source)).href}/`;
	const frames: Array<string> = [];
	for (const line of trace.split("\n")) {
		const match = /^\s+at (?:(.+) \()?(file:\/\/[^)]+)\)?$/.exec(line);
		if (!match?.[2]?.startsWith(root)) continue;
		// The runtime names an anonymous function `<anonymous>` where Node prints no name.
		const name = match[1] === "<anonymous>" ? undefined : match[1];
		frames.push(`${name ?? ""} ${match[2].slice(root.length)}`.trim());
	}
	return frames;
}

interface BuildTrace {
	readonly mode: string;
	readonly counters: Record<string, number>;
	readonly families: ReadonlyArray<{ id: string; action: string }>;
}

const scratch: Array<string> = [];
afterAll(() => {
	for (const directory of scratch) rmSync(directory, { recursive: true, force: true });
});

function workspace() {
	const root = mkdtempSync(path.join(tmpdir(), "mal-poc-portable-"));
	scratch.push(root);
	const source = path.join(root, "source");
	cpSync(fixture, source, { recursive: true });
	mkdirSync(path.join(root, "out"));
	return {
		root,
		source,
		store: path.join(root, "store"),
		image: path.join(root, "out", "app.image"),
		executable: path.join(root, "out", "app"),
	};
}

type Workspace = ReturnType<typeof workspace>;

function build(space: Workspace, output: string, args: ReadonlyArray<string>) {
	const traceFile = path.join(
		space.root,
		`trace-${Math.random().toString(36).slice(2)}.json`,
	);
	const result = spawnSync(
		process.execPath,
		[
			cli,
			"build",
			path.join(space.source, "main.js"),
			"-o",
			output,
			"--store",
			space.store,
			"--trace",
			traceFile,
			...args,
		],
		{ encoding: "utf8" },
	);
	return {
		status: result.status,
		stderr: result.stderr,
		trace: existsSync(traceFile)
			? (JSON.parse(readFileSync(traceFile, "utf8")) as BuildTrace)
			: undefined,
	};
}

/** A portable build that fails if it enters the native encoder, the pack reader or the linker. */
function buildImage(space: Workspace, args: ReadonlyArray<string> = []) {
	return build(space, space.image, [
		"--product",
		"portable",
		"--fault",
		"refuse-native-output",
		...args,
	]);
}

function run(command: string, args: ReadonlyArray<string>) {
	const result = spawnSync(command, args, { encoding: "utf8" });
	return { stdout: result.stdout, status: result.status };
}

function emittedFamilies(trace: BuildTrace | undefined): Array<string> {
	return (trace?.families ?? [])
		.filter((family) => family.action === "emitted")
		.map((family) => family.id);
}

function editLeft(space: Workspace) {
	writeFileSync(
		path.join(space.source, "left.js"),
		"export function left(n) { return n + 3 }\n",
	);
}

describe.skipIf(!buildsNative)("portable two-function image", () => {
	let pack = "";
	let runners: ReturnType<typeof prepareRunner>;
	// The runner links with the runtime pack once; building an image compiles and links nothing.
	beforeAll(() => {
		pack = preparedPack();
		runners = prepareRunner(pack);
	}, 30 * 60_000);

	function runImage(space: Workspace, args: ReadonlyArray<string>) {
		return run(runnerForImage(runners, readFileSync(space.image)), [
			space.image,
			...args,
		]);
	}

	test("an image built from an empty store with native output refused runs as Node does", () => {
		const space = workspace();
		const { status, stderr } = buildImage(space, ["--workers", "2"]);
		expect(status, stderr).toBe(0);
		for (const args of INPUTS) {
			expect(runImage(space, args), args.join(" ")).toEqual(
				run(process.execPath, [path.join(space.source, "main.js"), ...args]),
			);
		}
	});

	test("CommonJS JSON preserves own properties and shared mutable exports", () => {
		const space = workspace();
		const data = JSON.stringify(
			Object.fromEntries([
				...Array.from({ length: 68 }, (_, index) => [
					`part-${index}`,
					{ label: "spoke", flags: [true, null, false] },
				]),
				["__proto__", { label: "own" }],
			]),
		);
		writeFileSync(path.join(space.source, "package.json"), '{"type":"commonjs"}');
		writeFileSync(path.join(space.source, "primary.json"), data);
		writeFileSync(
			path.join(space.source, "fallback.json"),
			`${" ".repeat(2048)}{"values":[-0,1e309,"\\ud800"]}`,
		);
		const main = path.join(space.source, "main.js");
		writeFileSync(
			main,
			`
const primary = require("./primary.json");
const part = primary["part-67"];
part.flags.push("added");
const { values } = require("./fallback.json");
console.log(
	primary === require("./primary.json"),
	Object.getPrototypeOf(primary) === Object.prototype,
	Object.hasOwn(primary, "__proto__"), primary.__proto__.label,
	Object.keys(primary).at(-1), part.label, JSON.stringify(part.flags),
	Object.is(values[0], -0), values[1] === Infinity, values[2].charCodeAt(0)
);
`,
		);
		const expected = run(process.execPath, [main]);
		expect(expected.status).toBe(0);
		const portable = buildImage(space);
		expect(portable.status, portable.stderr).toBe(0);
		const native = build(space, space.executable, ["--pack", pack, "--precise-roots"]);
		expect(native.status, native.stderr).toBe(0);
		const runner = runnerForImage(runners, readFileSync(space.image));
		for (const [command, args] of [
			[runner, [space.image]],
			[space.executable, []],
		] as const) {
			const result = spawnSync(command, args, {
				encoding: "utf8",
				env: {
					...process.env,
					MAL_GC_STRESS: "1",
					MAL_GC_VERIFY: "1",
					MAL_GC_AT_EXIT: "1",
				},
				timeout: 30_000,
			});
			expect(result.error).toBeUndefined();
			expect(result.status, result.stderr).toBe(expected.status);
			expect(result.stdout).toBe(expected.stdout);
		}
	});

	test.each([
		["closures, methods, accessors and per-iteration loop closures", CLOSURES, INPUTS],
		["tests of what a value is", KINDS, [[]]],
		["switches over integers", INTEGER_SWITCHES, [[]]],
		["calls that a native build gives a Number version", NUMBER_VERSIONS, [[]]],
	] as const)("%s in an image run as Node does", (_, program, inputs) => {
		const space = workspace();
		const main = path.join(space.source, "main.js");
		writeFileSync(main, program);
		const { status, stderr } = buildImage(space);
		expect(status, stderr).toBe(0);
		for (const args of inputs) {
			expect(runImage(space, args), args.join(" ")).toEqual(
				run(process.execPath, [main, ...args]),
			);
		}
	});

	test("a runner refuses an image whose operation has part of a group of operands", () => {
		const space = workspace();
		const main = "console.log(process.argv instanceof Array)\n";
		writeFileSync(path.join(space.source, "main.js"), main);
		const { status, stderr } = buildImage(space);
		expect(status, stderr).toBe(0);
		expect(runImage(space, [])).toMatchObject({ stdout: "true\n", status: 0 });

		const { op } = analyzeProgram(new Map([["main.js", main]]), "main.js")
			.get("main.js")!
			.family(MODULE_BODY);
		const image = readFileSync(space.image);
		// The first operand column follows the operation codes.
		const operands = image.indexOf(op) + op.length;
		const at = operands + 4 * op.indexOf(Op.Runtime);
		expect(image.readInt32LE(at)).toBe(runtime("instanceOf"));
		image.writeInt32LE(runtime("evalDeclarations"), at);
		writeFileSync(space.image, image);
		const refused = spawnSync(runnerForImage(runners, image), [space.image], {
			encoding: "utf8",
		});
		expect(refused.stderr).toContain("wrong number of operands");
		expect(refused.signal).toBeNull();
	});

	test("a caught error's stack in an image names each frame's function, file, line and column as Node does", () => {
		const space = workspace();
		const main = path.join(space.source, "main.js");
		writeFileSync(path.join(space.source, "nested.js"), NESTED);
		writeFileSync(main, CAUGHT);
		const { status, stderr } = buildImage(space);
		expect(status, stderr).toBe(0);
		const frames = programFrames(runImage(space, ["7"]).stdout, space.source);
		expect(frames).not.toHaveLength(0);
		expect(frames).toEqual(
			programFrames(run(process.execPath, [main, "7"]).stdout, space.source),
		);
	});

	test("editing left changes the image's output and re-emits only left", () => {
		const space = workspace();
		expect(buildImage(space).status).toBe(0);
		expect(runImage(space, ["7"]).stdout).toBe("8 14\n");
		editLeft(space);
		const { status, stderr, trace } = buildImage(space);
		expect(status, stderr).toBe(0);
		expect(emittedFamilies(trace)).toEqual(["left.js#left"]);
		expect(runImage(space, ["7"]).stdout).toBe("10 14\n");
	});

	test("native and portable builds share a store without reusing each other's families", () => {
		const space = workspace();
		const native = ["--pack", pack];
		expect(build(space, space.executable, native).status).toBe(0);
		const { status, stderr, trace } = buildImage(space);
		expect(status, stderr).toBe(0);
		expect(trace).toBeDefined();
		expect(trace!.families.length).toBeGreaterThan(0);
		expect(emittedFamilies(trace)).toHaveLength(trace!.families.length);
		expect(runImage(space, ["7"]).stdout).toBe("8 14\n");
		expect(build(space, space.executable, native).trace?.mode).toBe("unchanged");
	});
});

// A portable build reads no pack and links nothing, so it needs neither on any host.
test.skipIf(!buildsNative)(
	"the differential CLI rejects matching stdout from signalled processes",
	() => {
		const directory = mkdtempSync(path.join(tmpdir(), "mal-diff-compiled-"));
		try {
			const fixture = path.join(directory, "fixture.mjs");
			writeFileSync(fixture, 'process.kill(process.pid, "SIGKILL");');
			const result = spawnSync(process.execPath, ["scripts/diff-compiled.ts", fixture], {
				cwd: repositoryRoot,
				encoding: "utf8",
				env: { ...process.env, TMPDIR: directory },
				timeout: 240_000,
				killSignal: "SIGKILL",
			});
			expect(result.status, result.stderr).toBe(1);
			expect(result.stdout).toContain("DIVERGENCE");
			expect(result.stdout).toContain("compiled: SIGKILL");
			expect(result.stdout).toContain("interpreter: SIGKILL");
			expect(readdirSync(directory)).toEqual(["fixture.mjs"]);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	},
	300_000,
);

describe("portable image rebuilds", () => {
	test("an unchanged image rebuild does no work and keeps the image", () => {
		const space = workspace();
		expect(buildImage(space).status).toBe(0);
		const before = readFileSync(space.image);
		const { status, stderr, trace } = buildImage(space);
		expect(status, stderr).toBe(0);
		expect(trace?.mode).toBe("unchanged");
		expect(trace?.counters).toMatchObject({
			bodyOpens: 0,
			parses: 0,
			portableEmissions: 0,
			jobs: 0,
			workerLaunches: 0,
			imageWrites: 0,
		});
		expect(readFileSync(space.image).equals(before)).toBe(true);
	});

	test("a missing image is reassembled from stored records without emitting", () => {
		const space = workspace();
		expect(buildImage(space).status).toBe(0);
		const before = readFileSync(space.image);
		rmSync(space.image);
		const { status, stderr, trace } = buildImage(space);
		expect(status, stderr).toBe(0);
		expect(trace?.counters).toMatchObject({
			parses: 0,
			portableEmissions: 0,
			jobs: 0,
			imageWrites: 1,
		});
		expect(readFileSync(space.image).equals(before)).toBe(true);
	});
});

describe.skipIf(!buildsNative)("native build beside the portable encoder", () => {
	let pack = "";
	beforeAll(() => {
		pack = preparedPack();
	}, 30 * 60_000);

	test("a native build succeeds with the portable encoder and image writer refused", () => {
		const space = workspace();
		const { status, stderr } = build(space, space.executable, [
			"--pack",
			pack,
			"--fault",
			"refuse-portable-output",
		]);
		expect(status, stderr).toBe(0);
		expect(run(space.executable, ["7"]).stdout).toBe("8 14\n");
	});
});

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { analyzeModule } from "../../src/compiler/analyzed-module.ts";
import { emitFamily } from "../../src/compiler/compile.ts";
import { familyInputs } from "../../src/compiler/facts.ts";
import { planFamily } from "../../src/compiler/plan.ts";
import { verifySsa } from "../../src/compiler/verify-ssa.ts";
import { prepareRunner, runnerForImage } from "../../src/runtime-pack/runner.ts";
import { buildsNative, hostTarget, preparedPack } from "../poc/support.ts";
import { repositoryRoot, sha256 } from "./program.ts";

const cli = path.join(repositoryRoot, "src/driver/cli.ts");

/**
 * Every call in a protected or coroutine body ends a block, so these bodies are
 * chains of thousands of blocks. The compiler once resolved values along such a
 * chain by recursing per block and overflowed its own stack from about a thousand
 * statements on the coordinator thread, whose stack is the smallest.
 */
const STATEMENTS = 4096;
const logs = Array.from(
	{ length: STATEMENTS },
	(_, index) => `console.log(${index})`,
).join("\n");
// A value read after the chain resolves through one join per statement.
const joins = (count: number) =>
	Array.from(
		{ length: count },
		(_, index) => `if (x > ${index % 13}) x = x - 1; else x = x + 2;`,
	).join("\n");

const PROGRAMS = {
	"top-level await": `await Promise.resolve(0)\n${logs}\n`,
	"an async function awaiting inside try/finally": `async function main() {
  try {
    await Promise.resolve(0)
${logs}
  } finally {
    console.log("finally")
  }
}
await main()
`,
	"a loop whose body awaits": `async function main() {
  for (let i = 0; i < 2; i++) {
    await Promise.resolve(i)
${logs}
  }
}
main()
`,
	"a generator yielding inside try/finally": `function* steps() {
  try {
    yield 0
${logs}
  } finally {
    console.log("finally")
  }
}
for (const step of steps()) console.log("step", step)
`,
	"an async function reading values defined before a chain of joins": `async function main(n) {
  const base = n * 2
  let x = n
  try {
    await Promise.resolve(0)
${joins(STATEMENTS)}
  } finally {
    console.log(base, x)
  }
  await null
  console.log(base + x)
}
main(Number(process.argv[2] ?? 5))
`,
	"a function that calls itself hundreds of times": `function main(n, depth) {
  let x = n
${joins(STATEMENTS)}
  return depth === 0 ? x : x + main(n + 1, depth - 1)
}
console.log(main(Number(process.argv[2] ?? 5), 400))
`,
	"a function reading a parameter that no immediate counts to": `function last(${Array.from(
		{ length: STATEMENTS + 1 },
		(_, index) => `p${index}`,
	).join(", ")}) {
  return p${STATEMENTS}
}
const many = Array.from({ length: ${STATEMENTS + 1} }, (_, index) => index)
console.log(last(...many), last(0))
`,
};

const scratch: Array<string> = [];
afterAll(() => {
	for (const directory of scratch) rmSync(directory, { recursive: true, force: true });
});

function workspace(source: string) {
	const root = mkdtempSync(path.join(tmpdir(), "mal-long-bodies-"));
	scratch.push(root);
	const directory = path.join(root, "source");
	mkdirSync(directory);
	writeFileSync(path.join(directory, "package.json"), '{ "type": "module" }\n');
	const entry = path.join(directory, "main.js");
	writeFileSync(entry, source);
	return { root, entry };
}

/** Builds on the coordinator thread alone, as `--workers 0` does. */
function build(
	space: ReturnType<typeof workspace>,
	output: string,
	args: ReadonlyArray<string>,
) {
	return spawnSync(
		process.execPath,
		[
			cli,
			"build",
			space.entry,
			"-o",
			output,
			"--store",
			path.join(space.root, "store"),
			"--workers",
			"0",
			...args,
		],
		{ encoding: "utf8" },
	);
}

function run(command: string, args: ReadonlyArray<string>) {
	const result = spawnSync(command, args, { encoding: "utf8", timeout: 30_000 });
	return { stdout: result.stdout, status: result.status };
}

/** `main` of a module holding `source`, with the inputs its own module provides. */
function family(source: string) {
	const module = analyzeModule("main.js", "dependency", source, { digest: sha256 });
	const summary = module.outline.families.find((entry) => entry.name === "main")!;
	return { module, inputs: familyInputs(module.outline, summary, false)!.inputs };
}

/**
 * Expects `stage`, timed alone, to take under 24 times as long on a body of `count * 8`
 * joins as on one of `count`. Near-linear work grows about eightfold to twelvefold and
 * quadratic work about sixty-fourfold. CI runners take up to ten times as long as a
 * laptop on these bodies, so a ratio holds where a fixed bound does not. Other work on
 * the runner only ever adds time, so the fastest sample of each size counts and a ratio
 * over the limit is sampled again.
 */
function expectNearLinearGrowth(
	stage: (count: number) => () => void,
	count: number,
): void {
	const time = (joinCount: number) => {
		const run = stage(joinCount);
		const started = performance.now();
		run();
		return performance.now() - started;
	};
	time(count);
	let large = Infinity;
	let small = Infinity;
	for (let sample = 0; sample < 3 && !(large / small < 24); sample++) {
		large = Math.min(large, time(count * 8));
		small = Math.min(small, time(count));
	}
	expect(large / small).toBeLessThan(24);
}

/**
 * The handler of a protected body has a predecessor for every block that may throw,
 * at the end of a dominator chain as long as the body. Dominators computed by
 * walking each predecessor's chain take quadratic time there: seconds at 16,384 joins.
 */
test("verifying a protected body of joins grows near-linearly with its length", () => {
	const verification = (count: number) => {
		const ir = analyzeModule(
			"main.js",
			"dependency",
			`export async function main(n) {
  let x = n
  try {
    await null
${joins(count)}
  } finally {
    console.log(x)
  }
}
`,
			{ digest: sha256 },
		).family("main");
		return () => verifySsa(ir);
	};
	expectNearLinearGrowth(verification, 2_048);
}, 120_000);

/**
 * Lowering the awaits rewrites the reads of `x` and `base` that follow them, and each
 * join leaves a phi that forwards to the one before it. Following those forwards from
 * every read without shortening them took most of a minute at 16,384 joins.
 */
test("planning an async body of joins between awaits grows near-linearly with its length", () => {
	const planning = (count: number) => {
		const { module, inputs } = family(`export async function main(n) {
  const base = n * 2
  let x = n
  try {
    await null
${joins(count)}
  } finally {
    console.log(base, x)
  }
  await null
  console.log(base + x)
}
`);
		return () => planFamily(module, "main", inputs);
	};
	expectNearLinearGrowth(planning, 2_048);
}, 180_000);

/**
 * Each exceptional edge passes the current `x` to the handler, and those edges are
 * laid out after the body, so every phi of `x` keeps a register until the end. A
 * register's holders were all tested for overlap against each value placed after
 * them: half a minute at 32,768 joins.
 */
test("emitting a protected body of joins grows near-linearly with its length", () => {
	const emission = (count: number) => {
		const { module, inputs } = family(`export function main(n) {
  let x = n
  try {
${joins(count)}
  } finally {
    console.log(x)
  }
}
`);
		return () =>
			emitFamily(module, "main", inputs, {
				arch: "arm64",
				minimumOs: "15.0",
				sdk: "15.0",
			});
	};
	expectNearLinearGrowth(emission, 4_096);
}, 240_000);

describe.skipIf(!buildsNative)("bodies of thousands of statements", () => {
	let pack = "";
	let runners: ReturnType<typeof prepareRunner>;
	beforeAll(() => {
		pack = preparedPack();
		runners = prepareRunner(pack);
	}, 30 * 60_000);

	test.each(Object.entries(PROGRAMS))(
		"%s builds and prints what Node prints, natively and as a portable image",
		(_, source) => {
			const space = workspace(source);
			const node = run(process.execPath, [space.entry]);
			expect(node.status).toBe(0);

			const executable = path.join(space.root, "app");
			const native = build(space, executable, ["--pack", pack]);
			expect(native.status, native.stderr).toBe(0);
			expect(run(executable, [])).toEqual(node);

			const image = path.join(space.root, "app.image");
			const portable = build(space, image, ["--product", "portable"]);
			expect(portable.status, portable.stderr).toBe(0);
			expect(run(runnerForImage(runners, readFileSync(image)), [image])).toEqual(node);
		},
		120_000,
	);
});

function wideClosure(count: number): string {
	const names = Array.from({ length: count }, (_, index) => `v${index}`);
	return `function capture(${names.join(", ")}) {
  return () => [${names.join(", ")}]
}
const seed = Number(process.argv[2])
const inputs = Array.from({ length: ${count} }, (_, index) => seed + index)
const read = capture(...inputs)
const values = read()
console.log(values.length, values.reduce((sum, value) => sum + value, 0))
`;
}

describe.skipIf(!buildsNative)("capture vectors at the target's address limit", () => {
	let pack: string;
	beforeAll(() => {
		pack = preparedPack();
	}, 30 * 60_000);

	test.each(
		[4094, 5001].flatMap((count) =>
			(["linear-scan", "spill-only"] as const).map((allocation) => ({
				count,
				allocation,
			})),
		),
	)(
		"$count captures with $allocation",
		({ count, allocation }) => {
			const space = workspace(wideClosure(count));
			const executable = path.join(space.root, "app");
			const result = build(space, executable, [
				"--pack",
				pack,
				"--allocation",
				allocation,
			]);
			if (hostTarget !== "x86_64-unknown-linux-gnu") {
				expect(result.status).toBe(1);
				expect(result.stderr).toContain("unsupported capture vector of 4094 slots");
				return;
			}

			const args = ["7"];
			const node = run(process.execPath, [space.entry, ...args]);
			expect(node.status).toBe(0);
			expect(result.status, result.stderr).toBe(0);
			expect(run(executable, args)).toEqual(node);
		},
		120_000,
	);
});

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { cliBuild, matchesOracle, oracle } from "../../bench/poc/scaling/harness.ts";
import type { CliBuild } from "../../bench/poc/scaling/harness.ts";
import { sha256 } from "../../src/store/store.ts";
import {
	buildsNative,
	linkCommand,
	preparedPack,
	removeProjects,
	scratchRoot,
	storeName,
} from "./support.ts";

afterAll(removeProjects);

/** `main` imports `a` and `b`, which import `x` and `y`: which of `x` and `y` is found first depends on which reply arrives first. */
const DIAMOND: Record<string, string> = {
	"package.json": '{ "type": "module" }\n',
	"main.js": [
		'import { a } from "./a.js";',
		'import { b } from "./b.js";',
		"const n = Number(process.argv[2]);",
		"console.log(a(n), b(n));",
		"",
	].join("\n"),
	"a.js": 'import { x } from "./x.js";\nexport function a(n) {\n\treturn x(n) + 1;\n}\n',
	"b.js": 'import { y } from "./y.js";\nexport function b(n) {\n\treturn y(n) * 3;\n}\n',
	"x.js": "export function x(n) {\n\treturn n * 2;\n}\n",
	"y.js": "export function y(n) {\n\treturn n + 5;\n}\n",
};

/** ESM evaluation order of the diamond: every module after the modules it imports, in import order. */
const EVALUATION_ORDER = ["x.js", "a.js", "y.js", "b.js", "main.js"];

interface Run {
	readonly result: CliBuild;
	readonly store: string;
	readonly output: string;
	/** Which of `a` and `b` finished compiling first. */
	readonly first: string;
}

function writeDiamond(): string {
	const source = path.join(scratchRoot(), "source");
	mkdirSync(source);
	for (const [file, text] of Object.entries(DIAMOND))
		writeFileSync(path.join(source, file), text);
	return source;
}

/**
 * Builds on the coordinator alone, each in a fresh store, with a seeded job order until
 * both completion orders were seen. Without helpers the seed alone decides which import
 * compiles first; seeded delays on helpers left that to the machine's timing, and a
 * loaded or slow machine could show one order for every seed.
 */
function buildBothOrders(source: string, pack: string): Map<string, Run> {
	const runs = new Map<string, Run>();
	for (let seed = 1; seed <= 24 && runs.size < 2; seed++) {
		const root = path.join(path.dirname(source), `seed-${seed}`);
		mkdirSync(path.join(root, "out"), { recursive: true });
		const store = path.join(root, "store");
		const output = path.join(root, "out", "app");
		const result = cliBuild({
			entry: path.join(source, "main.js"),
			output,
			store,
			pack,
			traceFile: path.join(root, "trace.json"),
			args: ["--workers", "0", "--perturb", String(seed)],
		});
		expect(result.status, result.stderr).toBe(0);
		const settled = result
			.trace!.jobs.filter((job) => job.type === "compile")
			.map((job) => job.module)
			.filter((module) => module === "a.js" || module === "b.js");
		if (!runs.has(settled[0]!))
			runs.set(settled[0]!, { result, store, output, first: settled[0]! });
	}
	expect([...runs.keys()].sort()).toEqual(["a.js", "b.js"]);
	return runs;
}

function orderedInputs(run: Run) {
	const command = linkCommand(run.result, run.store)!;
	return {
		archives: command.archives.map(storeName),
		order: readFileSync(command.orderFile, "utf8"),
	};
}

describe.skipIf(!buildsNative)("link order", () => {
	let pack = "";
	let source = "";
	let runs: Map<string, Run>;
	beforeAll(() => {
		pack = preparedPack();
		source = writeDiamond();
		runs = buildBothOrders(source, pack);
	}, 30 * 60_000);

	test("the linker receives the same archives and order file whichever import finishes first", () => {
		expect(orderedInputs(runs.get("b.js")!)).toEqual(orderedInputs(runs.get("a.js")!));
	});

	test("link order is module evaluation order", () => {
		for (const run of runs.values()) {
			const moduleOf = new Map(
				run.result.trace!.families.map((family) => [
					family.symbol,
					family.id.split("#")[0]!,
				]),
			);
			const symbols = readFileSync(linkCommand(run.result, run.store)!.orderFile, "utf8")
				.trim()
				.split("\n");
			const modules = symbols.map((symbol) => moduleOf.get(symbol)!);
			expect(modules.filter((module, index) => module !== modules[index - 1])).toEqual(
				EVALUATION_ORDER,
			);
		}
	});

	test("both completion orders produce the same executable, which prints what Node prints", () => {
		const [first, second] = [runs.get("a.js")!, runs.get("b.js")!];
		expect(sha256(readFileSync(second.output))).toBe(sha256(readFileSync(first.output)));
		const expected = oracle(path.join(source, "main.js"), [["7"], ["-3"], ["0"]]);
		for (const run of [first, second])
			expect(matchesOracle(run.output, expected).ok).toBe(true);
	});
});

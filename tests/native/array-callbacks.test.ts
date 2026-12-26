import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	buildNativeBinaryResult,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

/**
 * Owner: G2, one call decision for the Array methods that take a callback. A builtin
 * resolves its callback once and calls the entry that takes what it passes.
 */

const outDir = mkdtempSync(join(tmpdir(), "mal-array-callbacks-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

const BEHAVIOR = "tests/local/array-callbacks.js";
const NUMBERS_BEHAVIOR = "tests/local/array-callback-numbers.js";
const SELECTION = "tests/local/array-callback-selection.js";

const VISITS = [
	"map",
	"filter",
	"forEach",
	"some",
	"every",
	"find",
	"findIndex",
	"findLast",
	"findLastIndex",
	"flatMap",
	"from",
];
const NUMBERS = ["reduce", "reduceRight", "sort", "toSorted"];

/** On x86-64 C can name two of the three registers that take boxed arguments. */
const threeRegisters = process.arch === "arm64";

/** How C called each function of a program that has an underscore in its name. */
function buildSelection(fixture: string, primordials: "mutable" | "locked"): string {
	return buildNativeBinaryResult({
		fixture,
		name: `${basename(fixture, ".js")}-${primordials}`,
		outDir,
		mainFile: "tests/fixtures/array-callbacks/main.c",
		config: resolveBuildConfig({
			engine: { primordials, eval: false, realms: false },
		}),
	}).binaryPath;
}

function selections(
	binary: string,
	env: Readonly<Record<string, string>> = {},
): {
	entries: Map<string, string>;
	printed: string;
} {
	const lines = runToStdout(binary, { env }).trimEnd().split("\n");
	const noted = lines.filter((line) => /^\w+_\w+: /.test(line));
	return {
		entries: new Map(noted.map((line) => line.split(": ") as [string, string])),
		printed: `${lines.slice(0, lines.length - noted.length).join("\n")}\n`,
	};
}

describe.each(["mutable", "locked"] as const)(
	"a builtin calls its callback through one resolved entry under %s primordials",
	(primordials) => {
		let entries: Map<string, string>;
		let printed: string;
		beforeAll(() => {
			({ entries, printed } = selections(buildSelection(SELECTION, primordials)));
		});

		test.each(VISITS)("%s passes its arguments in registers", (method) => {
			expect(entries.get(`${method}_selected`)).toBe("registers");
			// A builtin resolves the value it gets, so nothing has to be known of it.
			expect(entries.get(`${method}_unknown`)).toBe("registers");
		});

		test.each(NUMBERS)("%s passes Numbers to a function the compiler found", (method) => {
			expect(entries.get(`${method}_selected`)).toBe("numbers");
			expect(entries.get(`${method}_unknown`)).toBe("registers");
		});

		test("fromAsync resolves its mapper for each resumption", () => {
			expect(entries.get("fromAsync_selected")).toBe("prepared");
			expect(entries.get("fromAsync_unknown")).toBe("prepared");
		});

		test.each([...VISITS, ...NUMBERS, "fromAsync"])(
			"%s leaves a Proxy to the ordinary call",
			(method) => {
				expect(entries.get(`${method}_proxied`)).toBe("ordinary");
			},
		);

		test.runIf(primordials === "mutable")(
			"a builtin that was replaced calls nothing itself",
			() => {
				expect(printed).toBe(nodeReferenceOutput([SELECTION]));
				expect(entries.has("replaced_callback")).toBe(false);
			},
		);

		test.each([
			["map_readsThree", threeRegisters ? "registers" : "prepared"],
			["map_readsArguments", threeRegisters ? "registers" : "prepared"],
			["map_rest", threeRegisters ? "registers" : "prepared"],
			["map_bound", "registers"],
			["reduce_readsFour", "prepared"],
			["reduce_strings", "registers"],
			["reduce_mixed", "numbers registers"],
			["reduce_index", "numbers"],
			["sort_fields", "registers"],
			["map_async", "ordinary"],
			["map_generator", "ordinary"],
			["map_sloppy", "registers"],
			["sort_sloppy", "numbers"],
		])("%s is called with %s", (name, entry) => {
			expect(entries.get(name)).toBe(entry);
		});

		test("a TypedArray method keeps its own call", () => {
			expect(entries.get("typed_map")).toBe("ordinary");
			expect(entries.get("typed_reduce")).toBe("ordinary");
		});
	},
);

/** Has a program pass each callback behind a Proxy, which only the ordinary call enters. */
const ORDINARY_CALLS = { MAL_ORDINARY_CALLS: "1" };

const NUMERIC_CALLBACKS = [
	"add_plain",
	"add_weighed",
	"add_captured",
	"add_checked",
	"add_removing",
	"add_shrinking",
	"add_replacing",
	"add_collecting",
	"add_nested",
	"add_received",
	"add_partly",
	"order_plain",
	"order_kinds",
	"order_captured",
	"order_checked",
	"order_changing",
	"order_collecting",
	"order_nested",
];

describe("entry selection for numeric callbacks", () => {
	let binary: string;
	beforeAll(() => {
		binary = buildSelection(NUMBERS_BEHAVIOR, "mutable");
	});

	test("calls each numeric callback through its resolved entry", () => {
		const { entries } = selections(binary);
		expect([...entries.keys()].sort()).toEqual([...NUMERIC_CALLBACKS].sort());
		for (const [name, entry] of entries)
			if (name === "add_partly") expect(entry, name).toBe("registers");
			else expect(entry, name).toMatch(/^numbers/);
	});

	test("calls each numeric callback through ordinary dispatch behind a Proxy", () => {
		const { entries } = selections(binary, ORDINARY_CALLS);
		expect([...entries.keys()].sort()).toEqual([...NUMERIC_CALLBACKS].sort());
		for (const [name, entry] of entries) expect(entry, name).toBe("ordinary");
	});
});

describe("Array callbacks behave as in Node, through any entry and the ordinary call", () => {
	const reference = (program: string) => nodeReferenceOutput(["--expose-gc", program]);

	describe.each([BEHAVIOR, NUMBERS_BEHAVIOR])("%s", (fixture) => {
		test.each([
			["mutable", "conservative"],
			["mutable", "precise"],
			["locked", "conservative"],
		] as const)("under %s primordials with %s roots", (primordials, nativeStackRoots) => {
			const pair = buildBackendPairFromOneProgramImage({
				fixture,
				name: `${basename(fixture, ".js")}-${primordials}-${nativeStackRoots}`,
				outDir,
				mainFile: HOST_MAIN,
				nativeStackRoots,
				config: resolveBuildConfig({
					engine: { primordials, eval: false, realms: false },
				}),
			});
			const expected = reference(fixture);
			for (const binary of [pair.compiled, pair.interpreted])
				for (const env of [{}, STRESS_ENV, ORDINARY_CALLS])
					expect(
						runToStdout(binary, {
							env: { MAL_HOST_GC: "1", ...env },
							timeoutMs: 120_000,
						}),
					).toBe(expected);
		});
	});
});

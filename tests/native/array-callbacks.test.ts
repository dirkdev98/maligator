import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

/** How C called each function of the selection program that a builtin was given. */
function selections(): { entries: Map<string, string>; printed: string } {
	const { binaryPath } = buildNativeBinaryResult({
		fixture: SELECTION,
		name: "array-callback-selection",
		outDir,
		mainFile: "tests/fixtures/array-callbacks/main.c",
		config: resolveBuildConfig({
			engine: { primordials: "mutable", eval: false, realms: false },
		}),
	});
	const lines = runToStdout(binaryPath).trimEnd().split("\n");
	const noted = lines.filter((line) => /^\w+_\w+: /.test(line));
	return {
		entries: new Map(noted.map((line) => line.split(": ") as [string, string])),
		printed: `${lines.slice(0, lines.length - noted.length).join("\n")}\n`,
	};
}

describe("a builtin calls its callback through one resolved entry", () => {
	let entries: Map<string, string>;
	let printed: string;
	beforeAll(() => {
		({ entries, printed } = selections());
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
			expect(entries.get(`${method}_proxied`)).toBe("vector");
		},
	);

	test("a builtin that was replaced calls nothing through a prepared entry", () => {
		expect(printed).toBe(nodeReferenceOutput([SELECTION]));
	});

	test.each([
		["map_readsThree", "registers"],
		["map_readsArguments", "registers"],
		["map_rest", "registers"],
		["map_bound", "registers"],
		["reduce_readsFour", "vector"],
		["reduce_strings", "registers"],
		["reduce_mixed", "numbers registers"],
		["reduce_index", "numbers"],
		["sort_fields", "registers"],
	])("%s is called with %s", (name, entry) => {
		expect(entries.get(name)).toBe(entry);
	});

	test("a TypedArray method keeps its own call", () => {
		expect(entries.get("typed_map")).toBe("vector");
		expect(entries.get("typed_reduce")).toBe("vector");
	});
});

describe("Array callbacks behave as in Node", () => {
	const expected = nodeReferenceOutput(["--expose-gc", BEHAVIOR]);

	test.each([
		["mutable", "conservative"],
		["mutable", "precise"],
		["locked", "conservative"],
	] as const)("under %s primordials with %s roots", (primordials, nativeStackRoots) => {
		const pair = buildBackendPairFromOneProgramImage({
			fixture: BEHAVIOR,
			name: `array-callback-behavior-${primordials}-${nativeStackRoots}`,
			outDir,
			mainFile: HOST_MAIN,
			nativeStackRoots,
			config: resolveBuildConfig({ engine: { primordials, eval: false, realms: false } }),
		});
		for (const binary of [pair.compiled, pair.interpreted])
			for (const stress of [{}, STRESS_ENV])
				expect(
					runToStdout(binary, {
						env: { MAL_HOST_GC: "1", ...stress },
						timeoutMs: 120_000,
					}),
				).toBe(expected);
	});
});

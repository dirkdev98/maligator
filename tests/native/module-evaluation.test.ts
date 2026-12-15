import { expect, test } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	assertResultPass,
	buildNativeBinary,
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

test("module evaluation shares initialization, async dependencies, cycles and failures in native and wire execution", () => {
	const pair = buildBackendPairFromOneProgramImage({
		fixture: "tests/local/module-evaluation/entry.mjs",
		name: "module-evaluation",
		mainFile: HOST_MAIN,
	});
	for (const executable of [pair.compiled, pair.interpreted]) {
		const result = runToStdout(executable);
		assertResultPass(result);
		expect(result).toContain("RESULT 16/16");
	}
}, 300_000);

test.each([
	"ancestor-order",
	"sync-self",
	"deferred-entry",
	"for-await-entry",
	"captured-local-entry",
])(
	"%s preserves module evaluation ordering in both backends",
	(fixture) => {
		const pair = buildBackendPairFromOneProgramImage({
			fixture: `tests/local/module-evaluation/${fixture}.mjs`,
			name: `module-evaluation-${fixture}`,
			mainFile: HOST_MAIN,
		});
		for (const executable of [pair.compiled, pair.interpreted]) {
			const result = runToStdout(executable);
			assertResultPass(result);
			expect(result).toContain("RESULT 1/1");
		}
	},
	300_000,
);

test("a rejecting async dependency propagates while an earlier sibling remains pending", () => {
	const pair = buildBackendPairFromOneProgramImage({
		fixture: "tests/local/module-evaluation/rejection-order.mjs",
		name: "module-evaluation-rejection-order",
		mainFile: HOST_MAIN,
	});
	for (const executable of [pair.compiled, pair.interpreted]) {
		const result = runToStdout(executable);
		assertResultPass(result);
		expect(result).toContain("RESULT 1/1");
	}
}, 300_000);

test("an entry reads a live cyclic export after an early read throws in its owner graph", () => {
	const fixture = "tests/local/module-evaluation/cyclic-entry-reader.mjs";
	const executable = buildNativeBinary({
		fixture,
		name: "cyclic-entry-reader",
		production: true,
		toolchainBridge: false,
		config: resolveBuildConfig({
			engine: { eval: false, realms: false, primordials: "locked" },
		}),
		mainFile: HOST_MAIN,
	});
	expect(runToStdout(executable)).toBe(nodeReferenceOutput([fixture]));
}, 300_000);

test("dynamic namespace keys find the same exports and descriptors as Node", () => {
	const fixture = "tests/local/module-evaluation/namespace-lookup.mjs";
	const pair = buildBackendPairFromOneProgramImage({
		fixture,
		name: "namespace-lookup",
		mainFile: HOST_MAIN,
	});
	const env = {
		NAMESPACE_KEYS: JSON.stringify([
			"a",
			"aa",
			"ab",
			"b",
			"é",
			"😀",
			"\uE000",
			"0",
			"9",
			"10",
			"01",
			0,
			9,
			10,
			"",
			"aaa",
			"missing",
			2,
			"00",
			"ê",
			"😁",
			"\uFFFF",
			"f127",
		]),
	};
	const expected = nodeReferenceOutput([fixture], { env: { ...process.env, ...env } });
	for (const executable of [pair.compiled, pair.interpreted]) {
		expect(runToStdout(executable, { env })).toBe(expected);
	}
}, 300_000);

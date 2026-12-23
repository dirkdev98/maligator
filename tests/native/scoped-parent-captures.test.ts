import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/scoped-parent-captures.js";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-scoped-parent-captures-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("derived classes whose parent captures the function that declares them", () => {
	let expected: string;
	let compiled: string;
	let interpreted: string;
	let compiledOutput: string;
	let interpretedOutput: string;

	beforeAll(() => {
		expected = nodeReferenceOutput([fixture]);
		({ compiled, interpreted } = buildBackendPairFromOneProgramImage({
			fixture,
			name: "scoped-parent-captures",
			production: true,
			config: resolveBuildConfig({ engine: { primordials: "mutable" } }),
			outDir,
		}));
		compiledOutput = runToStdout(compiled);
		interpretedOutput = runToStdout(interpreted);
	}, 600_000);

	function expectLineMatchesNode(label: string): void {
		const line = (output: string) =>
			output.split("\n").find((candidate) => candidate.startsWith(`${label} `));
		expect(line(expected)).toBeDefined();
		expect(line(compiledOutput)).toBe(line(expected));
		expect(line(interpretedOutput)).toBe(line(expected));
	}

	it("matches Node on both backends for parents that write a binding of the declaring function", () => {
		expectLineMatchesNode("defaulted");
		expectLineMatchesNode("explicit");
	});

	it("constructs through a parent swapped in with Object.setPrototypeOf from another call", () => {
		expectLineMatchesNode("swapped-parent");
	});

	it("runs a parent inherited from another call of the declaring function on that call's bindings", () => {
		expectLineMatchesNode("inherited-parent");
	});
});

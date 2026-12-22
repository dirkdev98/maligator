import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { artifactDigest } from "../src/artifact-store.ts";
import type { Test262Measurements } from "../src/test262/inventory.ts";
import { prepareTest262Product } from "../src/test262/pack.ts";
import type { Test262Variant } from "../src/test262/policy.ts";
import type { Test262CaseOutcome } from "../src/test262/queue.ts";
import { prepareTest262Scratch, startTest262Worker } from "../src/test262/run.ts";
import type { Test262RunOptions, Test262Work } from "../src/test262/run.ts";
import type { Test262Frontmatter } from "../src/test262/types.ts";

const HARNESS = {
	"sta.js":
		"function Test262Error(message) { this.message = message || ''; }\nTest262Error.prototype.toString = function () { return 'Test262Error: ' + this.message; };",
	"assert.js":
		"function assert(value, message) { if (value !== true) throw new Test262Error(message); }",
	"nested/same.js": "function same(left, right) { return left === right; }",
};

/** Assignment to an undeclared name throws only in strict code, so the variants differ. */
const STRICTNESS_PROBE = "test/strictness/assign-undeclared.js";
const CASES: Record<string, { source: string; frontmatter: Test262Frontmatter }> = {
	[STRICTNESS_PROBE]: { source: "undeclaredTarget = 1;\n", frontmatter: {} },
	"test/early/syntax-error.js": {
		source: "1 +;\n",
		frontmatter: { negative: { phase: "parse", type: "SyntaxError" } },
	},
	"test/includes/nested.js": {
		source: "assert(same(1, 1), 'nested include');\n",
		frontmatter: { includes: ["nested/same.js"] },
	},
};

let corpus: string;
let options: Test262RunOptions;

function work(file: string, variant: Test262Variant, directory: string): Test262Work {
	const { frontmatter } = CASES[file]!;
	return {
		file: {
			path: file,
			frontmatter,
			sourceDigest: artifactDigest(readFileSync(path.join(corpus, file))),
		},
		variant,
		directory: path.join(options.scratch, "cases", directory),
	};
}

async function observe(
	items: ReadonlyArray<Test262Work>,
	run: Test262RunOptions = options,
): Promise<Array<Test262CaseOutcome<Test262Measurements>>> {
	const participant = startTest262Worker(run);
	try {
		const outcomes = [];
		for (const item of items) outcomes.push(await participant.run(item, () => {}));
		return outcomes;
	} finally {
		await participant.terminate();
	}
}

function evidence(outcome: Test262CaseOutcome<Test262Measurements>) {
	return outcome.kind === "observed"
		? {
				verdict: outcome.observation.verdict,
				layer: outcome.observation.layer,
				actual: outcome.observation.actual,
			}
		: outcome;
}

beforeAll(() => {
	const root = mkdtempSync(path.join(os.tmpdir(), "mal-test262-worker-"));
	corpus = path.join(root, "corpus");
	for (const [name, source] of Object.entries(HARNESS)) {
		mkdirSync(path.dirname(path.join(corpus, "harness", name)), { recursive: true });
		writeFileSync(path.join(corpus, "harness", name), source);
	}
	for (const [file, { source }] of Object.entries(CASES)) {
		mkdirSync(path.dirname(path.join(corpus, file)), { recursive: true });
		writeFileSync(path.join(corpus, file), source);
	}
	const scratch = path.join(root, "scratch");
	prepareTest262Scratch(corpus, scratch);
	const product = prepareTest262Product("compiled");
	options = {
		corpus,
		scratch,
		pack: product.packJson,
		...(product.runner === undefined ? {} : { runner: product.runner }),
		product: "portable",
		timeoutMs: 60_000,
		measure: false,
	};
}, 1_200_000);

afterAll(() => rmSync(path.dirname(corpus), { recursive: true, force: true }));

/** Hides the linker from workers that start later; `xcrun` finds ld through its own path. */
function hideLinker() {
	if (process.platform === "darwin") vi.stubEnv("DEVELOPER_DIR", "/nonexistent");
	else vi.stubEnv("PATH", "/nonexistent");
}

afterEach(() => {
	vi.unstubAllEnvs();
});

describe("Test262 case worker", () => {
	it("gives strict, sloppy, strict of one path in one worker the verdicts of three fresh workers", async () => {
		const sequence = (["strict", "sloppy", "strict"] as const).map((variant, index) =>
			work(STRICTNESS_PROBE, variant, `sequence-${index}`),
		);
		const together = await observe(sequence);
		const fresh = [];
		for (const item of sequence) fresh.push(...(await observe([item])));

		expect(together.map(evidence)).toEqual(fresh.map(evidence));
		expect(together.map(evidence)).toEqual([
			{
				verdict: "FAILED",
				layer: "runtime",
				actual: { phase: "runtime", error: "ReferenceError" },
			},
			{ verdict: "PASSED", layer: undefined, actual: { phase: "completion" } },
			{
				verdict: "FAILED",
				layer: "runtime",
				actual: { phase: "runtime", error: "ReferenceError" },
			},
		]);
	}, 300_000);

	it("credits a parse-negative test with the frontend's SyntaxError", async () => {
		const [outcome] = await observe([
			work("test/early/syntax-error.js", "strict", "early"),
		]);
		expect(evidence(outcome!)).toMatchObject({
			verdict: "PASSED",
			actual: { phase: "parse", error: "SyntaxError" },
		});
	}, 300_000);

	it("stages harness includes from below a harness subdirectory", async () => {
		const [outcome] = await observe([
			work("test/includes/nested.js", "sloppy", "nested"),
		]);
		expect(evidence(outcome!)).toMatchObject({ verdict: "PASSED" });
	}, 300_000);

	it("reports a host without a linker as infrastructure and passes once it is back", async () => {
		const { runner: _runner, ...shared } = options;
		const native: Test262RunOptions = { ...shared, product: "native" };
		const item = (directory: string) =>
			work("test/includes/nested.js", "sloppy", directory);
		hideLinker();
		const [missing] = await observe([item("without-linker")], native);
		vi.unstubAllEnvs();
		const [restored] = await observe([item("with-linker")], native);

		expect(evidence(missing!)).toMatchObject({ verdict: "HARNESS_ERROR", layer: "link" });
		expect(evidence(restored!)).toMatchObject({ verdict: "PASSED" });
	}, 300_000);
});

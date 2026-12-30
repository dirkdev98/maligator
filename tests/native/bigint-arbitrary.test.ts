import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	buildNativeBinary,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/bigint-arbitrary.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-bigint-arbitrary-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
let pair: ReturnType<typeof buildBackendPairFromOneProgramImage>;
const evalEnv = { BIGINT_EVAL: "1", MAL_HOST_GC: "1" };
let expectedEval: string;
let expected: string;

it("constructs BigInts through a DataView accessor in a closed application", () => {
	const entry = join(outDir, "data-view-bigint.mjs");
	writeFileSync(
		entry,
		`const view = new DataView(new ArrayBuffer(8));
		view.setInt32(4, -1);
		const value = view.getBigInt64(0);
		console.log(typeof value, (value + value).toString());`,
	);
	const binary = buildNativeBinary({
		fixture: entry,
		name: "data-view-bigint",
		outDir,
		production: true,
		evalEnabled: false,
		realmsEnabled: false,
	});
	expect(runToStdout(binary)).toBe("bigint 8589934590\n");
});

it("gives every BigInt literal its own value each time it runs", () => {
	const texts = Array.from({ length: 100 }, (_, at) => [
		String(at),
		`0x${(at + 1).toString(16).repeat(9)}`,
		String(at + 1).repeat(25),
	]).flat();
	const entry = join(outDir, "bigint-literals.mjs");
	writeFileSync(
		entry,
		`const literals = [${texts.map((text) => `(more) => more + ${text}n`).join()}];
		const texts = ${JSON.stringify(texts)};
		let wrong = 0;
		for (let more = 0n; more < 4n; more++)
			literals.forEach((read, at) => {
				if (read(more) !== BigInt(texts[at]) + more) wrong++;
			});
		console.log(literals.length, "literals,", wrong, "wrong");`,
	);
	const binary = buildNativeBinary({
		fixture: entry,
		name: "bigint-literals",
		outDir,
		mainFile: HOST_MAIN,
	});
	for (const env of [{}, STRESS_ENV])
		expect(runToStdout(binary, { env })).toBe("300 literals, 0 wrong\n");
});

beforeAll(() => {
	expectedEval = nodeReferenceOutput(["--expose-gc", fixture], {
		timeout: 15000,
		env: { ...process.env, ...evalEnv },
	});
	expected = nodeReferenceOutput(["--expose-gc", fixture], { timeout: 15000 });
	pair = buildBackendPairFromOneProgramImage({
		fixture,
		name: "bigint-arbitrary",
		mainFile: HOST_MAIN,
		outDir,
		evalEnabled: true,
		realmsEnabled: false,
		intlEnabled: false,
		temporalEnabled: false,
	});
});
it.each(["compiled", "interpreted"] as const)(
	"preserves full BigInt values across arithmetic, coercion, storage and collection with %s execution",
	(backend) => {
		const environments = ["MAL_ASAN", "MAL_UBSAN", "MAL_TSAN"].some(
			(key) => process.env[key] === "1",
		)
			? [{}]
			: [{}, STRESS_ENV];
		for (const env of environments)
			expect(
				runToStdout(pair[backend], {
					env: { ...env, MAL_HOST_GC: "1" },
					timeoutMs: 60000,
				}),
			).toBe(expected);
	},
);

it.each(["compiled", "interpreted"] as const)(
	"retains complete BigInt constants after eval image adoption and collection with %s execution",
	(backend) => {
		expect(runToStdout(pair[backend], { env: evalEnv, timeoutMs: 60000 })).toBe(
			expectedEval,
		);
	},
);

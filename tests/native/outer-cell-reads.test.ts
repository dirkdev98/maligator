import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";

const fixture = "tests/local/outer-cell-reads/entry.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-outer-cell-reads-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
let pair: ReturnType<typeof buildBackendPairFromOneProgramImage>;
let expected: string;
beforeAll(() => {
	expected = execFileSync(process.execPath, [fixture], { encoding: "utf8" });
	pair = buildBackendPairFromOneProgramImage({
		fixture,
		name: "outer-cell-reads",
		config: resolveBuildConfig({
			engine: { primordials: "locked", eval: false, realms: false },
		}),
		outDir,
	});
});

function repeatedOuterReads(name: string): number {
	const { native, runtime } = pair.programImage;
	const fn = native.functions.find(
		({ body }) =>
			String.fromCharCode(...(runtime.stringConstants[body.nameStringIndex] ?? [])) ===
			name,
	);
	expect(fn, name).toBeDefined();
	const seen = new Set<string>();
	let repeated = 0;
	for (const op of fn!.body.instructions) {
		if (op.opcode !== "LOAD_CAPTURED") continue;
		const cell = `${op.ownerFunctionIndex}:${op.index}`;
		if (seen.has(cell)) repeated++;
		seen.add(cell);
	}
	return repeated;
}

it("reads an outer cell its owner alone assigns once per closure activation", () => {
	expect(repeatedOuterReads("visit")).toBe(0);
});

it("rereads an outer cell that a resumed generator can assign", () => {
	expect(repeatedOuterReads("peekCell")).toBeGreaterThan(0);
});

it.each(["compiled", "interpreted"] as const)(
	"matches Node for outer cell reads, factory methods and CommonJS named imports (%s)",
	(backend) => {
		expect(runToStdout(pair[backend])).toBe(expected);
		expect(runToStdout(pair[backend], { env: STRESS_ENV, timeoutMs: 60_000 })).toBe(
			expected,
		);
	},
);

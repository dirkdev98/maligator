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

function outerReads(name: string): Array<{ cell: string; atEntry: boolean }> {
	const { native, runtime } = pair.programImage;
	const fn = native.functions.find(
		({ body }) =>
			String.fromCharCode(...(runtime.stringConstants[body.nameStringIndex] ?? [])) ===
			name,
	);
	expect(fn, name).toBeDefined();
	const { instructions } = fn!.body;
	const firstJump = instructions.findIndex(({ opcode }) => opcode.startsWith("JUMP"));
	return instructions.flatMap((op, ip) =>
		op.opcode === "LOAD_CAPTURED"
			? [{ cell: `${op.ownerFunctionIndex}:${op.index}`, atEntry: ip < firstJump }]
			: [],
	);
}

function readsOf(reads: ReturnType<typeof outerReads>, cell: string): number {
	return reads.filter((read) => read.cell === cell).length;
}

it("reads an outer cell its owner alone assigns once per closure activation", () => {
	// `visit` reads `steps` and `depth` twice each. Loop versioning may later copy the
	// loop's other reads, but the single entry read must serve every copy.
	const reads = outerReads("visit");
	const hoisted = reads.filter(({ atEntry }) => atEntry).map(({ cell }) => cell);
	expect(hoisted).toHaveLength(2);
	for (const cell of hoisted) expect(readsOf(reads, cell), cell).toBe(1);
});

it("rereads an outer cell that a resumed generator can assign", () => {
	const reads = outerReads("peekCell");
	expect(reads.some(({ atEntry }) => atEntry)).toBe(false);
	expect(reads.some(({ cell }) => readsOf(reads, cell) > 1)).toBe(true);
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

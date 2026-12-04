import { execFileSync } from "node:child_process";
import { beforeAll, expect, it } from "vitest";
import { COMPILER_VALUE_KIND_STRING } from "../../src/compiler/shared/compiler-value-kinds.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";

const fixture = "tests/local/captured-string-cells.mjs";
let binaries: ReturnType<typeof buildBackendPairFromOneProgramImage>;
let expected: string;

beforeAll(() => {
	expected = execFileSync(process.execPath, [fixture], { encoding: "utf8" });
	binaries = buildBackendPairFromOneProgramImage({
		fixture,
		name: "captured-string-cells",
		evalEnabled: false,
	});
});

it("types a String-only captured cell where its append reads it", () => {
	const { native, runtime } = binaries.programImage;
	for (const [name, stringOnly] of [
		["appendText", true],
		["appendMixed", false],
	] as const) {
		const fn = native.functions.find(
			({ body }) =>
				String.fromCharCode(...(runtime.stringConstants[body.nameStringIndex] ?? [])) ===
				name,
		)!;
		const add = fn.body.instructions.findIndex(
			(op) => op.opcode === "BINARY" && op.operator === "+",
		);
		const inputKinds = fn.facts?.[add]?.inputKindMasks;
		expect(inputKinds?.[0] === COMPILER_VALUE_KIND_STRING, name).toBe(stringOnly);
	}
});

it.each(["compiled", "interpreted"] as const)(
	"matches Node for captured String appends, splits and cells that leave String (%s)",
	(backend) => {
		expect(runToStdout(binaries[backend])).toBe(expected);
	},
);

it.each(["compiled", "interpreted"] as const)(
	"keeps captured String cells intact under GC stress (%s)",
	(backend) => {
		expect(runToStdout(binaries[backend], { env: STRESS_ENV, timeoutMs: 60000 })).toBe(
			expected,
		);
	},
);

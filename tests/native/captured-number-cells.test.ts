import { execFileSync } from "node:child_process";
import { beforeAll, expect, it } from "vitest";
import { COMPILER_VALUE_KIND_NUMBER } from "../../src/compiler/shared/compiler-value-kinds.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";

const fixture = "tests/local/captured-number-cells.mjs";
let binaries: ReturnType<typeof buildBackendPairFromOneProgramImage>;
let expected: string;

beforeAll(() => {
	expected = execFileSync(process.execPath, [fixture], { encoding: "utf8" });
	binaries = buildBackendPairFromOneProgramImage({
		fixture,
		name: "captured-number-cells",
		evalEnabled: false,
	});
});

it("types a Number-only captured cell in its Number-parameter entry", () => {
	const { native, runtime } = binaries.programImage;
	for (const [name, numberOnly] of [
		["addNumber", true],
		["addMixed", false],
	] as const) {
		const fn = native.functions.find(
			({ body }) =>
				String.fromCharCode(...(runtime.stringConstants[body.nameStringIndex] ?? [])) ===
				name,
		)!;
		const entry = fn.directEntries.find(
			({ parameterRepresentations }) => parameterRepresentations[0] === "number",
		);
		expect(entry, name).toBeDefined();
		const add = fn.body.instructions.findIndex(
			(op) => op.opcode === "BINARY" && op.operator === "+",
		);
		const inputKinds =
			entry?.instructionFacts?.find(({ instructionIp }) => instructionIp === add)
				?.masks ?? fn.facts?.[add]?.inputKindMasks;
		expect(inputKinds?.[0], name).toBeDefined();
		expect(inputKinds?.[0] === COMPILER_VALUE_KIND_NUMBER, name).toBe(numberOnly);
	}
});

it.each(["compiled", "interpreted"] as const)(
	"matches Node for captured Number updates, direct entries and cells that leave Number (%s)",
	(backend) => {
		expect(runToStdout(binaries[backend])).toBe(expected);
	},
);

it.each(["compiled", "interpreted"] as const)(
	"keeps captured counters intact under GC stress (%s)",
	(backend) => {
		expect(runToStdout(binaries[backend], { env: STRESS_ENV, timeoutMs: 60000 })).toBe(
			expected,
		);
	},
);

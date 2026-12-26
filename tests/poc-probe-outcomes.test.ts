import { expect, test } from "vitest";
import {
	elfStages,
	independentInspectionStage,
	machOStages,
} from "../bench/poc/controls/probe-outcomes.ts";

test("Mach-O PASS lines cannot hide a nonzero probe exit", () => {
	const stdout =
		"PASS 8 14 (exit 142)\nPASS 10 14 (exit 174)\nPASS  Four Mach-O objects\n";
	expect(machOStages({ stdout, stderr: "", status: 0 }, "darwin").execution).toBe(
		"executed",
	);
	expect(machOStages({ stdout, stderr: "", status: 1 }, "darwin").execution).toBe(
		"failed",
	);
});

test("Mach-O accepts a Linux link skip only after successful object inspection", () => {
	const stdout =
		"PASS  Four Mach-O objects\nSKIP  Linking and execution require native arm64 Node on macOS\n";
	expect(machOStages({ stdout, stderr: "", status: 0 }, "linux").execution).toBe(
		"unsupported-host",
	);
	expect(machOStages({ stdout, stderr: "", status: 0 }, "darwin").execution).toBe(
		"failed",
	);
	expect(machOStages({ stdout, stderr: "", status: 1 }, "linux").execution).toBe(
		"failed",
	);
});

test("ELF treats the expected unsupported-host assertion as a skip only on an unsupported target", () => {
	const record = {
		stdout: "",
		stderr: "AssertionError [ERR_ASSERTION]: Requires Linux x86-64",
		status: 1,
	};
	expect(elfStages(record, false).execution).toBe("unsupported-host");
	expect(elfStages(record, true).execution).toBe("failed");
	expect(elfStages({ ...record, status: null }, false).execution).toBe("failed");
});

const inspection = {
	status: 0,
	instructionCount: 17,
	relocations: [
		{ offset: 12, target: "_left" },
		{ offset: 24, target: "_right" },
	],
	signatures: [
		{ executable: "app-3", status: 0 },
		{ executable: "app-1", status: 0 },
	],
};

test("the independent Mach-O inspection accepts both signed executables and the complete disassembly", () => {
	expect(independentInspectionStage(inspection).stage).toBe("executed");
});

test.each([
	{ status: 2 },
	{ instructionCount: 1 },
	{ relocations: [] },
	{ relocations: [{ offset: 24, target: "_left" }, inspection.relocations[1]!] },
	{ signatures: [inspection.signatures[0]!] },
	{ signatures: [inspection.signatures[0]!, inspection.signatures[0]!] },
	{ signatures: [inspection.signatures[0]!, { executable: "app-1", status: 1 }] },
])(
	"the independent Mach-O inspection fails with incomplete or incorrect evidence %j",
	(change) => {
		expect(independentInspectionStage({ ...inspection, ...change }).stage).toBe("failed");
	},
);

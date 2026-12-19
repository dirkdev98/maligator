import { describe, expect, it } from "vitest";
import { analyzeSourceAndRunSemanticAnalysis } from "../src/compiler/frontend/semantic-analysis.ts";
import { compileSemanticProgramToProgramImage } from "../src/compiler/pipeline/compile-core.ts";
import type { CoreTargetFamilySchedule } from "../src/compiler/target/core-target-family-job.ts";
import { shuffledCoreTargetFamilySchedule } from "../src/compiler/target/core-target-family-job.ts";
import { emitProgramImage } from "../src/compiler/target/emit-program-image.ts";
import {
	lowerNativeStorage,
	validateNativeProgramStorage,
} from "../src/compiler/target/lower-native-storage.ts";
import type {
	NativeStackRoots,
	NativeStorageFamilyResult,
	NativeStoragePlan,
} from "../src/compiler/target/lower-native-storage.ts";
import type { ProgramImage } from "../src/compiler/target/program-image.ts";

// `scale` has a numeric direct entry from the loop, and both its rows keep `box` live
// across a call, so precise and conservative plans differ in content, not just in tag.
const compiled = compileSemanticProgramToProgramImage(
	analyzeSourceAndRunSemanticAnalysis(
		`
		function scale(o, k) {
			const box = { v: o.v * k };
			globalThis.touch(box);
			return box.v + k;
		}
		function loop(n) {
			let s = 0;
			for (let i = 0; i < n; i++) s += scale({ v: i }, i * 2);
			return s;
		}
		globalThis.touch = () => {};
		globalThis.loop = loop;
		`,
		"/native-storage-family-jobs.js",
	),
);
const scale = compiled.runtime.functions.findIndex(
	(fn) =>
		String.fromCharCode(
			...(compiled.runtime.stringConstants[fn.nameStringIndex] ?? []),
		) === "scale",
);
const serial = {
	conservative: lowerNativeStorage(compiled, "conservative"),
	precise: lowerNativeStorage(compiled, "precise"),
};
const other = (policy: NativeStackRoots): NativeStackRoots =>
	policy === "precise" ? "conservative" : "precise";

type Row = "canonical" | "direct";

function rowStorage(image: ProgramImage, row: Row): NativeStoragePlan {
	const fn = image.native.functions[scale]!;
	return (row === "canonical" ? fn.storage : fn.directEntries[0]!.storage)!;
}

function withRow(
	result: NativeStorageFamilyResult,
	row: Row,
	storage: NativeStoragePlan,
): NativeStorageFamilyResult {
	return row === "canonical"
		? { ...result, storage }
		: {
				...result,
				directEntries: result.directEntries.map((entry, index) =>
					index === 0 ? { ...entry, storage } : entry,
				),
			};
}

/** A family schedule standing in for participants: shuffled, every plan returned as a structured clone. */
function participants(
	change: (result: NativeStorageFamilyResult, functionIndex: number) => unknown = (
		result,
	) => result,
): CoreTargetFamilySchedule {
	const shuffled = shuffledCoreTargetFamilySchedule(7);
	return {
		run<T>(count: number, job: (functionIndex: number) => T): Array<T> {
			return shuffled.run(
				count,
				(index) =>
					change(
						structuredClone(job(index)) as unknown as NativeStorageFamilyResult,
						index,
					) as T,
			);
		},
	};
}

function programWithRow(image: ProgramImage, row: Row, storage: NativeStoragePlan) {
	return {
		...image.native,
		functions: image.native.functions.map((fn, index) =>
			index !== scale
				? fn
				: row === "canonical"
					? { ...fn, storage }
					: {
							...fn,
							directEntries: fn.directEntries.map((entry, at) =>
								at === 0 ? { ...entry, storage } : entry,
							),
						},
		),
	};
}

function c(image: ProgramImage): string {
	return emitProgramImage(image, { compiled: true });
}

const policies = ["conservative", "precise"] as const;
const rows = ["canonical", "direct"] as const;

describe("native storage planned as family jobs", () => {
	it.each(policies)(
		"joins %s plans that participants make out of order and return as clones to the serial C",
		(policy) => {
			expect(c(lowerNativeStorage(compiled, policy, participants()))).toBe(
				c(serial[policy]),
			);
		},
	);

	it("rejects a join that misses a family's direct entry", () => {
		expect(() =>
			lowerNativeStorage(
				compiled,
				"conservative",
				participants((result, index) =>
					index === scale ? { ...result, directEntries: [] } : result,
				),
			),
		).toThrow(/do not cover function/);
	});

	it("rejects a join that places another family's plan", () => {
		expect(() =>
			lowerNativeStorage(
				compiled,
				"conservative",
				participants((result, index) =>
					index === scale ? { ...result, functionIndex: scale + 1 } : result,
				),
			),
		).toThrow(/do not cover function/);
	});
});

describe.each(rows)("a %s storage row under the other root policy", (row) => {
	const swaps = policies.flatMap((policy) => [
		{
			name: `the ${other(policy)} plan in a ${policy} image`,
			policy,
			storage: rowStorage(serial[other(policy)], row),
		},
		{
			name: `the ${policy} plan tagged ${other(policy)}`,
			policy,
			storage: { ...rowStorage(serial[policy], row), stackRoots: other(policy) },
		},
	]);

	it.each(swaps)(
		"fails validation of a fresh program with $name",
		({ policy, storage }) => {
			const native = programWithRow(serial[policy], row, storage);
			const strings = compiled.runtime.stringConstants;
			expect(() => validateNativeProgramStorage(native, strings, policy)).toThrow(
				/stack roots/,
			);
			expect(() => validateNativeProgramStorage(native, strings)).toThrow(/stack roots/);
		},
	);

	it.each(swaps)(
		"fails the join when a participant returns $name",
		({ policy, storage }) => {
			expect(() =>
				lowerNativeStorage(
					compiled,
					policy,
					participants((result, index) =>
						index === scale ? withRow(result, row, storage) : result,
					),
				),
			).toThrow(/stack roots/);
		},
	);

	it("fails validation and the join with conservative content tagged precise", () => {
		const storage: NativeStoragePlan = {
			...rowStorage(serial.conservative, row),
			stackRoots: "precise",
		};
		expect(rowStorage(serial.precise, row).rootRegisters).not.toEqual(
			storage.rootRegisters,
		);
		const native = programWithRow(serial.precise, row, storage);
		const strings = compiled.runtime.stringConstants;
		expect(() => validateNativeProgramStorage(native, strings, "precise")).toThrow(
			/invalid or stale storage plan/,
		);
		// The compiled input carries a certificate; a participant's plans never inherit it.
		expect(() =>
			lowerNativeStorage(
				compiled,
				"precise",
				participants((result, index) =>
					index === scale ? withRow(result, row, storage) : result,
				),
			),
		).toThrow(/invalid or stale storage plan/);
	});
});

describe("certified native storage", () => {
	it.each(policies)("validates an uncertified copy of a correct %s program", (policy) => {
		expect(() =>
			validateNativeProgramStorage(
				structuredClone(serial[policy].native),
				compiled.runtime.stringConstants,
				policy,
			),
		).not.toThrow();
	});

	it.each(policies)(
		"does not vouch for a %s program under the other policy",
		(policy) => {
			expect(() =>
				validateNativeProgramStorage(
					serial[policy].native,
					compiled.runtime.stringConstants,
					other(policy),
				),
			).toThrow(/stack roots/);
		},
	);
});

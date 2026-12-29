import { afterAll, beforeAll, expect, test } from "vitest";
import { checkAnswers } from "../../src/compiler/analysis.ts";
import { analyzeModule } from "../../src/compiler/analyzed-module.ts";
import { publishContracts } from "../../src/compiler/contracts.ts";
import { FamilyStore } from "../../src/compiler/frontend/family-store.ts";
import { newReuseWork } from "../../src/compiler/frontend/family-work.ts";
import { NameTable } from "../../src/compiler/frontend/names.ts";
import { parseProgram } from "../../src/compiler/frontend/parser.ts";
import { Rejection } from "../../src/compiler/frontend/rejection.ts";
import type { ResidentModule } from "../../src/compiler/frontend/resident.ts";
import { decodeResident, encodeResident } from "../../src/driver/resident-record.ts";
import { analyzeProgram, sha256 } from "./program.ts";

beforeAll(() => publishContracts(true));
afterAll(() => publishContracts(false));

function unasked<Result>(run: () => Result): Result {
	publishContracts(false);
	try {
		return run();
	} finally {
		publishContracts(true);
	}
}

test("a build that doesn't ask for contracts publishes none", () => {
	const module = unasked(() =>
		analyzeModule("main.js", "dependency", "export const f = value => value;", {
			digest: sha256,
		}),
	);
	expect(module.outline.families.map(({ contract }) => contract)).toEqual(
		module.outline.families.map(() => undefined),
	);
});

test("asking for contracts doesn't take over a declaration that was summarized without them", () => {
	const source = "export const f = value => value;";
	const options = { digest: sha256 };
	const before = unasked(() => analyzeModule("main.js", "dependency", source, options));
	const after = analyzeModule("main.js", "dependency", source, {
		...options,
		previous: before.outline.families,
	});
	expect(after.outline.families.find(({ name }) => name === "f")!.contract).toBeDefined();
});

test("a cold reconstruction accepts the recorded declaration contract", () => {
	const source = `export function f() {
		const target = value => value;
		return function invoke(operation, value) { return target(operation(value)); };
	}`;
	const grammar = { goal: "module", names: new NameTable(0) } as const;
	const parsed = parseProgram(source, grammar);
	if (parsed instanceof Rejection) throw parsed;
	const families = new FamilyStore();
	const initial = analyzeModule(
		"main.js",
		"dependency",
		source,
		{ digest: sha256, limits: "apart" },
		undefined,
		{
			parsed,
			familyStore: families,
		},
	);
	const resident: ResidentModule = { text: source, parsed, families, options: grammar };
	const before = decodeResident(encodeResident(resident), new NameTable(0));
	const work = newReuseWork();
	const recorded = initial.outline.families;
	const reopened = analyzeModule(
		"main.js",
		"dependency",
		source,
		{ digest: sha256, limits: "apart", previous: recorded },
		undefined,
		{
			parsed: before.parsed,
			before,
			familyStore: new FamilyStore(),
			familyWork: () => work,
		},
	);
	const name = "f/invoke";
	const expected = recorded.find((summary) => summary.name === name)!;
	expect(expected.contract?.callees).toEqual([expect.objectContaining({ outside: [1] })]);
	expect(reopened.family(name)).toEqual(initial.family(name));
	expect(reopened.outline.families.find((summary) => summary.name === name)).toEqual(
		expected,
	);
	expect(work.reconstructed).toBe(1);
});

test("a private entry uses its base family's contract", () => {
	const source = `
		function read(list, at) { return list[at * 2]; }
		export const first = (list, n) => read(list, +n);
		export const second = (list, n) => read(list, +n);
	`;
	const { families } = analyzeProgram(new Map([["main.js", source]]), "main.js").get(
		"main.js",
	)!.outline;
	const privateEntry = families.find(({ entry }) => entry !== undefined);
	expect(privateEntry?.entry?.family).toBe("read");
	expect(privateEntry!.contract).toBeUndefined();
	expect(families.find(({ name }) => name === "read")?.contract).toBeDefined();
});

test("a sibling edit reuses a stored contract without lowering its declaration", () => {
	const source = `
		export const keep = value => () => value;
		export const change = sink => sink(1);
	`;
	const options = { digest: sha256 };
	checkAnswers(true);
	try {
		const before = analyzeModule("main.js", "dependency", source, options);
		const after = analyzeModule(
			"main.js",
			"dependency",
			source.replace("sink(1)", "sink(2)"),
			{
				...options,
				previous: before.outline.families,
			},
		);
		const contractOf = (module: typeof before) =>
			module.outline.families.find(({ name }) => name === "keep")!.contract;
		expect(contractOf(before)).toBeDefined();
		expect(contractOf(after)).toEqual(contractOf(before));
		expect(after.work.declarations).toBe(1);
	} finally {
		checkAnswers(false);
	}
});

test("making a callee binding mutable invalidates the unchanged caller's contract", () => {
	const caller = "export const f = value => run(value);";
	const source = `const run = () => 1; ${caller}`;
	const edited = `let run = () => 1;
		export const replace = next => { run = next; };
		${caller}`;
	const options = { digest: sha256 };
	const before = analyzeModule("main.js", "dependency", source, options);
	const after = analyzeModule("main.js", "dependency", edited, {
		...options,
		previous: before.outline.families,
	});
	const fresh = analyzeModule("main.js", "dependency", edited, options);
	const published = (module: typeof before) =>
		module.outline.families.find(({ name }) => name === "f")!.contract;
	expect(published(before)?.callees).toHaveLength(1);
	expect(published(after)).toEqual(published(fresh));
	expect(published(after)).toMatchObject({ open: true, callees: [] });
});

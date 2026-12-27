import { expect, test, vi } from "vitest";
import { PositionInitializer, PositionName } from "../../src/compiler/abi.ts";
import * as lowering from "../../src/compiler/lowered-declaration.ts";
import { analyzeModule } from "../../src/compiler/source.ts";
import { sha256 } from "./program.ts";

function control(source: string) {
	const observe = vi.spyOn(lowering, "optimizeDeclaration");
	try {
		const module = analyzeModule("main.js", "dependency", source, { digest: sha256 });
		const jobs = observe.mock.calls.map(([declaration, inputs, describesCalls]) => ({
			declaration: structuredClone(declaration),
			inputs,
			describesCalls,
		}));
		return { module, jobs };
	} finally {
		observe.mockRestore();
	}
}

const CALLS = `
	function send(value) { return sink(value); }
	export function run(value) { return send(value); }
`;
const CLASSES = `
	export function run() {
		return class Meter {
			static scale = readScale();
			value = readValue();
		};
	}
`;

function expectReplay(source: string) {
	const { module, jobs } = control(source);

	const replayed = jobs.flatMap(({ declaration, inputs, describesCalls }) => {
		const result = lowering.optimizeDeclaration(declaration, inputs, describesCalls);
		return result.summaries.map((summary) => {
			const { name } = summary;
			expect(result.lowered.get(name)).toEqual(module.family(name));
			expect(result.positions.get(name)).toEqual(module.positions(name));
			expect(result.callSites.get(name) ?? []).toEqual(module.callSites(name));
			expect(result.revisits.get(name)).toEqual(module.revisits(name));
			expect(result.growth.get(name)).toEqual(module.growth(name));
			return { ...summary, origin: declaration.origin };
		});
	});
	expect(replayed).toEqual(
		module.outline.families.filter(({ entry }) => entry === undefined),
	);
	return module;
}

test.each([
	["calls", CALLS],
	["capturing closures", "export function run(value) { return () => send(value); }"],
	["classes", CLASSES],
])("replays %s from lowered records", (_feature, source) => {
	expectReplay(source);
});

test("replays copied callback positions from lowered records", () => {
	const module = expectReplay(
		"export function run(list, send) { list.forEach((value) => { send(value); }); }",
	);
	expect(module.positions("run").copied?.length ?? 0).toBeGreaterThan(0);
});

test("uses the supplied callee spelling in the position table", () => {
	const { module, jobs } = control("export function run(fn) { return fn(); }");
	const { declaration, inputs, describesCalls } = jobs.find(
		({ declaration }) => declaration.name === "run",
	)!;
	const positions = module.positions("run");
	const called = PositionName.called;
	const name = positions.names.find(
		({ kind, text }) => kind === called && text === "fn",
	)!;
	const names = new Map(declaration.names[called]);
	names.set(positions.offsets[name.row]!, "changed");

	const result = lowering.optimizeDeclaration(
		{ ...declaration, names: { ...declaration.names, [called]: names } },
		inputs,
		describesCalls,
	);
	expect(result.positions.get("run")!.names).toContainEqual({ ...name, text: "changed" });
});

test("uses the supplied initializer ranges in the position table", () => {
	const { module, jobs } = control(CLASSES);
	const { declaration, inputs, describesCalls } = jobs.find(
		({ declaration }) => declaration.name === "run",
	)!;
	const families = new Map(declaration.families);
	families.set("run", { ...families.get("run")!, initializers: [] });

	const result = lowering.optimizeDeclaration(
		{ ...declaration, families },
		inputs,
		describesCalls,
	);
	const rows = module.positions("run").rows;
	expect(
		rows.some(
			(column, index) => index % 2 === 1 && (column & PositionInitializer.static) !== 0,
		),
	).toBe(true);
	expect(result.positions.get("run")!.rows).toEqual(
		rows.map((word, index) =>
			index % 2 === 0 ? word : word & ~PositionInitializer.static,
		),
	);
});

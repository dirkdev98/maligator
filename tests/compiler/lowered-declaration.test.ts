import { expect, test } from "vitest";
import { PositionInitializer, PositionName } from "../../src/compiler/abi.ts";
import { analyzeModule } from "../../src/compiler/analyzed-module.ts";
import { lowerModule as lowerModuleDeclarations } from "../../src/compiler/frontend/module.ts";
import {
	absoluteOrigin,
	optimizeDeclaration,
} from "../../src/compiler/lowered-declaration.ts";
import { sha256 } from "./program.ts";

function lowered(source: string) {
	const options = { digest: sha256 };
	return {
		module: analyzeModule("main.js", "dependency", source, options),
		...lowerModuleDeclarations("main.js", "dependency", source, options),
	};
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
	const { module, declarations, inputs, describesCalls } = lowered(source);

	const replayed = declarations.flatMap((declaration) => {
		const result = optimizeDeclaration(declaration, inputs, describesCalls);
		return result.summaries.map(({ relativeOrigin, ...summary }) => {
			const { name } = summary;
			expect(result.lowered.get(name)).toEqual(module.family(name));
			expect(result.positions.get(name)).toEqual(module.positions(name));
			expect(result.callSites.get(name) ?? []).toEqual(module.callSites(name));
			expect(result.revisits.get(name)).toEqual(module.revisits(name));
			expect(result.growth.get(name)).toEqual(module.growth(name));
			return {
				...summary,
				origin: absoluteOrigin(relativeOrigin, declaration.origin),
			};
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
	const { module, declarations, inputs, describesCalls } = lowered(
		"export function run(fn) { return fn(); }",
	);
	const declaration = declarations.find(({ name }) => name === "run")!;
	const positions = module.positions("run");
	const called = PositionName.called;
	const name = positions.names.find(
		({ kind, text }) => kind === called && text === "fn",
	)!;
	const family = declaration.families.get("run")!;
	const names = new Map(family.names[called]);
	names.set(positions.offsets[name.row]!, "changed");

	const result = optimizeDeclaration(
		{
			...declaration,
			families: new Map([
				["run", { ...family, names: { ...family.names, [called]: names } }],
			]),
		},
		inputs,
		describesCalls,
	);
	expect(result.positions.get("run")!.names).toContainEqual({ ...name, text: "changed" });
});

test("uses the supplied initializer ranges in the position table", () => {
	const { module, declarations, inputs, describesCalls } = lowered(CLASSES);
	const declaration = declarations.find(({ name }) => name === "run")!;
	const families = new Map(declaration.families);
	families.set("run", { ...families.get("run")!, initializers: [] });

	const result = optimizeDeclaration(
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

test.each([
	["1 > 2", []],
	["1 < 2", ["run/<arrow 1>"]],
])(
	"describes only the closures that the family can still make if %s",
	(taken, closures) => {
		const { declarations, inputs, describesCalls } = lowered(
			`export function run(value) { const taken = ${taken}; return taken ? () => value : value; }`,
		);
		const declaration = declarations.find(({ name }) => name === "run")!;
		const { summaries } = optimizeDeclaration(declaration, inputs, describesCalls);
		expect(summaries.find(({ name }) => name === "run")!.closures).toEqual(closures);
		expect(summaries.map(({ name }) => name).sort()).toEqual(["run", ...closures]);
	},
);

test("lowers a reused declaration when its family is requested", () => {
	const source = `
		function read(record) { return record.read(); }
		export function send(sink) { return sink(1); }
	`;
	const options = { digest: sha256 };
	const initial = analyzeModule("main.js", "dependency", source, options);
	const revised = `\n${source.replace("sink(1)", "sink(2)")}`;
	const fresh = analyzeModule("main.js", "dependency", revised, options);
	const reused = analyzeModule("main.js", "dependency", revised, {
		...options,
		previous: initial.outline.families,
	});

	expect(reused.outline).toEqual(fresh.outline);
	expect(reused.work.declarations).toBe(1);
	expect(reused.family("read")).toEqual(fresh.family("read"));
	expect(reused.positions("read")).toEqual(fresh.positions("read"));
	expect(reused.work.declarations).toBe(2);
});

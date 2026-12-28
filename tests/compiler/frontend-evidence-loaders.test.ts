import { describe, expect, test } from "vitest";
import type { ImportRecord } from "../../src/compiler/analyzed-module.ts";
import { lowerCandidateModule } from "../../src/compiler/frontend/module.ts";
import {
	analyzeLoweredModule,
	lowerModuleDeclarations,
} from "../../src/compiler/source.ts";
import {
	CONSTANT_REQUEST,
	loaderRequestComparison,
	RESOLVED_FILE,
} from "./frontend-evidence-loaders.ts";
import { analyzeOptions } from "./frontend-evidence.ts";
import type { SourceInput } from "./frontend-evidence.ts";

type LoweredModule = ReturnType<typeof lowerModuleDeclarations>;

function modules(text: string, goal: "commonjs" | "module" = "commonjs") {
	const input: SourceInput = { file: "shelf.js", goal, text };
	const [candidate, control] = [lowerCandidateModule, lowerModuleDeclarations].map(
		(lower) => lower(input.file, "dependency", text, analyzeOptions(goal)),
	);
	return { input, candidate: candidate!, control: control! };
}

/** The module with what `change` makes of the last request that it has. */
function withLast(
	module: LoweredModule,
	change: (record: ImportRecord) => Array<ImportRecord>,
): LoweredModule {
	const imports = module.inputs.imports as ReadonlyArray<ImportRecord>;
	return {
		...module,
		inputs: {
			...module.inputs,
			imports: [...imports.slice(0, -1), ...change(imports.at(-1)!)],
		},
	};
}

const made =
	'import { createRequire } from "node:module"; const open = createRequire(import.meta.url); ';

describe("a request that the control doesn't follow", () => {
	test.each([
		["a template", "commonjs", "require(`./tray.cjs`);"],
		["a sum with a constant", "commonjs", 'const a = "./tray"; require(a + ".cjs");'],
		["an import", "module", "import(`./tray.mjs`);"],
		["a loader in an object", "module", `${made}({ open }).open("./tray.cjs");`],
	] as const)("is all that differs with %s", (_request, goal, text) => {
		const { input, candidate, control } = modules(text, goal);
		const compared = loaderRequestComparison(input, candidate, control)!;
		expect([...compared.exclusions]).toEqual([CONSTANT_REQUEST]);
		expect(compared.control.inputs).toEqual(candidate.inputs);
		expect(analyzeLoweredModule(compared.control).outline).toEqual(
			analyzeLoweredModule(candidate).outline,
		);
	});

	test.each([
		["another loader", "commonjs", 'const open = require; open("node:worker_threads");'],
		["an import", "module", "import(`node:worker_threads`);"],
	] as const)("starts the workers of the host with %s", (_request, goal, text) => {
		const { input, candidate, control } = modules(text, goal);
		const compared = loaderRequestComparison(input, candidate, control)!;
		expect([...compared.exclusions]).toEqual([CONSTANT_REQUEST]);
		expect(compared.control.inputs).toEqual(candidate.inputs);
		expect(compared.control.declarations).toEqual(candidate.declarations);
		expect(analyzeLoweredModule(compared.control).outline).toEqual(
			analyzeLoweredModule(candidate).outline,
		);
	});

	test.each([
		["a constant text", 'const crate = "crate"; import.meta.resolve(crate);'],
		["another name", 'const find = import.meta.resolve; find("crate");'],
	])("resolves a package with %s", (_request, text) => {
		const { input, candidate, control } = modules(text, "module");
		const compared = loaderRequestComparison(input, candidate, control)!;
		expect([...compared.exclusions]).toEqual([CONSTANT_REQUEST]);
		expect(analyzeLoweredModule(compared.control).outline).toEqual(
			analyzeLoweredModule(candidate).outline,
		);
	});

	test("resolves no package that only a call of the host names", () => {
		const { candidate } = modules("import.meta.resolve(`crate`);", "module");
		const { input, control } = modules(
			'import.meta.resolve(pick()); notify("crate");',
			"module",
		);
		expect(loaderRequestComparison(input, candidate, control)).toBeUndefined();
	});

	test("starts no module of the host that the source doesn't name", () => {
		const { input, candidate, control } = modules("require(`node:worker_threads`);");
		const hostInitializers = new Set([...candidate.inputs.hostInitializers, "node:fs"]);
		const other = { ...candidate, inputs: { ...candidate.inputs, hostInitializers } };
		expect(loaderRequestComparison(input, other, control)).toBeUndefined();
	});

	test("leaves an identity that differs for another reason", () => {
		const { input, candidate, control } = modules("require(`node:worker_threads`);");
		const declarations = candidate.declarations.map((record) => ({
			...record,
			identity: "another",
		}));
		const other = { ...candidate, declarations };
		const compared = loaderRequestComparison(input, other, control)!;
		expect(compared.control.declarations).toEqual(candidate.declarations);
	});

	test("isn't one that the source has another text for", () => {
		const { input, candidate, control } = modules("require(`./tray.cjs`);");
		const other = withLast(candidate, (record) => [{ ...record, require: "./lid.cjs" }]);
		expect(loaderRequestComparison(input, other, control)).toBeUndefined();
	});

	test.each([
		["what a call gives", "require(pick());"],
		["a variable that changes", 'let a = "./tray.cjs"; a = pick(); require(a);'],
		["one of two variables", 'const a = "./tray.cjs"; { const a = pick(); require(a); }'],
	])("isn't one for %s", (_request, text) => {
		const { input, candidate, control } = modules(text);
		const known = modules("require(`./tray.cjs`);").candidate.inputs.imports.at(-1)!;
		const guessed = {
			...candidate,
			inputs: {
				...candidate.inputs,
				imports: [
					...candidate.inputs.imports,
					{ ...known, line: 1, column: text.lastIndexOf("require(") + 9 },
				],
			},
		};
		expect(loaderRequestComparison(input, guessed, control)).toBeUndefined();
	});

	test("leaves a request that only the control has", () => {
		const { input, candidate, control } = modules(
			'require(`./tray.cjs`); require("./lid.cjs");',
		);
		const lost = withLast(candidate, () => []);
		expect(loaderRequestComparison(input, lost, control)).toBeUndefined();
	});
});

describe("a file that is only resolved", () => {
	test.each([
		["a created loader", 'open.resolve("./tray.cjs");'],
		[
			"one beside a call of the host",
			'notify("./tray.cjs"); open.resolve("./tray.cjs");',
		],
	])("is all that differs for %s", (_loader, text) => {
		const { input, candidate, control } = modules(made + text, "module");
		const compared = loaderRequestComparison(input, candidate, control)!;
		expect([...compared.exclusions]).toEqual([RESOLVED_FILE]);
		expect(compared.control.inputs).toEqual(candidate.inputs);
	});

	test.each([
		["that another call loads", 'open.resolve("./tray.cjs"); open("./tray.cjs");'],
		[
			"that a variable of the host can load",
			'globalThis.load = open; load("./tray.cjs"); open.resolve("./tray.cjs");',
		],
		["that the call loads", 'open("./tray.cjs");'],
	])("isn't one %s", (_file, text) => {
		const { input, candidate, control } = modules(made + text, "module");
		const resolved = withLast(candidate, (record) => [{ ...record, resolveOnly: true }]);
		expect(loaderRequestComparison(input, resolved, control)).toBeUndefined();
	});
});

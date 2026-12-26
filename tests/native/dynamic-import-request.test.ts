import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

function compareImport(
	name: string,
	source: string,
	dependencies: Record<string, string>,
	reference?: string | { stdout: string },
	main = "main.mjs",
) {
	const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-import-request-"));
	try {
		for (const [file, text] of Object.entries(dependencies))
			writeFileSync(path.join(outDir, file), text);
		const fixture = path.join(outDir, main);
		mkdirSync(path.dirname(fixture), { recursive: true });
		writeFileSync(fixture, source);
		const expected =
			reference === undefined
				? nodeReferenceOutput([fixture])
				: typeof reference === "string"
					? nodeReferenceOutput(["--js-defer-import-eval", "--input-type=module", "-"], {
							cwd: outDir,
							input: reference,
						})
					: reference.stdout;
		const pair = buildBackendPairFromOneProgramImage({ fixture, name, outDir });
		for (const binary of [pair.compiled, pair.interpreted])
			for (const env of [{}, STRESS_ENV])
				expect(runToStdout(binary, { env })).toBe(expected);
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
}

it("shares the JSON default export between static and dynamic imports", () => {
	compareImport(
		"json-import",
		`import data from "./roster.json" with { type: "json" };
JSON.parse = () => { throw new Error("modified JSON.parse"); };
const ns = await import("./roster.json", { get with() {
	console.log("options");
	return Object.create({ ignored: "inherited" }, {
		type: { enumerable: true, value: "json" },
		ignored: { value: "non-enumerable" },
	});
}});
const other = await import("./other.json", { with: { type: "json" } });
console.log(ns.default === data, data.name, Object.keys(ns).join(","), other.default.name);
`,
		{ "roster.json": '{"name":"Linden"}', "other.json": '{"name":"Willow"}' },
	);
}, 300_000);

it("rejects invalid import attributes without running the module", () => {
	compareImport(
		"invalid-import-attributes",
		`const marker = new Error("getter");
const calls = [
	() => import("./roster.json"),
	() => import("./roster.json", null),
	() => import("./roster.json", { with: 1 }),
	() => import("./roster.json", { with: { type: false } }),
	() => import("./roster.json", { with: { type: "opaque" } }),
	() => import("./other.mjs", { with: { type: "json" } }),
	() => import("./roster.json", { with: { get type() { throw marker; } } }),
];
for (const start of calls) {
	const promise = start();
	console.log(promise instanceof Promise);
	try { await promise; } catch (error) { console.log(error.name, error.code, error === marker); }
}
`,
		{
			"roster.json": '{"name":"Linden"}',
			"other.mjs": 'console.log("unexpected evaluation"); export default 1;',
		},
	);
}, 300_000);

it("rejects a dynamic-only syntax error and still loads healthy modules", () => {
	compareImport(
		"dynamic-import-syntax-error",
		`const loading = import("./broken.mjs");
console.log("started");
try { await loading; } catch (error) { console.log(error instanceof SyntaxError); }
console.log((await import("./healthy.mjs")).default);
`,
		{
			"broken.mjs": 'import "./healthy.mjs"; export const broken = ;',
			"healthy.mjs": 'console.log("healthy evaluated"); export default "Linden";',
		},
	);
}, 300_000);

it("rejects a dynamic link error before evaluating any of its dependencies", () => {
	compareImport(
		"dynamic-import-link-error",
		`try { await import("./broken.mjs"); } catch (error) { console.log(error instanceof SyntaxError); }
console.log((await import("./healthy.mjs")).default);
`,
		{
			"broken.mjs": 'import { missing } from "./healthy.mjs";',
			"healthy.mjs": 'console.log("healthy evaluated"); export default "Linden";',
		},
	);
}, 300_000);

it.each([
	["a missing", 'export { missing } from "./healthy.mjs";'],
	["an ambiguous", 'export { shared } from "./stars.mjs";'],
])(
	"rejects literal and computed imports of %s reexport before evaluating any dependency",
	(_kind, broken) => {
		compareImport(
			"dynamic-import-reexport-error",
			`const computed = "./broken.mjs";
for (const load of [() => import("./broken.mjs"), () => import(computed)])
	try { await load(); } catch (error) { console.log(error instanceof SyntaxError); }
console.log(Object.keys(await import("./stars.mjs")).join());
`,
			{
				"broken.mjs": broken,
				"healthy.mjs": 'console.log("healthy evaluated"); export const own = 1;',
				"stars.mjs": 'export * from "./left.mjs"; export * from "./right.mjs";',
				"left.mjs":
					'console.log("left evaluated"); export * from "./healthy.mjs"; export const shared = 1;',
				"right.mjs":
					'console.log("right evaluated"); export * from "./healthy.mjs"; export const shared = 1;',
			},
		);
	},
	300_000,
);

it("rejects with the error that keeps a dependency from loading and evaluates nothing", () => {
	compareImport(
		"dynamic-import-load-errors",
		`for (const load of [
	() => import("./syntax.mjs"),
	() => import("./json.mjs"),
	() => import("./file.mjs"),
	() => import("./package.mjs"),
	() => import("./type.mjs"),
	() => import("./builtin.mjs"),
])
	try { await load(); } catch (error) { console.log(error.name, error.code); }
`,
		{
			"syntax.mjs": 'import "./effect.mjs"; import "./duplicate.mjs";',
			"duplicate.mjs": "let twice; let twice;",
			"json.mjs": 'import "./effect.mjs"; import "./broken.json" with { type: "json" };',
			"broken.json": '{ "trailing": 1, }',
			"file.mjs": 'import "./effect.mjs"; import "./absent.mjs";',
			"package.mjs": 'import "./effect.mjs"; import "absent-package";',
			"type.mjs": 'import "./effect.mjs" with { type: "opaque" };',
			"builtin.mjs": 'import "./effect.mjs"; import "node:path" with { type: "json" };',
			"effect.mjs": 'console.log("unexpected evaluation");',
		},
	);
}, 300_000);

it("rejects a dependency's unknown import attribute as a SyntaxError", () => {
	// Node.js evaluates the module, although it supports no `flavor` attribute either.
	compareImport(
		"import-attribute-key",
		`try { await import("./keyed.mjs"); } catch (error) { console.log(error.name); }`,
		{
			"keyed.mjs": 'import "./effect.mjs" with { flavor: "plain" };',
			"effect.mjs": 'console.log("unexpected evaluation");',
		},
		{ stdout: "SyntaxError\n" },
	);
}, 300_000);

it("evaluates a failing cycle once and rejects every import of its members with one error", () => {
	compareImport(
		"dynamic-import-failing-cycle",
		`const errors = [];
const load = (start) => start().then(() => console.log("loaded"), (error) => errors.push(error));
load(() => import("./first.mjs"))
	.then(() => load(() => import("./first.mjs")))
	.then(() => load(() => import("./second.mjs")))
	.then(() => load(() => import("./importer.mjs")))
	.then(() => load(() => import("./apart.mjs")))
	.then(() => console.log(errors.length, new Set(errors).size, errors[0].name));
`,
		{
			"first.mjs":
				'import { second } from "./second.mjs"; console.log("first evaluated"); export const first = second;',
			"second.mjs":
				'import { first } from "./first.mjs"; console.log("second evaluated"); export const second = first;',
			"importer.mjs": 'import "./second.mjs"; console.log("importer evaluated");',
			"apart.mjs": 'console.log("apart evaluated");',
		},
	);
}, 300_000);

it("gives a bytes module a Uint8Array over an immutable buffer, whatever the program replaced", () => {
	const files = {
		"none.txt": "",
		"one.txt": "a",
		"two.txt": "\u00e9",
		"three.txt": "\u20ac",
	};
	compareImport(
		"bytes-modules",
		`import two from "./two.txt" with { type: "bytes" };
const Bytes = Uint8Array;
globalThis.Uint8Array = undefined;
Bytes.fromBase64 = () => { throw new Error("modified fromBase64"); };
for (const load of [
	() => import("./none.txt", { with: { type: "bytes" } }),
	() => import("./one.txt", { with: { type: "bytes" } }),
	() => import("./two.txt", { with: { type: "bytes" } }),
	() => import("./three.txt", { with: { type: "bytes" } }),
]) {
	const { default: value } = await load();
	console.log(value instanceof Bytes, value.buffer.immutable, value === two, value.join());
}
`,
		files,
		`import { readFileSync } from "node:fs";
for (const file of ${JSON.stringify(Object.keys(files))})
	console.log(true, true, file === "two.txt", [...readFileSync(file)].join());
`,
	);
}, 300_000);

it("decodes text and JSON modules without their byte order mark", () => {
	compareImport(
		"import-byte-order-mark",
		`import text from "./marked.txt" with { type: "text" };
import data from "./marked.json" with { type: "json" };
import bytes from "./marked.txt" with { type: "bytes" };
console.log(text.length, data.length, bytes.length);
`,
		{ "marked.txt": "\uFEFFLinden", "marked.json": '\uFEFF"Willow"' },
		{ stdout: "6 6 9\n" },
	);
}, 300_000);

it("keeps the modules of one file apart by type when the file lies above the program", () => {
	compareImport(
		"import-types-above-entry",
		`import data from "../../roster.json" with { type: "json" };
import text from "../../roster.json" with { type: "text" };
const load = async (type) => (await import("../../roster.json", { with: { type } })).default;
console.log(data.name, text, (await load("json")) === data, (await load("text")) === text);
console.log((await load("bytes")).length);
`,
		{ "roster.json": '{"name":"Linden"}' },
		{ stdout: 'Linden {"name":"Linden"} true true\n17\n' },
		"app/bin/main.mjs",
	);
}, 300_000);

it("loads the type an import names while it runs, without evaluating the file", () => {
	compareImport(
		"computed-import-type",
		`for (const type of ["text", "bytes"]) {
	const { default: value } = await import("./module.mjs", { with: { type } });
	console.log(typeof value, value.length);
}
try { await import("./absent.txt", { with: { type: "text" } }); } catch (error) { console.log(error.code); }
console.log((await import("./module.mjs")).default);
`,
		{ "module.mjs": 'console.log("evaluated"); export default "Linden";' },
		`import { statSync } from "node:fs";
const { size } = statSync("module.mjs");
console.log("string", size);
console.log("object", size);
console.log("ERR_MODULE_NOT_FOUND");
console.log("evaluated");
console.log("Linden");
`,
	);
}, 300_000);

it("rejects a JavaScript source phase load before evaluating the module", () => {
	compareImport(
		"dynamic-import-source",
		`try { await import.source("./module.mjs"); } catch (error) { console.log(error.name, error.code); }`,
		{ "module.mjs": 'console.log("unexpected evaluation"); export default 1;' },
	);
}, 300_000);

it("reports what a module can't find before what doesn't link in it", () => {
	const observed = "catch((error) => console.log(error.name))";
	compareImport(
		"dynamic-import-load-first",
		`await import("./missing.mjs").${observed};
await import("./missing-source.mjs").${observed};
await import("./source.mjs").${observed};
`,
		{
			"unlinkable.mjs": 'import { absent } from "./unlinkable.mjs";\n',
			"missing.mjs": 'import "./unlinkable.mjs";\nimport "./nowhere.mjs";\n',
			"missing-source.mjs":
				'import "./unlinkable.mjs";\nimport source source from "./nowhere.mjs";\n',
			"source.mjs": 'import source from from "./source.mjs";\n',
		},
	);
}, 300_000);

it("defers synchronous evaluation until an export is read", () => {
	const observe = 'console.log("loaded"); console.log(ns.value);';
	compareImport(
		"dynamic-import-defer",
		`const ns = await import.defer("./lazy.mjs"); ${observe}`,
		{ "lazy.mjs": 'console.log("evaluated"); export const value = "Linden";' },
		`import defer * as ns from "./lazy.mjs"; ${observe}`,
	);
}, 300_000);

it("loads a built-in that only an import with options names", () => {
	compareImport(
		"dynamic-import-builtin-options",
		`const process = await import("node:process", {});
const { sep } = await import("path", { with: {} });
console.log(typeof process.cwd, sep);
`,
		{},
	);
}, 300_000);

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
	reference?: string,
) {
	const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-import-request-"));
	try {
		for (const [file, text] of Object.entries(dependencies))
			writeFileSync(path.join(outDir, file), text);
		const fixture = path.join(outDir, "main.mjs");
		writeFileSync(fixture, source);
		const expected =
			reference === undefined
				? nodeReferenceOutput([fixture])
				: nodeReferenceOutput(["--js-defer-import-eval", "--input-type=module", "-"], {
						cwd: outDir,
						input: reference,
					});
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

it("rejects a JavaScript source phase load before evaluating the module", () => {
	compareImport(
		"dynamic-import-source",
		`try { await import.source("./module.mjs"); } catch (error) { console.log(error.name, error.code); }`,
		{ "module.mjs": 'console.log("unexpected evaluation"); export default 1;' },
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

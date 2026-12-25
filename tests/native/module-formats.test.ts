import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, expect, test } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const outDir = mkdtempSync(join(tmpdir(), "mal-module-formats-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

function write(file: string, source: string): string {
	const target = join(outDir, file);
	mkdirSync(dirname(target), { recursive: true });
	writeFileSync(target, source);
	return target;
}

const COMMONJS = "exports.format = typeof module;\n";
const MODULE = "export const format = typeof module;\n";
const COMMONJS_TYPESCRIPT =
	"const format: string = typeof module;\nexports.format = format;\n";

const PACKAGES = {
	untyped: { type: undefined, plain: COMMONJS },
	module: { type: "module", plain: MODULE },
	commonjs: { type: "commonjs", plain: COMMONJS },
};

beforeAll(() => {
	for (const [name, { type, plain }] of Object.entries(PACKAGES)) {
		write(`${name}/package.json`, JSON.stringify({ name, type }));
		write(`${name}/plain`, plain);
		write(`${name}/typed.cts`, COMMONJS_TYPESCRIPT);
		write(`${name}/script.txt`, COMMONJS);
		write(`${name}/module.txt`, MODULE);
		write(`${name}/forward.cjs`, 'module.exports = require("./typed.cts");\n');
	}
});

function expectNodeOutput(name: string, entry: string): void {
	const expected = nodeReferenceOutput([entry]);
	const pair = buildBackendPairFromOneProgramImage({ fixture: entry, name, outDir });
	for (const program of [pair.compiled, pair.interpreted])
		expect(runToStdout(program)).toBe(expected);
}

test.each(Object.keys(PACKAGES))(
	"files with no, a TypeScript or an unknown extension load as in Node in the %s package",
	(name) => {
		expectNodeOutput(
			`formats-${name}`,
			write(
				`${name}/main.mjs`,
				`import { createRequire } from "node:module";
import { format as plain } from "./plain";
import { format as typed } from "./typed.cts";
import { format as forwarded } from "./forward.cjs";
const require = createRequire(import.meta.url);
console.log(plain, typed, forwarded);
console.log((await import("./plain")).format, (await import("./typed.cts")).format);
for (const load of [
	() => require("./plain"),
	() => require("./typed.cts"),
	() => require("./script.txt"),
	() => require("./module.txt"),
])
	console.log(load().format);
`,
			),
		);
	},
);

test("an import names a file by its absolute path or URL", () => {
	const plain = join(outDir, "module", "plain");
	expectNodeOutput(
		"absolute-imports",
		write(
			"module/absolute.mjs",
			`import * as byPath from ${JSON.stringify(plain)};
import * as byUrl from ${JSON.stringify(pathToFileURL(plain).href)};
console.log(byPath.format, byUrl === byPath, (await import(${JSON.stringify(plain)})) === byPath);
`,
		),
	);
});

test("a script without an extension is a program", () => {
	expectNodeOutput(
		"plain-entry",
		write(
			"untyped/bin/tool",
			'#!/usr/bin/env node\nconst { sep } = require("node:path");\nconsole.log(sep, typeof module);\n',
		),
	);
});

test("a .cts file is a program", () => {
	expectNodeOutput(
		"cts-entry",
		write(
			"module/tool.cts",
			'const { sep } = require("node:path");\nconst count: number = 1;\nconsole.log(sep, count, typeof module);\n',
		),
	);
});

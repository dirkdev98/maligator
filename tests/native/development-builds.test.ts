import { spawnSync } from "node:child_process";
import {
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { RUNTIME_PACK_OVERRIDE } from "../../src/application-build.ts";

const repositoryRoot = path.resolve(import.meta.dirname, "../..");
const project = mkdtempSync(path.join(os.tmpdir(), "mal-development-builds-"));
afterAll(() => rmSync(project, { recursive: true, force: true }));

const dependency = path.join(project, "node_modules", "tiny-dep");
mkdirSync(dependency, { recursive: true });
writeFileSync(
	path.join(dependency, "package.json"),
	JSON.stringify({ name: "tiny-dep", type: "module", main: "index.js" }),
);
writeFileSync(
	path.join(dependency, "index.js"),
	[
		"export function sum(values) { let total = 0; for (const value of values) total += value; return total; }",
		"export class Counter { #count = 0; increment() { return ++this.#count; } }",
		"export async function later(value) { await null; return value * 2; }",
		"export function* pairs(limit) { for (let i = 0; i < limit; i++) yield [i, i * i]; }",
		"export let calls = 0;",
		"export function track() { calls++; }",
	].join("\n"),
);
writeFileSync(
	path.join(project, "maligator.build.ts"),
	'export default { entry: "main.mjs", outputName: "application" };\n',
);

function writeApplication(extra: string): void {
	writeFileSync(
		path.join(project, "main.mjs"),
		[
			'import { Counter, calls, later, pairs, sum, track } from "tiny-dep";',
			'import * as dependency from "tiny-dep";',
			"const counter = new Counter();",
			"counter.increment();",
			"const squares = [...pairs(4)].map(([, square]) => square);",
			"track();",
			"console.log(sum(squares), counter.increment(), await later(21), calls, dependency.calls);",
			extra,
		].join("\n"),
	);
}

function buildWithCli(cwd = project): string {
	const env = { ...process.env };
	delete env[RUNTIME_PACK_OVERRIDE];
	const result = spawnSync(
		process.execPath,
		[path.join(repositoryRoot, "src/index.ts"), "build"],
		{
			cwd,
			env,
			encoding: "utf-8",
			maxBuffer: 64 * 1024 * 1024,
			timeout: 600_000,
		},
	);
	expect(result.status, result.stderr || result.stdout).toBe(0);
	return result.stdout.trim();
}

function runBinary(binary: string): string {
	const result = spawnSync(binary, [], {
		encoding: "utf-8",
		timeout: 60_000,
	});
	expect(result.status, result.stderr).toBe(0);
	return result.stdout;
}

describe("CLI development builds", () => {
	it.each([false, true])(
		"runs language features and Node APIs with engine.eval %s",
		(evalEnabled) => {
			const components = path.join(project, `components-${evalEnabled}`);
			mkdirSync(components);
			writeFileSync(
				path.join(components, "maligator.build.ts"),
				`export default {
					entry: "main.mjs",
					outputName: "components",
					engine: { eval: ${evalEnabled}, regexp: true, temporal: true, intl: { languages: ["de"] } },
				};\n`,
			);
			writeFileSync(
				path.join(components, "main.mjs"),
				`import { basename } from "node:path";
				import { sum } from "tiny-dep";
				const services = [
					Intl.Collator, Intl.PluralRules, Intl.NumberFormat, Intl.DateTimeFormat,
					Intl.ListFormat, Intl.DisplayNames, Intl.RelativeTimeFormat, Intl.Segmenter,
					Intl.DurationFormat,
				];
				console.log(services.every(service => typeof service === "function"));
				console.log(basename("/orchard/harvest"), sum([1, 2]), /fruit/.test("fruit"), "e\\u0301".normalize() === "\\u00e9");
				console.log(new Intl.NumberFormat("de-DE").format(1234.5), new Date(0).toTemporalInstant().epochMilliseconds);
				console.log(new URL("https://example.test/").host);\n`,
			);
			expect(runBinary(buildWithCli(components))).toBe(
				"true\nharvest 3 true true\n1.234,5 0\nexample.test\n",
			);
		},
	);

	it("preserves captured object identity and mutations across calls", () => {
		writeApplication(
			[
				"function make(payload) { const value = payload; return () => value; }",
				"const retained = new Array(3); globalThis.retainedReaders = retained;",
				"const payload = { value: 7 };",
				"for (let index = 0; index < retained.length; index++) retained[index] = make(payload);",
				"payload.value = 42;",
				"const read = retained[Number(process.argv[2] ?? 0)];",
				"console.log(read() === payload, read().value);",
			].join("\n"),
		);
		expect(runBinary(buildWithCli())).toBe("14 2 42 1 1\ntrue 42\n");
	});

	it("keeps imported functions, classes and live bindings across an application edit", () => {
		writeApplication("");
		expect(runBinary(buildWithCli())).toBe("14 2 42 1 1\n");
		writeApplication("const extra = (value) => value * 4;\nconsole.log(extra(5));");
		expect(runBinary(buildWithCli())).toBe("14 2 42 1 1\n20\n");
	});

	it("resolves relative requires inside CommonJS packages", () => {
		const commonjs = path.join(project, "commonjs");
		const greeter = path.join(commonjs, "node_modules", "greeter");
		mkdirSync(greeter, { recursive: true });
		writeFileSync(
			path.join(greeter, "package.json"),
			JSON.stringify({ name: "greeter", main: "index.js" }),
		);
		writeFileSync(
			path.join(greeter, "index.js"),
			'const { greet } = require("./greet.js");\nmodule.exports = function createGreeter(name) { return greet(name); };\n',
		);
		writeFileSync(
			path.join(greeter, "greet.js"),
			"exports.greet = (name) => `hello ${name}`;\n",
		);
		writeFileSync(
			path.join(commonjs, "settings.cjs"),
			"module.exports = { answer: 42 };\n",
		);
		writeFileSync(
			path.join(commonjs, "main.mjs"),
			'import createGreeter from "greeter";\nimport settings from "./settings.cjs";\nconsole.log(createGreeter.name, createGreeter("images"), settings.answer);\n',
		);
		writeFileSync(
			path.join(commonjs, "maligator.build.ts"),
			'export default { entry: "main.mjs", outputName: "commonjs" };\n',
		);
		expect(runBinary(buildWithCli(commonjs))).toBe("createGreeter hello images 42\n");
	});

	it("keeps Math method changes local to each worker in a built executable", () => {
		const workers = path.join(project, "workers");
		mkdirSync(workers, { recursive: true });
		for (const file of ["main.mjs", "jobs.mjs"])
			copyFileSync(
				path.join(repositoryRoot, "tests/local/worker-math-cache", file),
				path.join(workers, file),
			);
		writeFileSync(
			path.join(workers, "maligator.build.ts"),
			'export default { entry: "main.mjs", outputName: "workers", engine: { primordials: "mutable" } };\n',
		);
		expect(runBinary(buildWithCli(workers))).toBe("worker-math-cache PASS\n");
	});

	it("embeds assets and incorporates asset edits on rebuild", () => {
		const assets = path.join(project, "assets");
		mkdirSync(assets, { recursive: true });
		const greeting = path.join(assets, "greeting.txt");
		writeFileSync(greeting, "hello from an asset\n");
		writeFileSync(
			path.join(assets, "main.mjs"),
			'import { embedFile } from "maligator:assets";\nprocess.stdout.write(embedFile("./greeting.txt").text());\n',
		);
		writeFileSync(
			path.join(assets, "maligator.build.ts"),
			'export default { entry: "main.mjs", outputName: "assets" };\n',
		);
		const runWithoutSource = (binary: string) => {
			renameSync(greeting, `${greeting}.hidden`);
			try {
				return runBinary(binary);
			} finally {
				renameSync(`${greeting}.hidden`, greeting);
			}
		};

		expect(runWithoutSource(buildWithCli(assets))).toBe("hello from an asset\n");

		const edit = "edited asset\n";
		writeFileSync(greeting, edit);
		expect(runWithoutSource(buildWithCli(assets))).toBe(edit);
	});
});

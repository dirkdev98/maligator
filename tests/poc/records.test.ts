import { appendFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
	build,
	buildsNative,
	cleanCopy,
	executableDigest,
	outputs,
	preparedPack,
	recordFiles,
	removeProjects,
	sourceProject,
} from "./support.ts";
import type { Project } from "./support.ts";

afterAll(removeProjects);

/**
 * Rewrites `from` to `to` in the one record of `kind` that contains `marker`. The
 * replacement keeps the record valid JSON with the same shape, as a flipped digit
 * or letter on disk would.
 */
function tamper(target: Project, kind: string, marker: string, from: string, to: string) {
	const matching = recordFiles(target.store, kind).filter((record) =>
		record.text.includes(marker),
	);
	expect(matching.length).toBe(1);
	const { file, text } = matching[0]!;
	expect(text.split(from).length).toBe(2);
	writeFileSync(file, text.replace(from, to));
}

/** A change to the file's bytes that leaves its meaning alone. */
function touch(target: Project, file: string): void {
	appendFileSync(path.join(target.graph.root, file), "\n");
}

function expectCleanBuild(target: Project, pack: string): void {
	const clean = cleanCopy(target);
	expect(build(clean, pack).status).toBe(0);
	expect(executableDigest(target)).toBe(executableDigest(clean));
}

describe.skipIf(!buildsNative)("R11 record integrity", () => {
	let pack = "";
	beforeAll(() => {
		pack = preparedPack();
	}, 30 * 60_000);

	test("a module record whose constant changed on disk is recomputed when rediscovery reads it", () => {
		const target = sourceProject({
			"main.js":
				'import { STEP } from "./base.js"\nlet k = 10\nwhile (k > 0) { k = k - STEP }\nconsole.log(k)\n',
			"base.js": "export const STEP = 4\n",
		});
		expect(build(target, pack).status).toBe(0);
		tamper(
			target,
			"module",
			'"id":"base.js"',
			'{"kind":"number","value":"4"}',
			'{"kind":"number","value":"5"}',
		);
		// A changed manifest makes the build visit the graph again, reading every module record.
		touch(target, "package.json");
		const result = build(target, pack);
		expect(result.status, result.stderr).toBe(0);
		const { product, node } = outputs(target);
		expect(product).toBe(node);
		expect(result.trace!.counters.damagedRecords).toBe(1);
		expectCleanBuild(target, pack);
	});

	test("a product head whose export symbol changed on disk is recomputed instead of trusted", () => {
		const target = sourceProject({
			"main.js":
				'import { f1 } from "./lib.js"\nconsole.log(f1(Number(process.argv[2])))\n',
			"lib.js":
				"export function f1(x) {\n\treturn x + 1;\n}\nexport function f2(x) {\n\treturn x + 2;\n}\n",
		});
		expect(build(target, pack).status).toBe(0);
		tamper(
			target,
			"product",
			'"id":"lib.js"',
			'{"name":"f1","interface":{"kind":"function","symbol":"_mal$lib_2ejs$f1"}}',
			'{"name":"f1","interface":{"kind":"function","symbol":"_mal$lib_2ejs$f2"}}',
		);
		touch(target, "main.js");
		const result = build(target, pack);
		expect(result.status, result.stderr).toBe(0);
		const { product, node } = outputs(target, ["7"]);
		expect(product).toBe(node);
		expect(result.trace!.counters.damagedRecords).toBe(1);
		expectCleanBuild(target, pack);
	});
});

import { appendFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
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

	test("a build by another compiler reuses no warm records", () => {
		const target = sourceProject({
			"main.js": 'import { answer } from "./answer.ts"; console.log(answer);',
			"answer.ts": "export const answer: number = 42;",
		});
		const first = build(target, pack, ["--workers", "0"]);
		expect(first.status, first.stderr).toBe(0);
		const warm = build(target, pack, ["--workers", "0"]);
		expect(warm.status, warm.stderr).toBe(0);
		expect(warm.trace!.counters.parses).toBe(0);

		// Report another compiler identity, as a compiled driver does, without changing
		// the source bytes the producer hashes.
		const hook = path.join(target.root, "compiler-identity.mjs");
		writeFileSync(
			hook,
			`import { registerHooks } from "node:module";
registerHooks({
	load(url, context, nextLoad) {
		const entry = nextLoad(url, context);
		if (!url.endsWith("/driver/embedded-node.ts")) return entry;
		const source = String(entry.source).replace(
			/(embeddedCompilerIdentity: string \\| undefined = )undefined/,
			'$1"another compiler"',
		);
		return { ...entry, source };
	},
});`,
		);
		const nodeOptions = process.env.NODE_OPTIONS;
		vi.stubEnv(
			"NODE_OPTIONS",
			`${nodeOptions ?? ""} --import=${pathToFileURL(hook).href}`,
		);
		try {
			const updated = build(target, pack, ["--workers", "0"]);
			expect(updated.status, updated.stderr).toBe(0);
			expect(updated.trace!.counters.parses).toBeGreaterThan(0);
			expect(outputs(target).product).toBe("42\n");
		} finally {
			vi.unstubAllEnvs();
		}
	});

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

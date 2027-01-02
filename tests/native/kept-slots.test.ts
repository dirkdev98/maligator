import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import { buildNativeBinary, runToStdout, STRESS_ENV } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const outDir = mkdtempSync(join(tmpdir(), "mal-kept-slots-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

it.each([
	["a field of one maker's objects can get any other value", "typed-slots"],
	["a store finds the fields of an object that outgrew its cell", "grown-slots"],
	[
		"an object's own names come before those it inherits, wherever it has them",
		"numbered-slots",
	],
	[
		"a constructor gives an object its first fields one by one, as far as anybody can tell",
		"first-fields",
	],
	[
		"an object has its fields where its own class and each parent put them",
		"derived-slots",
	],
	[
		"Object.assign copies fields between instances with matching descriptors",
		"kept-slots-assign",
	],
	[
		"enumerated keys can overwrite an instance field with a different value type",
		"kept-slots-enumerated-store",
	],
	["an accessor replaces an instance field", "kept-slots-accessor"],
	[
		"deleted fields stay absent when overflow names move into the shape",
		"kept-slots-dictionary",
	],
	["a constructor can throw when its instance is unused", "kept-slots-unused-instance"],
])(
	"%s",
	(_, name) => {
		const fixture = `tests/local/${name}.mjs`;
		const expected = nodeReferenceOutput([fixture]);
		const binary = buildNativeBinary({ fixture, name, compiled: true, outDir });
		expect(runToStdout(binary)).toBe(expected);
		expect(runToStdout(binary, { env: STRESS_ENV, timeoutMs: 120_000 })).toBe(expected);
	},
	600_000,
);

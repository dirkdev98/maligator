import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/eval-private-bootstrap.cjs";
const cases = ["direct", "indirect", "function", "script"].flatMap((kind) =>
	[
		"plain",
		"sealed",
		"accessor",
		"readonly",
		"clone-accessor",
		"clone-readonly",
		"bare-sealed",
	].map((protection) => ({ kind, protection })),
);
describe("private compiler bootstrap", () => {
	const outDir = mkdtempSync(join(tmpdir(), "mal-eval-private-"));
	afterAll(() => rmSync(outDir, { recursive: true, force: true }));
	let pair: ReturnType<typeof buildBackendPairFromOneProgramImage>;
	beforeAll(() => {
		pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "eval-private",
			outDir,
			config: resolveBuildConfig({
				engine: { primordials: "mutable", eval: true, realms: true },
			}),
		});
	});
	it.each(cases)(
		"preserves cold and warm $kind compilation with $protection globals",
		({ kind, protection }) => {
			const selection = {
				EVAL_BOOTSTRAP_KIND: kind,
				EVAL_BOOTSTRAP_PROTECTION: protection,
			};
			const expected = nodeReferenceOutput([fixture], {
				env: { ...process.env, ...selection },
			});
			const sanitized = ["MAL_ASAN", "MAL_UBSAN", "MAL_TSAN"].some(
				(key) => process.env[key] === "1",
			);
			for (const binary of [pair.compiled, pair.interpreted])
				for (const env of sanitized ? [{}] : [{}, STRESS_ENV])
					expect(runToStdout(binary, { env: { ...env, ...selection } })).toBe(expected);
		},
	);
});

it("keeps language engines and host globals used only by eval", () => {
	const outDir = mkdtempSync(join(tmpdir(), "mal-eval-retention-"));
	try {
		const fixture = join(outDir, "entry.mjs");
		const source = `const path = process.getBuiltinModule('node:path');
const name = path === linkedPath ? path.basename('/sample/demo') : '';
[/^demo$/.test(name), Buffer.from('é').length, 'e\\u0301'.normalize()].join(' ');`;
		writeFileSync(
			fixture,
			`import path from "node:path"; const linkedPath = path; console.log(eval(${JSON.stringify(source)}));`,
		);
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "eval-retention",
			outDir,
			config: resolveBuildConfig({ engine: { eval: true, realms: true } }),
		});
		for (const binary of [pair.compiled, pair.interpreted])
			expect(runToStdout(binary)).toBe("true 2 é\n");
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
}, 300_000);

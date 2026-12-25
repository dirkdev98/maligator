import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildNativeBinary, HOST_MAIN, runToStdout } from "../../src/test-harness.ts";

/** By locale, options and code. */
type Answers = Record<string, Record<string, Record<string, string | null>>>;

function read<T>(name: string): T {
	return JSON.parse(
		readFileSync(`tests/local/intl-names-matrix.${name}.json`, "utf8"),
	) as T;
}
const node = read<{ answers: Answers }>("node").answers;
/** Where Maligator deliberately answers something else than Node.js. */
const differences =
	read<ReadonlyArray<{ reason: string; answers: Answers }>>("differences");

const outDir = mkdtempSync(join(tmpdir(), "mal-intl-names-matrix-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
let answers: Answers;
beforeAll(() => {
	const binary = buildNativeBinary({
		fixture: "tests/local/intl-names-matrix.js",
		name: "intl-names-matrix",
		mainFile: HOST_MAIN,
		outDir,
	});
	answers = JSON.parse(runToStdout(binary)) as Answers;
});

it("names codes as Node.js does, except for the listed differences", () => {
	const expected = structuredClone(node);
	for (const { reason, answers } of differences)
		for (const [locale, byOptions] of Object.entries(answers))
			for (const [options, byCode] of Object.entries(byOptions))
				for (const [code, answer] of Object.entries(byCode)) {
					const name = `${reason}: ${locale} ${options} ${code}`;
					expect(expected[locale]![options]![code], name).not.toBe(answer);
					expected[locale]![options]![code] = answer;
				}
	expect(answers).toEqual(expected);
});

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildNativeBinary, HOST_MAIN, runToStdout } from "../../src/test-harness.ts";

/** By locale, options and moment. */
type Answers = Record<string, Record<string, Record<string, string>>>;

function read<T>(name: string): T {
	return JSON.parse(
		readFileSync(`tests/local/intl-date-matrix.${name}.json`, "utf8"),
	) as T;
}
const node = read<{ answers: Answers }>("node").answers;
/** Where Maligator deliberately answers something else than Node.js. */
const differences =
	read<ReadonlyArray<{ reason: string; fields?: "differ"; answers: Answers }>>(
		"differences",
	);

function* entries(answers: Answers): Iterable<[path: [string, string, string], string]> {
	for (const [locale, byOptions] of Object.entries(answers))
		for (const [options, byMoment] of Object.entries(byOptions))
			for (const [moment, answer] of Object.entries(byMoment))
				yield [[locale, options, moment], answer];
}

const outDir = mkdtempSync(join(tmpdir(), "mal-intl-date-matrix-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
let answers: Answers;
beforeAll(() => {
	const binary = buildNativeBinary({
		fixture: "tests/local/intl-date-matrix.js",
		name: "intl-date-matrix",
		mainFile: HOST_MAIN,
		outDir,
	});
	answers = JSON.parse(runToStdout(binary)) as Answers;
});

it("writes dates and ranges as Node.js does, except for the listed differences", () => {
	const expected = structuredClone(node);
	for (const { answers } of differences)
		for (const [[locale, options, moment], answer] of entries(answers))
			expected[locale]![options]![moment] = answer;
	expect(answers).toEqual(expected);
});

it("lists only real differences, whose fields and numbers are those of Node.js", () => {
	/** The types of the parts with their numbers, but without names, zones and literals. */
	const fields = (answer: string) =>
		[...answer.matchAll(/\{(\w+):([^}]*)\}/g)].map(([, type, value]) => [
			type,
			type === "timeZoneName" ? "" : value!.replaceAll(/\P{Number}/gu, ""),
		]);
	for (const { reason, fields: kind, answers } of differences)
		for (const [[locale, options, moment], answer] of entries(answers)) {
			const expected = node[locale]![options]![moment]!;
			const name = `${reason}: ${locale} ${options} ${moment}`;
			expect(answer, name).not.toBe(expected);
			if (kind !== "differ") expect(fields(answer), name).toEqual(fields(expected));
		}
});

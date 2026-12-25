import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildNativeBinary, HOST_MAIN, runToStdout } from "../../src/test-harness.ts";

/** By locale, options and moment. */
type Answers = Record<string, Record<string, Record<string, string>>>;

interface DifferenceGroup {
	readonly reason: string;
	readonly differentParts?: ReadonlyArray<string>;
	readonly answers: Answers;
}

function read<T>(name: string): T {
	return JSON.parse(
		readFileSync(`tests/local/intl-date-matrix.${name}.json`, "utf8"),
	) as T;
}
const node = read<{ answers: Answers }>("node").answers;
/** Where Maligator deliberately answers something else than Node.js. */
const differences = read<ReadonlyArray<DifferenceGroup>>("differences");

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

it("documents each real difference and preserves Node.js part types and numbers outside those documented", () => {
	const fields = (answer: string, moment: string) =>
		moment === "resolved"
			? answer.split(", ").map((field) => field.split(": ", 2))
			: [...answer.matchAll(/\{(\w+):([^}]*)\}/g)].map(([, type, value]) => [
					type,
					type === "timeZoneName" ? "" : value!.replaceAll(/\P{Number}/gu, ""),
				]);
	for (const { reason, differentParts = [], answers } of differences) {
		expect(reason.trim(), "each difference group has a reason").not.toBe("");
		for (const [[locale, options, moment], answer] of entries(answers)) {
			const expected = node[locale]![options]![moment]!;
			const name = `${reason}: ${locale} ${options} ${moment}`;
			expect(answer, name).not.toBe(expected);
			const actualFields = fields(answer, moment);
			const nodeFields = fields(expected, moment);
			for (const part of differentParts) {
				const isPart = ([type]: Array<string | undefined>) => type === part;
				expect(actualFields.filter(isPart), `${name} (${part})`).not.toEqual(
					nodeFields.filter(isPart),
				);
			}
			const shared = ([type]: Array<string | undefined>) =>
				!differentParts.includes(type!);
			expect(actualFields.filter(shared), name).toEqual(nodeFields.filter(shared));
		}
	}
});

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildNativeBinary, HOST_MAIN, runToStdout } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/intl-default-locale.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-intl-default-locale-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
let binary: string;
let defaultOutput: string;
beforeAll(() => {
	binary = buildNativeBinary({
		fixture,
		name: "intl-default-locale",
		mainFile: HOST_MAIN,
		outDir,
		intlLanguages: ["nl", "de"],
	});
	defaultOutput = run({});
});

function run(variables: Record<string, string>) {
	return runToStdout(binary, {
		// The harness adds the variables of the test run, where only an empty one can hide them.
		env: { LC_ALL: "", LC_MESSAGES: "", LANG: "", ...variables },
	});
}

function runNode(variables: Record<string, string>) {
	const { LC_ALL: _all, LC_MESSAGES: _messages, LANG: _lang, ...env } = process.env;
	return nodeReferenceOutput([fixture], { env: { ...env, ...variables } });
}

it.each<Record<string, string>>([
	{},
	{ LC_ALL: "nl_NL.UTF-8", LC_MESSAGES: "de_DE", LANG: "de_DE" },
	{ LC_MESSAGES: "nl_BE", LANG: "de_DE" },
	{ LANG: "de_AT.ISO8859-1" },
	{ LC_TIME: "nl_NL.UTF-8", LC_NUMERIC: "nl_NL.UTF-8" },
	{ LANG: "en_GB.UTF-8" },
	{ LC_ALL: "C", LANG: "nl_NL.UTF-8" },
	{ LC_ALL: "C.UTF-8" },
	{ LANG: "POSIX" },
	{ LANG: "en_US_POSIX" },
])("every service follows %j as Node.js does", (variables) => {
	const output = Object.keys(variables).length === 0 ? defaultOutput : run(variables);
	expect(output).toBe(runNode(variables));
});

it.each(["fr_FR.UTF-8", "tlh", "xx_YY", "not a locale"])(
	"%s, which the program doesn't link, means en-US",
	(LC_ALL) => {
		expect(run({ LC_ALL })).toBe(defaultOutput);
	},
);

it("leaves out the modifier of a locale", () => {
	expect(run({ LANG: "de_DE@euro" })).toBe(run({ LANG: "de_DE" }));
});

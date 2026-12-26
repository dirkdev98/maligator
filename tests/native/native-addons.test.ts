import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildNativeBinary,
	buildsEvalFixtures,
	runToStdout,
} from "../../src/test-harness.ts";
import { defaultProductEvalConfig } from "../helpers/native-eval-config.ts";

const FILES = {
	"main.cjs": `const { createRequire } = require("node:module");
const path = require("node:path");
const cases = {
	"a literal request": () => require("./addon/sample.node"),
	"a request without the extension": () => require("./addon/sample"),
	"a computed path": () => require(path.join(__dirname, "addon", "sample.node")),
	"a created require": () => createRequire(__filename)("./addon/sample.node"),
	"a package whose main is an addon": () => require("sample-addon"),
	"a package that looks for the addon": () => require("sample-finder")("sample"),
	"a missing addon": () => require("./addon/missing.node"),
	"a missing addon at a computed path": () => require(path.join(__dirname, "addon", "missing.node")),
};
for (const [name, load] of Object.entries(cases)) {
	let result = ["loaded"];
	try {
		load();
	} catch (error) {
		result = [error instanceof Error, error.code, error.message.replaceAll(__dirname, "<root>")];
	}
	console.log(JSON.stringify([name, result]));
}
`,
	"static.mjs": 'import sample from "./addon/sample.node";\nconsole.log(sample);\n',
	"package.mjs": 'import sample from "sample-addon";\nconsole.log(sample);\n',
	"addon/sample.node": "not a library\n",
	"node_modules/sample-addon/package.json": JSON.stringify({
		name: "sample-addon",
		version: "1.0.0",
		main: "./sample.node",
	}),
	"node_modules/sample-addon/sample.node": "not a library\n",
	"node_modules/sample-finder/package.json": JSON.stringify({
		name: "sample-finder",
		version: "1.0.0",
	}),
	"node_modules/sample-finder/index.js": `const path = require("path");
module.exports = (name) => {
	for (const directory of ["build", "out", "addon"]) {
		const file = path.join(__dirname, "..", "..", directory, name + ".node");
		try {
			return require(file);
		} catch (error) {
			if (error.code !== "MODULE_NOT_FOUND") throw error;
		}
	}
	throw new Error("found nothing");
};
`,
};

const refusal = (file: string) => [
	true,
	"ERR_DLOPEN_FAILED",
	`Cannot load the native addon '<root>/${file}': a compiled program has no Node-API. Call native code through maligator:ffi instead.`,
];

const REFUSED = {
	"a literal request": "addon/sample.node",
	"a request without the extension": "addon/sample.node",
	"a computed path": "addon/sample.node",
	"a created require": "addon/sample.node",
	"a package whose main is an addon": "node_modules/sample-addon/sample.node",
	"a package that looks for the addon": "addon/sample.node",
};

describe.each([
	["without eval", false],
	["with eval", true],
])("a native addon %s", (label, evalEnabled) => {
	const skip = evalEnabled && !buildsEvalFixtures();
	let root: string;
	let lines: Map<string, [boolean, string, string]>;

	beforeAll(() => {
		if (skip) return;
		root = realpathSync(mkdtempSync(path.join(tmpdir(), "mal-native-addons-")));
		for (const [name, text] of Object.entries(FILES)) {
			const file = path.join(root, name);
			mkdirSync(path.dirname(file), { recursive: true });
			writeFileSync(file, text);
		}
		const binary = buildNativeBinary({
			fixture: path.join(root, "main.cjs"),
			name: `native-addons-${label.replace(" ", "-")}`,
			outDir: path.join(root, "out"),
			...(evalEnabled ? { config: defaultProductEvalConfig() } : {}),
		});
		lines = new Map(
			runToStdout(binary)
				.trimEnd()
				.split("\n")
				.map((line) => JSON.parse(line) as [string, [boolean, string, string]]),
		);
	}, 300_000);

	afterAll(() => {
		if (root !== undefined) rmSync(root, { recursive: true, force: true });
	});

	it.skipIf(skip).each(Object.entries(REFUSED))(
		"reports the complete refusal for %s",
		(name, file) => {
			expect(lines.get(name)).toEqual(refusal(file));
		},
	);

	it.skipIf(skip).each([
		["static.mjs", "./addon/sample.node"],
		["package.mjs", "node_modules/sample-addon/sample.node"],
	])("does not build with the static import in %s", (entry, addon) => {
		const identifyingFields = [entry, addon, "maligator:ffi"]
			.map((part) => `(?=[\\s\\S]*${RegExp.escape(part)})`)
			.join("");
		expect(() =>
			buildNativeBinary({
				fixture: path.join(root, entry),
				name: "native-addon-import",
				outDir: path.join(root, "out"),
				...(evalEnabled ? { config: defaultProductEvalConfig() } : {}),
			}),
		).toThrow(
			new RegExp(
				`${identifyingFields}(?=[\\s\\S]*(?:no Node-API|Node-API[^.]*not (?:available|supported)))`,
			),
		);
	});

	it.skipIf(skip)("reports a missing addon as a missing file", () => {
		for (const [name, request] of [
			["a missing addon", "./addon/missing.node"],
			["a missing addon at a computed path", "<root>/addon/missing.node"],
		] as const) {
			const [isError, code, message] = lines.get(name)!;
			expect([isError, code, message.split("\n")[0]], name).toEqual([
				true,
				"MODULE_NOT_FOUND",
				`Cannot find module '${request}'`,
			]);
		}
	});
});

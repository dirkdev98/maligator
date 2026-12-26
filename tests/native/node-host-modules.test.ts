import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
} from "../../src/test-harness.ts";

function expectBothProducts(
	files: Readonly<Record<string, string>>,
	expected: string,
): void {
	const root = mkdtempSync(join(tmpdir(), "mal-node-host-"));
	try {
		for (const [name, content] of Object.entries(files)) {
			const location = join(root, name);
			mkdirSync(dirname(location), { recursive: true });
			writeFileSync(location, content);
		}
		const { compiled, interpreted } = buildBackendPairFromOneProgramImage({
			fixture: join(root, "main.mjs"),
			name: "node-host",
			outDir: root,
		});
		expect(runToStdout(compiled)).toBe(expected);
		expect(runToStdout(interpreted)).toBe(expected);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

it("resolves the bare sqlite package alongside the prefix-only SQLite built-in", () => {
	expectBothProducts(
		{
			"main.mjs": `
import { DatabaseSync } from "node:sqlite";
import sqlite from "sqlite";
import commonjs from "./common.cjs";
const db = new DatabaseSync(":memory:");
console.log(db.prepare("SELECT 1 AS n").get().n);
console.log(sqlite.source, commonjs.source, commonjs.DatabaseSync === DatabaseSync);
db.close();
`,
			"common.cjs": `
exports.source = require("sqlite").source;
exports.DatabaseSync = require("node:sqlite").DatabaseSync;
`,
			"node_modules/sqlite/package.json": '{"name":"sqlite","main":"index.cjs"}',
			"node_modules/sqlite/index.cjs": 'module.exports = {source: "npm"};',
		},
		"1\nnpm npm true\n",
	);
});

it("shares Web Streams compression constructors between imports, require and globals", () => {
	expectBothProducts(
		{
			"main.mjs": `
import { CompressionStream as Encoder, DecompressionStream as Decoder } from "node:stream/web";
import commonjs from "./common.cjs";
console.log(Encoder === CompressionStream, Decoder === DecompressionStream);
console.log(Encoder === commonjs.CompressionStream, Decoder === commonjs.DecompressionStream);
console.log(typeof new Encoder("gzip").readable.getReader, typeof new Decoder("gzip").writable.getWriter);
`,
			"common.cjs": 'module.exports = require("stream/web");',
		},
		"true true\ntrue true\nfunction function\n",
	);
});

it("loads node:vm and reports the disabled engine policy when asked to execute code", () => {
	expectBothProducts(
		{
			"main.mjs": `
import { runInThisContext } from "node:vm";
import commonjs from "./common.cjs";
console.log(runInThisContext === commonjs.runInThisContext);
try {
	runInThisContext("40 + 2");
} catch (error) {
	if (!/eval.*disabled/i.test(error.message) || !error.message.includes("engine.eval"))
		throw error;
	console.log("rejected");
}
`,
			"common.cjs": 'module.exports = require("vm");',
		},
		"true\nrejected\n",
	);
});

it("loads util/types without an application import of util or Map", () => {
	expectBothProducts(
		{
			"main.mjs": `
import types, { isTypedArray } from "node:util/types";
import commonjs from "./common.cjs";
console.log(types === commonjs, isTypedArray(new Uint8Array(1)), isTypedArray([]));
`,
			"common.cjs": 'module.exports = require("util/types");',
		},
		"true true false\n",
	);
});

it("initializes dependencies when createRequire loads a computed built-in name", () => {
	expectBothProducts(
		{
			"main.mjs": `
import { createRequire } from "node:module";
const load = createRequire(import.meta.url);
const sys = load(["s", "ys"].join(""));
console.log(typeof sys.getSystemErrorMap().get);
`,
		},
		"function\n",
	);
});

it("imports node:process exports by name and as a namespace as Node does", () => {
	expectBothProducts(
		{
			"main.mjs": `
import process, { cpuUsage, emitWarning, exitCode, hrtime, title, uptime } from "node:process";
import * as namespace from "node:process";
console.log(cpuUsage === process.cpuUsage, emitWarning === process.emitWarning);
console.log(hrtime === process.hrtime, typeof uptime(), title === process.title);
console.log(exitCode === undefined, namespace.default === process);
console.log(namespace.cwd === process.cwd, "emit" in namespace, "on" in namespace);
`,
		},
		"true true\ntrue number true\ntrue true\ntrue false false\n",
	);
});

// The store tells boot sessions apart on Darwin by the wall clock less os.uptime(), so
// a product has to report the same whole-second uptime as Node to recover the same boot.
it.runIf(process.platform === "darwin")(
	"recovers the boot second from os.uptime() and the wall clock as Node does",
	() => {
		const program = `import { uptime } from "node:os";
for (;;) {
	const before = Math.floor(Date.now() / 1000);
	const seconds = uptime();
	if (Math.floor(Date.now() / 1000) === before) {
		console.log(Number.isInteger(seconds), before - seconds);
		break;
	}
}
`;
		const node = spawnSync(process.execPath, ["--input-type=module", "-e", program], {
			encoding: "utf8",
		});
		expect(node.stdout).toMatch(/^true \d+\n$/);
		expectBothProducts({ "main.mjs": program }, node.stdout);
	},
);

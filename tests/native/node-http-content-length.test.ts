import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildNativeBinary, HOST_MAIN, runToStdout } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/node-http-content-length.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-node-http-content-length-"));
let binary: string;
beforeAll(() => {
	binary = buildNativeBinary({
		fixture,
		name: "node-http-content-length",
		mainFile: HOST_MAIN,
		outDir,
	});
});
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

const environment = (selection: string) => ({
	...process.env,
	HTTP_LENGTH_CASE: selection,
});
const lines = (selection: string) =>
	runToStdout(binary, { env: environment(selection), timeoutMs: 30_000 })
		.trim()
		.split("\n");

// Node sends the surplus, which a keep-alive peer reads as the start of another message.
it.each([
	["surplusEnd", "|5 \u00e2|5 \u00e2"],
	["surplusWrites", "|abc|abc"],
])(
	"ends a response at its declared length and keeps the connection (%s)",
	(ending, wire) => {
		expect(lines(`server ${ending}`)).toEqual([
			"finish /1",
			"finish /2",
			"closed false",
			JSON.stringify(wire),
		]);
	},
);

it.each(["missing", "missingWrites"])(
	"closes the connection after a response shorter than its length (%s)",
	(ending) => {
		expect(lines(`server ${ending}`)).toEqual(["finish /1", "closed true", '"|a"']);
	},
);

it("ends a request at its declared length and reuses the connection", () => {
	expect(lines("client surplusWrites")).toEqual(['"|abc|abc"']);
});

it("sends the next request on a new connection after one shorter than its length", () => {
	expect(lines("client missing")).toEqual(['"|a |a"']);
});

it.each(["server", "client"])(
	"throws Node's mismatch error under strictContentLength (%s)",
	(side) => {
		for (const ending of ["exact", "surplusEnd", "surplusWrites", "missing"]) {
			const selection = `${side} ${ending} strict`;
			const node = nodeReferenceOutput([fixture], { env: environment(selection) });
			expect(lines(selection).join("\n"), selection).toBe(node.trim());
		}
	},
);

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	buildNativeBinary,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const nodeFixture = "tests/local/node-http-request-timeouts.mjs";
const serveFixture = "tests/local/http-serve-request-timeouts.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-http-request-timeouts-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

let expected: string;
let pair: ReturnType<typeof buildBackendPairFromOneProgramImage>;
let serveBinary: string;
beforeAll(() => {
	expected = nodeReferenceOutput([nodeFixture], { timeout: 30000 });
	pair = buildBackendPairFromOneProgramImage({
		fixture: nodeFixture,
		name: "node-http-request-timeouts",
		mainFile: HOST_MAIN,
		outDir,
	});
	serveBinary = buildNativeBinary({
		fixture: serveFixture,
		name: "http-serve-request-timeouts",
		mainFile: HOST_MAIN,
		outDir,
	});
});

it.each(["compiled", "interpreted"] as const)(
	"answers node:http requests that miss their deadline as Node does with %s execution",
	(backend) => {
		expect(runToStdout(pair[backend], { timeoutMs: 30000 })).toBe(expected);
	},
);

it("answers node:http requests that miss their deadline under GC stress", () => {
	expect(runToStdout(pair.compiled, { env: STRESS_ENV, timeoutMs: 60000 })).toBe(
		expected,
	);
});

it("answers serve requests that miss their deadline with the same 408", () => {
	const lines = runToStdout(serveBinary, { timeoutMs: 30000 }).trimEnd().split("\n");
	const labels = ["idle connection", "body stalled"];
	expect(lines).toHaveLength(labels.length);
	for (const [index, label] of labels.entries()) {
		const line = lines[index]!;
		const prefix = `${label} `;
		expect(line.startsWith(prefix)).toBe(true);
		const response = JSON.parse(line.slice(prefix.length)) as string;
		const boundary = response.indexOf("\r\n\r\n");
		expect(boundary, response).toBeGreaterThan(0);
		const [status, ...headers] = response.slice(0, boundary).split("\r\n");
		expect(status).toMatch(/^HTTP\/1\.1 408(?:[ \t]|$)/);
		expect(headers.some((header) => /^connection:[ \t]*close[ \t]*$/i.test(header))).toBe(
			true,
		);
		expect(response.slice(boundary + 4)).toBe("");
	}
});

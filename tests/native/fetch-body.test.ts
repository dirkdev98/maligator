import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	assertResultPass,
	buildBackendPairFromOneProgramImage,
	buildNativeBinary,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-fetch-body-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("Request and Response Body streams", () => {
	let compiled: string;
	let interpreted: string;

	beforeAll(() => {
		compiled = buildNativeBinary({
			fixture: "tests/local/fetch_body.js",
			name: "fetch-body-compiled",
			mainFile: HOST_MAIN,
			outDir,
		});
		interpreted = buildNativeBinary({
			fixture: "tests/local/fetch_body.js",
			name: "fetch-body-interpreted",
			compiled: false,
			mainFile: HOST_MAIN,
			outDir,
		});
	});

	it("passes compiled", () => {
		assertResultPass(runToStdout(compiled));
	});

	it("passes interpreted", () => {
		assertResultPass(runToStdout(interpreted));
	});

	it("passes compiled under GC stress", () => {
		assertResultPass(runToStdout(compiled, { env: STRESS_ENV }));
	});

	it("passes interpreted under GC stress", () => {
		assertResultPass(runToStdout(interpreted, { env: STRESS_ENV }));
	});
});

it("serves a streamed response through the retained native body methods", () => {
	const binary = buildNativeBinary({
		fixture: "tests/local/builtin-member-stream-response.mjs",
		name: "builtin-member-stream-response",
		outDir,
		config: resolveBuildConfig({ engine: { eval: false, realms: false } }),
		production: true,
	});
	expect(runToStdout(binary, { env: STRESS_ENV })).toBe("200 ok\n");
}, 120_000);

it("clones and consumes byte-backed responses", () => {
	const binary = buildNativeBinary({
		fixture: "tests/local/fetch-byte-body.mjs",
		name: "fetch-byte-body",
		outDir,
		config: resolveBuildConfig({ engine: { eval: false, realms: false } }),
		production: true,
	});
	expect(runToStdout(binary, { env: STRESS_ENV })).toBe("false,AB,true,TypeError,AB\n");
}, 120_000);

it("a body getter materializes a consumed byte stream in the locked state", () => {
	const binary = buildNativeBinary({
		fixture: "tests/local/fetch-byte-body-stream.mjs",
		name: "fetch-byte-body-stream",
		outDir,
		config: resolveBuildConfig({ engine: { eval: false, realms: false } }),
		production: true,
	});
	expect(runToStdout(binary, { env: STRESS_ENV })).toBe("AB,true\n");
}, 120_000);

it("serializes JSON through a statically selected Response factory", () => {
	const binary = buildNativeBinary({
		fixture: "tests/local/fetch-response-static-json.mjs",
		name: "fetch-response-static-json",
		outDir,
		config: resolveBuildConfig({ engine: { eval: false, realms: false } }),
		production: true,
	});
	expect(runToStdout(binary, { env: STRESS_ENV })).toBe('{"value":"é"}\n');
}, 120_000);

it.each([
	["constructs a Request and a File", "fetch-selected-constructors"],
	["round-trips multipart data created by Response.formData", "fetch-selected-form-data"],
])(
	"%s in a closed production build",
	(_description, name) => {
		const fixture = `tests/local/${name}.mjs`;
		const expected = nodeReferenceOutput([fixture]);
		const binary = buildNativeBinary({
			fixture,
			name,
			outDir,
			production: true,
			config: resolveBuildConfig({ engine: { eval: false, realms: false } }),
		});
		expect(runToStdout(binary, { env: STRESS_ENV })).toBe(expected);
	},
	120_000,
);

it("observes a body method replaced by a native timer callback", () => {
	const binary = buildNativeBinary({
		fixture: "tests/local/fetch-body-reentry.mjs",
		name: "fetch-body-reentry",
		outDir,
		config: resolveBuildConfig({
			engine: { eval: false, realms: false, primordials: "locked" },
		}),
		production: true,
	});
	expect(runToStdout(binary, { env: STRESS_ENV })).toBe("true\n");
}, 120_000);

it("slices File bytes into independent Blobs with Web IDL bounds", () => {
	const fixture = "tests/local/blob-slice.mjs";
	const expected = nodeReferenceOutput([fixture]);
	const pair = buildBackendPairFromOneProgramImage({
		fixture,
		name: "blob-slice",
		mainFile: HOST_MAIN,
		outDir,
	});
	for (const binary of [pair.compiled, pair.interpreted]) {
		expect(runToStdout(binary, { env: STRESS_ENV })).toBe(expected);
	}
});

it("clones Response metadata and gives each body an independent reader", () => {
	const fixture = "tests/local/fetch-response-clone.mjs";
	const expected = nodeReferenceOutput([fixture]);
	const pair = buildBackendPairFromOneProgramImage({
		fixture,
		name: "fetch-response-clone",
		mainFile: HOST_MAIN,
		outDir,
	});
	for (const binary of [pair.compiled, pair.interpreted]) {
		expect(runToStdout(binary, { env: STRESS_ENV })).toBe(expected);
	}
});

it("feeds a response body past a page's patched stream controller methods", () => {
	const fixture = "tests/local/fetch-body-patched-controller.mjs";
	// Node's undici calls the byte controller's public methods, so it can't be the oracle.
	const expected = [
		"page stream: patched ReadableStreamDefaultController.enqueue",
		"page stream: patched ReadableByteStreamController.enqueue",
		"plain: true",
		"gzip: true",
		"cut: TypeError",
		"patched calls: 0",
		"",
	].join("\n");
	const pair = buildBackendPairFromOneProgramImage({
		fixture,
		name: "fetch-body-patched-controller",
		mainFile: HOST_MAIN,
		outDir,
	});
	for (const binary of [pair.compiled, pair.interpreted]) {
		expect(runToStdout(binary, { env: STRESS_ENV })).toBe(expected);
	}
});

function observeByobOutput(stdout: string): Array<unknown> {
	return stdout
		.trimEnd()
		.split("\n")
		.map((line) => {
			if (line.startsWith("small views: ")) {
				const { largest, ...observed } = JSON.parse(
					line.slice("small views: ".length),
				) as Record<string, unknown> & {
					largest: number;
					last: [string, number, number];
				};
				expect(largest).toBeGreaterThan(0);
				expect(largest).toBeLessThanOrEqual(observed.last[2]);
				return observed;
			}
			return /^cut: [A-Za-z]+Error\b/.exec(line)?.[0] ?? line;
		});
}

it("reads a fetched body through a BYOB reader as Node does", () => {
	const fixture = "tests/local/fetch-byob-body.mjs";
	const expected = observeByobOutput(nodeReferenceOutput([fixture]));
	const pair = buildBackendPairFromOneProgramImage({
		fixture,
		name: "fetch-byob-body",
		mainFile: HOST_MAIN,
		outDir,
	});
	for (const binary of [pair.compiled, pair.interpreted]) {
		expect(observeByobOutput(runToStdout(binary, { env: STRESS_ENV }))).toEqual(expected);
	}
});

it("keeps a Blob alive for existing requests when its object URL is revoked", () => {
	const fixture = "tests/local/blob-object-url.mjs";
	const expected = nodeReferenceOutput([fixture, "--node-oracle"]);
	const pair = buildBackendPairFromOneProgramImage({
		fixture,
		name: "blob-object-url",
		mainFile: HOST_MAIN,
		outDir,
	});
	for (const binary of [pair.compiled, pair.interpreted]) {
		expect(runToStdout(binary, { env: STRESS_ENV })).toBe(expected);
	}
});

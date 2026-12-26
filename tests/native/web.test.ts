import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	assertResultPass,
	buildNativeBinary,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-web-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

// Host-entry fixtures that self-report a "RESULT N/N" line (no "FAIL:" lines) —
// the WinterTC Min-Common-API surface + structured clone / Headers / Response /
// Request. Each runs plain and under collect-at-every-safepoint.
const FIXTURES = [
	{ name: "web globals", fixture: "tests/local/web_globals.js", interpreted: true },
	{
		name: "structuredClone",
		fixture: "tests/local/structured_clone.js",
		interpreted: true,
	},
	{
		name: "Headers iteration",
		fixture: "tests/local/headers_iter.js",
		interpreted: true,
	},
	{
		name: "Response read methods",
		fixture: "tests/local/response_read.js",
		interpreted: false,
	},
	{
		name: "Request constructor",
		fixture: "tests/local/request_ctor.js",
		interpreted: true,
	},
	{ name: "Event / EventTarget", fixture: "tests/local/events.js", interpreted: false },
];

describe.each(FIXTURES)("$name", ({ name, fixture, interpreted }) => {
	let bin: string;
	let compiledOutput: Buffer | undefined;
	const checksUTF8 = name === "web globals";
	const compiledStdout = () =>
		(compiledOutput ??= execFileSync(bin, { encoding: "buffer", timeout: 20000 }));
	let interpretedBin: string | undefined;
	beforeAll(() => {
		bin = buildNativeBinary({
			fixture,
			name: `webtest-${name.replace(/\W+/g, "-")}`,
			mainFile: HOST_MAIN,
			outDir,
		});
		if (interpreted) {
			interpretedBin = buildNativeBinary({
				fixture,
				name: `webtest-${name.replace(/\W+/g, "-")}-interpreted`,
				compiled: false,
				mainFile: HOST_MAIN,
				outDir,
			});
		}
	});

	it("passes compiled", () => {
		assertResultPass(checksUTF8 ? compiledStdout().toString("utf8") : runToStdout(bin));
	});

	it("passes under MAL_GC_STRESS + MAL_GC_VERIFY", () => {
		assertResultPass(runToStdout(bin, { env: STRESS_ENV }));
	});

	it.runIf(interpreted)("passes interpreted", () => {
		assertResultPass(runToStdout(interpretedBin!));
	});

	it.runIf(interpreted)("passes interpreted under MAL_GC_STRESS + MAL_GC_VERIFY", () => {
		assertResultPass(runToStdout(interpretedBin!, { env: STRESS_ENV }));
	});

	it.runIf(checksUTF8)("emits console strings as UTF-8", () => {
		expect(compiledStdout().includes(Buffer.from("SENTINEL é€😀\n", "utf8"))).toBe(true);
	});
});

it("ends a web program on a listener's throw after the other listeners ran", () => {
	const binary = buildNativeBinary({
		fixture: "tests/local/event-listener-throw.js",
		name: "webtest-event-listener-throw",
		mainFile: HOST_MAIN,
		outDir,
	});
	const result = spawnSync(binary, { encoding: "utf8", timeout: 20_000 });
	expect(result.status, result.stderr).toBe(1);
	expect(result.stdout).toBe("next listener\ndispatched true\n");
	expect(result.stderr).toContain("Uncaught Error: from the listener");
});

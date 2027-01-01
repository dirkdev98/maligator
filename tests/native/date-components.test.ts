import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	assertResultPass,
	buildBackendPairFromOneProgramImage,
	buildNativeBinary,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-date-components-"));

function staticReplacements(output: string): unknown {
	const report = output.match(/^STATIC (.+)$/m);
	expect(report, output).not.toBeNull();
	return JSON.parse(report![1]!);
}

describe("Date component projection", () => {
	let lockedCompiledUtc: string;
	let lockedInterpretedUtc: string;
	let mutableCompiledUtc: string;
	let amsterdam: string;
	let lockedCompiled: string;
	let transitions: string;

	beforeAll(() => {
		const locked = buildBackendPairFromOneProgramImage({
			fixture: "tests/local/date-components.js",
			name: "date-components-locked",
			outDir,
			config: resolveBuildConfig({ engine: { primordials: "locked" } }),
		});
		lockedCompiled = locked.compiled;
		const mutable = buildNativeBinary({
			fixture: "tests/local/date-components.js",
			name: "date-components-mutable",
			outDir,
			config: resolveBuildConfig({ engine: { primordials: "mutable" } }),
		});
		transitions = buildNativeBinary({
			fixture: "tests/local/date-zone-transitions.cjs",
			name: "date-zone-transitions",
			outDir,
			config: resolveBuildConfig({ engine: { primordials: "locked" } }),
		});
		lockedCompiledUtc = runToStdout(locked.compiled, { env: { TZ: "UTC" } });
		lockedInterpretedUtc = runToStdout(locked.interpreted, { env: { TZ: "UTC" } });
		mutableCompiledUtc = runToStdout(mutable, { env: { TZ: "UTC" } });
		amsterdam = runToStdout(locked.compiled, {
			env: { TZ: "Europe/Amsterdam" },
		});
	}, 600_000);

	it("preserves exact static and component behavior in both locked backends", () => {
		for (const output of [lockedCompiledUtc, lockedInterpretedUtc]) {
			assertResultPass(output);
			expect(output).toContain("ZONE 0/0");
			expect(staticReplacements(output)).toEqual({
				now: false,
				parse: false,
				UTC: false,
			});
		}
	});

	it("keeps mutable Date static dispatch observable", () => {
		assertResultPass(mutableCompiledUtc);
		expect(mutableCompiledUtc).toContain("ZONE 0/0");
		expect(staticReplacements(mutableCompiledUtc)).toEqual({
			now: true,
			parse: true,
			UTC: true,
		});
	});

	it("keeps coercive direct-call arguments rooted under GC stress", () => {
		assertResultPass(
			runToStdout(lockedCompiled, {
				env: { ...STRESS_ENV, MAL_HOST_GC: "1", TZ: "UTC" },
				timeoutMs: 60_000,
			}),
		);
	});

	it("keeps local renderers consistent across DST offsets", () => {
		assertResultPass(amsterdam);
		expect(amsterdam).toContain("ZONE -60/-120");
	});

	// Databases disagree on the time before 1940 of zones that later merged with another.
	it.each(["Europe/Berlin", "America/New_York", "Australia/Lord_Howe", "UTC"])(
		"reads and sets local fields as Node does around the changes of %s",
		(zone) => {
			const expected = execFileSync(
				process.execPath,
				["tests/local/date-zone-transitions.cjs"],
				{ encoding: "utf8", env: { ...process.env, TZ: zone } },
			);
			expect(runToStdout(transitions, { env: { TZ: zone } })).toBe(expected);
		},
	);
});

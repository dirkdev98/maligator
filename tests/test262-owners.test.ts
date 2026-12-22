import { describe, expect, it } from "vitest";
import { test262Owner } from "../src/test262/owners.ts";

describe("test262Owner", () => {
	it("gives a resolution negative that fails on a dependency's parse error to module loading", () => {
		const row = {
			verdict: "FAILED",
			layer: "parse",
			path: "test/language/module-code/instn-resolve-err-syntax-1.js",
		} as const;
		expect(test262Owner({ ...row, expectedPhase: "resolution" }).owner).toBe("SC04");
		expect(test262Owner({ ...row, expectedPhase: "parse" }).owner).toBe("SC03");
	});

	it("gives a verifier failure inside a module graph to module linking", () => {
		expect(
			test262Owner({
				verdict: "COMPILER_CRASHED",
				layer: "verifier",
				path: "test/language/module-code/verify-dfs.js",
			}).owner,
		).toBe("SC04");
		expect(
			test262Owner({
				verdict: "COMPILER_CRASHED",
				layer: "verifier",
				path: "test/staging/sm/regress/a.js",
			}).owner,
		).toBe("triage");
	});

	it("gives caller semantics of Function instances to objects and calls, not the Function constructor", () => {
		const path = "test/built-ins/Function/15.3.5.4_2-12gs.js";
		const row = { verdict: "FAILED", layer: "runtime", path } as const;
		expect(test262Owner({ ...row, features: ["caller"] }).owner).toBe("SC05");
		expect(test262Owner(row).owner).toBe("EV06");
	});

	it("gives a missing linker to the runner, even for a module test", () => {
		const row = {
			layer: "link",
			path: "test/language/module-code/verify-dfs.js",
		} as const;
		expect(test262Owner({ ...row, verdict: "HARNESS_ERROR" }).owner).toBe("SC01");
		expect(test262Owner({ ...row, verdict: "COMPILER_CRASHED" }).owner).toBe("SC04");
	});
});

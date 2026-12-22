import { describe, expect, it } from "vitest";
import { test262Owner } from "../src/test262/owners.ts";

describe("test262Owner", () => {
	it("gives a resolution negative that fails on a dependency's parse error to module loading", () => {
		const row = {
			layer: "parse",
			path: "test/language/module-code/instn-resolve-err-syntax-1.js",
		} as const;
		expect(test262Owner({ ...row, expectedPhase: "resolution" }).owner).toBe("SC04");
		expect(test262Owner({ ...row, expectedPhase: "parse" }).owner).toBe("SC03");
	});

	it("gives a verifier failure inside a module graph to module linking", () => {
		expect(
			test262Owner({ layer: "verifier", path: "test/language/module-code/verify-dfs.js" })
				.owner,
		).toBe("SC04");
		expect(
			test262Owner({ layer: "verifier", path: "test/staging/sm/regress/a.js" }).owner,
		).toBe("triage");
	});

	it("gives caller semantics of Function instances to objects and calls, not the Function constructor", () => {
		const path = "test/built-ins/Function/15.3.5.4_2-12gs.js";
		expect(test262Owner({ layer: "runtime", path, features: ["caller"] }).owner).toBe(
			"SC05",
		);
		expect(test262Owner({ layer: "runtime", path }).owner).toBe("EV06");
	});
});

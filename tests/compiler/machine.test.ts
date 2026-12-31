import { expect, test } from "vitest";
import { Arm64Machine, roles as arm64Roles } from "../../src/compiler/arm64/machine.ts";
import { Reach } from "../../src/compiler/machine.ts";
import { X64Machine, roles as x64Roles } from "../../src/compiler/x64/machine.ts";

// Only x64 needs TAG for the index, so code that breaks the rule would run on arm64.
test.each([
	["arm64", () => new Arm64Machine(Reach.short, false), arm64Roles],
	["x64", () => new X64Machine(), x64Roles],
] as const)("%s refuses an access whose base goes to its index", (_, create, roles) => {
	const { T0, T1, TAG } = roles;
	expect(() => create().loadIndexed64(T0, TAG, T0)).toThrow();
	expect(() => create().storeIndexed64(TAG, T1, T0)).toThrow();
	expect(() => create().loadIndexed64(T0, T1, T0)).not.toThrow();
	expect(() => create().storeIndexed64(T0, T1, T0)).not.toThrow();
	expect(() => create().loadIndexed64(TAG, T0, TAG)).not.toThrow();
});

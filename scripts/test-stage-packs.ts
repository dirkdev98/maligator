import { FIXTURE_PRIMORDIALS } from "../src/test-harness-defaults.ts";
import { TEST262_PACK_OPTIONS } from "../src/test262/pack-options.ts";
import type { NativeTestPackVariant } from "./native-test-pack-selection.ts";

export const DRIVER_PACK: NativeTestPackVariant = { primordials: "locked" };
export const WPT_PACK: NativeTestPackVariant = { primordials: FIXTURE_PRIMORDIALS };
export const TEST262_PACK = { primordials: "mutable", ...TEST262_PACK_OPTIONS } as const;

export type TestStagePacks =
	| { kind: "none" }
	| { kind: "fixture"; lane: "native" | "sanitizer" }
	| { kind: "fixed"; profile: NativeTestPackVariant }
	| { kind: "stage"; profile?: typeof TEST262_PACK };

export function testStagePacks(script: string, driver = false): TestStagePacks {
	if (script === "test:native") return { kind: "fixture", lane: "native" };
	if (script === "test:sanitize") return { kind: "fixture", lane: "sanitizer" };
	if (script === "test:wpt") return { kind: "fixed", profile: WPT_PACK };
	if (script === "scripts/test262.ts") return { kind: "stage", profile: TEST262_PACK };
	if (driver) return { kind: "fixed", profile: DRIVER_PACK };
	if (
		[
			"test:unit:full-only",
			"test:leak",
			"test:tsan",
			"scripts/selfhost-cli-check.ts",
			"corpus",
		].includes(script)
	)
		return { kind: "stage" };
	if (["type-check", "lint:ci", "test:rust", "test:unit"].includes(script))
		return { kind: "none" };
	throw new Error(`Test command has no pack requirement: ${script}`);
}

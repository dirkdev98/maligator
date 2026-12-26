import { FIXTURE_PRIMORDIALS } from "../src/test-harness-defaults.ts";
import { TEST262_PACK_OPTIONS } from "../src/test262/pack-options.ts";
import type { NativeTestPackVariant } from "./native-test-pack-selection.ts";

export const DRIVER_PACK: NativeTestPackVariant = { primordials: "locked" };
export const WPT_PACK: NativeTestPackVariant = { primordials: FIXTURE_PRIMORDIALS };
export const TEST262_PACK = { primordials: "mutable", ...TEST262_PACK_OPTIONS } as const;

const LOCKED_EVAL_PACK: NativeTestPackVariant = {
	primordials: "locked",
	realmsEnabled: true,
	runtimeCompiler: true,
};

interface DriverPackDeclaration {
	readonly prepared?: ReadonlyArray<NativeTestPackVariant>;
	readonly isolated?: ReadonlyArray<{ profile: NativeTestPackVariant; reason: string }>;
}

// Indirect pack preparation through installation, CLI children, and dynamic imports
// is part of each file's contract even when the fixture scanner cannot follow it.
export const driverPackDeclarations: Readonly<Record<string, DriverPackDeclaration>> = {
	"tests/linux-pack.test.ts": {
		isolated: [{ profile: DRIVER_PACK, reason: "verifies pack preparation and reuse" }],
	},
	"tests/poc/installed-cli.test.ts": {
		prepared: [DRIVER_PACK, LOCKED_EVAL_PACK],
		isolated: [
			{
				profile: DRIVER_PACK,
				reason: "exercises the installed CLI with an empty user cache",
			},
		],
	},
	"tests/poc/linux-arm64-portable.test.ts": {
		prepared: [DRIVER_PACK],
	},
	"tests/poc/pack-abi.test.ts": {
		isolated: [
			{ profile: DRIVER_PACK, reason: "rejects a pack when the compiler ABI changes" },
		],
	},
	"tests/poc/product-cli.test.ts": {
		prepared: [DRIVER_PACK, LOCKED_EVAL_PACK],
		isolated: [
			{
				profile: DRIVER_PACK,
				reason: "exercises cold application builds with a supplied pack",
			},
		],
	},
};

export type TestStagePacks =
	| { kind: "none" }
	| { kind: "fixture"; lane: "native" | "sanitizer" }
	| { kind: "driver"; base: NativeTestPackVariant }
	| { kind: "fixed"; profile: NativeTestPackVariant }
	| { kind: "stage"; profile?: typeof TEST262_PACK };

export function testStagePacks(script: string, driver = false): TestStagePacks {
	if (script === "test:native") return { kind: "fixture", lane: "native" };
	if (script === "test:sanitize") return { kind: "fixture", lane: "sanitizer" };
	if (script === "test:wpt") return { kind: "fixed", profile: WPT_PACK };
	if (script === "scripts/test262.ts") return { kind: "stage", profile: TEST262_PACK };
	if (driver) return { kind: "driver", base: DRIVER_PACK };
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

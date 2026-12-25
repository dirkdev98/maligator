import { mkdtempSync, statSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { sanitizerMode } from "../../src/build-flags.ts";
import {
	readPackManifest,
	resolvePack,
	supportsRuntimeCompiler,
} from "../../src/driver/pack.ts";
import {
	assertResultPass,
	buildNativeBinary,
	buildNativeBinaryResult,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nativeRustTarget } from "../../src/toolchain.ts";

// The runtime behavior of `engine.eval: false`. The separate `"compile-check"`
// source audit is covered by tests/build-config.test.ts. The fixture links no eval
// component and its image withholds eval; every dynamic-code path must throw
// EvalError at runtime, including aliased indirect eval.
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-eval-off-"));

describe("engine.eval: false runtime gate", () => {
	let evalOffBin: string;
	beforeAll(() => {
		evalOffBin = buildNativeBinary({
			fixture: "tests/local/eval_disabled.js",
			name: "eval-disabled",
			mainFile: HOST_MAIN,
			outDir,
			evalEnabled: false,
		});
	});

	it("eval / Function / aliased-eval all throw EvalError", () => {
		assertResultPass(runToStdout(evalOffBin));
	});

	it("still holds under MAL_GC_STRESS + MAL_GC_VERIFY", () => {
		assertResultPass(runToStdout(evalOffBin, { env: STRESS_ENV }));
	});

	const hasComponent = supportsRuntimeCompiler(
		nativeRustTarget(process.platform, process.arch),
		sanitizerMode(),
	);

	it.skipIf(!hasComponent)(
		"leaves out the runtime compiler component that the eval-on binary links",
		() => {
			const evalOn = buildNativeBinaryResult({
				fixture: "tests/local/eval_disabled.js",
				name: "eval-enabled",
				mainFile: HOST_MAIN,
				outDir,
				evalEnabled: true,
			});
			// The archive is almost entirely the embedded frontend image, which the eval
			// row keeps reachable; eval code also reaches every installer on top of it.
			const pack = resolvePack(evalOn.pack, readPackManifest(evalOn.pack));
			const component = statSync(pack.runtimeCompiler!.archive).size;
			expect(
				statSync(evalOn.binaryPath).size - statSync(evalOffBin).size,
			).toBeGreaterThan(component);
		},
	);
});

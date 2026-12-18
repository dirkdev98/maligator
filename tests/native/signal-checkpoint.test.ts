import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildDerivationFromConfig, resolveBuildConfig } from "../../src/build-config.ts";
import { stripCompactTypes } from "../../src/compiler/frontend/compact-type-strip.ts";
import { compileEntrypoint } from "../../src/compiler/pipeline/compile-program.ts";
import { emitProgramTranslationUnits } from "../../src/compiler/target/emit-program-image.ts";
import { buildLocalBinary } from "../../src/local-build.ts";
import { resolveNativeBuildContext } from "../../src/native-build-context.ts";
import { nativeSourcePath } from "../../src/native-source-path.ts";
import {
	resolveHarnessExecutionInvocation,
	scaledNativeRunTimeoutMs,
	STRESS_ENV,
} from "../../src/test-harness.ts";

// The product CLI compiles on its main isolate and calls `mal._deliverPendingSignals()`
// between compile phases, so a signal with listeners need not wait for the event loop.
const entry = path.resolve("tests/fixtures/signal-checkpoint/main.mts");
const config = resolveBuildConfig({
	engine: {
		primordials: "locked",
		eval: false,
		realms: false,
		regexp: true,
		temporal: false,
		intl: { enabled: false },
	},
});
const directory = mkdtempSync(path.join(os.tmpdir(), "mal-signal-checkpoint-"));
let binary: string;

beforeAll(() => {
	const definition = compileEntrypoint(entry, {
		buildConfig: config,
		stripTypes: stripCompactTypes,
	});
	const derivation = buildDerivationFromConfig(config);
	binary = buildLocalBinary({
		context: resolveNativeBuildContext({
			features: { ...derivation.features, developmentApiEnabled: true },
		}),
		name: "signal-checkpoint",
		outDir: directory,
		verbose: false,
		mainFile: path.resolve("tests/fixtures/application-images/main.c"),
		cSource: emitProgramTranslationUnits(definition, {
			sourcePath: nativeSourcePath,
			compiled: false,
			toolchainBridge: true,
		}),
	}).binaryPath;
}, 300_000);

afterAll(() => {
	rmSync(directory, { recursive: true, force: true });
});

function run(...args: Array<string>) {
	const invocation = resolveHarnessExecutionInvocation(binary);
	return spawnSync(invocation.executable, [...invocation.args, ...args], {
		encoding: "utf8",
		killSignal: "SIGKILL",
		env: { ...process.env, ...STRESS_ENV },
		timeout: scaledNativeRunTimeoutMs(10_000, STRESS_ENV),
	});
}

it("runs a pending signal's listeners at the checkpoint instead of the next event-loop turn", () => {
	const result = run();
	expect(result.status, result.stderr).toBe(0);
	expect(result.stdout).toBe("before checkpoint, listener, after checkpoint\n");
});

it("ends synchronous work at the checkpoint when the listener re-raises its signal", () => {
	const marker = path.join(directory, "re-raise.txt");
	const result = run("re-raise", marker);
	expect(result.signal, result.stderr).toBe("SIGTERM");
	expect(readFileSync(marker, "utf8")).toBe("started\n");
});

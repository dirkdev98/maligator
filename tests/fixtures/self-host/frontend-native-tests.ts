// Temporary: native tests with the new frontend in the runtime compiler, removed with the old one.
import { spawnSync } from "node:child_process";
import * as path from "node:path";
import { planNativeTestPackVariants } from "../../../scripts/native-test-pack.ts";
import { isLinuxPackTarget, readPackManifest } from "../../../src/driver/pack.ts";
import { prepareLinuxPack, preparePack } from "../../../src/runtime-pack/prepare.ts";
import { NATIVE_FIXTURE_PACKS } from "../../../src/test-harness-defaults.ts";
import { nativeRustTarget } from "../../../src/toolchain.ts";

/**
 *   node tests/fixtures/self-host/frontend-native-tests.ts [--prepare] <native test file>...
 *
 * Both compiles the component with the candidate and puts the candidate in it. The programs of
 * the tests still come from the production frontend, so a failure is one of the component.
 */
const words = process.argv.slice(2);
const files = words.filter((word) => word !== "--prepare");
if (files.length === 0) throw new Error("name the native test files to run");

const repositoryRoot = path.resolve(import.meta.dirname, "../../..");
const runtimeCompilerFrom = {
	entry: path.join(repositoryRoot, "src/compiler/frontend/entries-runtime.ts"),
	driver: path.join(import.meta.dirname, "frontend-driver.ts"),
};
const target = nativeRustTarget(process.platform, process.arch);
const variants = [
	// The runner wants the default pack, whichever the files use.
	{ primordials: "locked" as const },
	...(await planNativeTestPackVariants(["run", ...files])),
];
const packs = new Set<string>();
for (const { perfStats, ...variant } of variants) {
	const options = {
		...variant,
		...(variant.runtimeCompiler ? { runtimeCompilerFrom } : {}),
		environment: perfStats ? { ...process.env, MAL_PERF_STATS: "1" } : process.env,
	};
	const { packJson, hit } = isLinuxPackTarget(target)
		? prepareLinuxPack({ ...options, target })
		: preparePack(options);
	packs.add(packJson);
	process.stderr.write(`${hit ? "found" : "prepared"} ${JSON.stringify(variant)}\n`);
}
const [base] = packs;
if (!words.includes("--prepare")) {
	const holds = [...packs].filter((pack) => readPackManifest(pack).runtimeCompiler);
	if (holds.length === 0) throw new Error("none of these tests use the runtime compiler");
	const { status } = spawnSync(
		process.execPath,
		[
			path.join(repositoryRoot, "scripts/vitest.ts"),
			"run",
			"--project",
			"native",
			...files,
		],
		{
			stdio: "inherit",
			env: {
				...process.env,
				MALIGATOR_RUNTIME_PACK: base,
				[NATIVE_FIXTURE_PACKS]: JSON.stringify([...packs]),
			},
		},
	);
	process.exitCode = status ?? 1;
}

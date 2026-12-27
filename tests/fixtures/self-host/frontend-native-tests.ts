// Temporary: native tests with the new frontend in the runtime compiler, removed with the old one.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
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
for (const file of files)
	if (/runtimeCompiler: true/.test(readFileSync(path.join(repositoryRoot, file), "utf8")))
		throw new Error(
			`${file} prepares a component of its own, which has the production frontend; it has to use prepareHostEvalPack`,
		);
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
const components = [...packs].filter((pack) => readPackManifest(pack).runtimeCompiler);
if (components.length === 0)
	throw new Error("none of these tests use the runtime compiler");
for (const pack of components) requireCandidate(pack);
if (!words.includes("--prepare")) {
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

/**
 * Links a program with the component of `pack` and has it compile a text that the two frontends
 * reject in different words: a pack with the production frontend passes these tests as well.
 */
function requireCandidate(pack: string): void {
	const scratch = mkdtempSync(path.join(tmpdir(), "mal-component-"));
	try {
		const [entry, config, output] = ["main.cjs", "config.mjs", "main"].map((name) =>
			path.join(scratch, name),
		) as [string, string, string];
		writeFileSync(
			entry,
			String.raw`try { (0, eval)("n\\u0065w: {}") } catch (error) { console.log(error.message) }`,
		);
		writeFileSync(config, "export default { engine: { eval: true } };\n");
		execFileSync(
			process.execPath,
			[
				path.join(repositoryRoot, "src/driver/cli.ts"),
				...["build", entry, "-o", output, "--pack", pack, "--config", config, "--realms"],
				...["--primordials", readPackManifest(pack).primordials ?? "locked"],
				...["--store", path.join(scratch, "store"), "--persist", "off"],
			],
			{ stdio: ["ignore", "ignore", "inherit"] },
		);
		const answer = execFileSync(output, { encoding: "utf8" }).trim();
		if (answer !== "Keyword must not contain escaped characters")
			throw new Error(
				`the component of ${pack} isn't the candidate: it says "${answer}"`,
			);
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}

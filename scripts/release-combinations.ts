/**
 * Builds one program for every target, primordial policy, realms and eval setting with
 * the packed files of a release, and runs the ones for this host. Each host writes the
 * digests of all of them, and `--compare` requires them to be the same: a program built
 * elsewhere is the program that was run here.
 */
import assert from "node:assert/strict";
import { hash } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parseArgs } from "node:util";
import { PACK_TARGETS } from "../src/driver/pack.ts";
import { runtimePackageName } from "../src/runtime-package.ts";
import { nativeRustTarget } from "../src/toolchain.ts";
import { MALIGATOR_VERSION } from "../src/version.ts";
import {
	command,
	machine,
	registrySettings,
	serveRelease,
} from "./release-installation.ts";
import { LAUNCHER_PACKAGE } from "./release-packages.ts";
import type { ReleaseManifest } from "./release.ts";

const repositoryRoot = path.resolve(import.meta.dirname, "..");
const { values, positionals } = parseArgs({
	allowPositionals: true,
	options: {
		packs: { type: "string", default: path.join(repositoryRoot, "dist/release/packs") },
		/** The project to build in. Its path is part of a program, so hosts must agree on it. */
		project: { type: "string" },
		/** Where to write the digests of the programs. */
		output: { type: "string" },
		/** Compares the digests in the given files, and builds nothing. */
		compare: { type: "boolean", default: false },
	},
});

const PROGRAM = `const attempt = (run: () => unknown): unknown => {
	try {
		return run();
	} catch (error) {
		return (error as Error).name;
	}
};
console.log(JSON.stringify({
	number: new Intl.NumberFormat("de").format(1234.5),
	date: Temporal.PlainDate.from("2026-12-24").add({ days: 8 }).toString(),
	mutable: attempt(() => Reflect.defineProperty(Array.prototype, "probe", { value: 1 })),
	realms: typeof Reflect.get(globalThis, "ShadowRealm") === "function",
	eval: attempt(() => (0, eval)("6 * 7")),
}));
`;

const combinations = PACK_TARGETS.flatMap((target) =>
	(["locked", "mutable"] as const).flatMap((primordials) =>
		[false, true].flatMap((realms) =>
			[false, true].map((evaluates) => ({
				target,
				engine: {
					primordials,
					realms,
					eval: evaluates,
					temporal: true,
					intl: { enabled: true, languages: "all" as const },
				},
				name: [
					target,
					primordials,
					...(realms ? ["realms"] : []),
					...(evaluates ? ["eval"] : []),
				].join("-"),
			})),
		),
	),
);

async function buildCombinations(): Promise<Record<string, string>> {
	const packs = path.resolve(values.packs);
	const manifest = JSON.parse(
		readFileSync(path.join(packs, "packages.json"), "utf8"),
	) as ReleaseManifest;
	const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "maligator-targets-")));
	const registry = await serveRelease(packs, manifest, root);
	const project = path.resolve(values.project ?? path.join(root, "project"));
	const host = nativeRustTarget(process.platform, process.arch);
	const env = machine(path.join(root, "home"));
	try {
		mkdirSync(project, { recursive: true });
		for (const [file, text] of Object.entries({
			...registrySettings(registry),
			"package.json": '{ "name": "combinations", "private": true, "type": "module" }\n',
			"main.mts": PROGRAM,
		}))
			writeFileSync(path.join(project, file), text);
		await command(
			"npm",
			[
				"install",
				"--save-dev",
				"--ignore-scripts",
				...[LAUNCHER_PACKAGE, ...PACK_TARGETS.map(runtimePackageName)].map(
					(name) => `${name}@${MALIGATOR_VERSION}`,
				),
			],
			{ cwd: project, env },
		);
		const digests: Record<string, string> = {};
		// What a host finds in its cache must not show, so the hosts build in another order.
		const ordered = host === PACK_TARGETS[0] ? combinations : combinations.toReversed();
		for (const { target, engine, name } of ordered) {
			writeFileSync(
				path.join(project, "maligator.build.ts"),
				`export default ${JSON.stringify({ entry: "main.mts", outputName: name, engine })};\n`,
			);
			const { stdout } = await command(
				path.join(project, "node_modules/.bin/maligator"),
				["build", "--target", target],
				{ cwd: project, env },
			);
			const executable = stdout.trim();
			digests[name] = hash("sha256", readFileSync(executable));
			if (target !== host) continue;
			const ran = await command(executable, [], { cwd: root, env: {} });
			assert.deepEqual(
				JSON.parse(ran.stdout),
				{
					number: "1.234,5",
					date: "2027-01-01",
					mutable: engine.primordials === "mutable" || "TypeError",
					realms: engine.realms,
					eval: engine.eval ? 42 : "EvalError",
				},
				name,
			);
			console.log(`ran ${name}`);
		}
		return Object.fromEntries(
			Object.entries(digests).sort(([left], [right]) => (left < right ? -1 : 1)),
		);
	} finally {
		await registry.close();
		rmSync(root, { recursive: true, force: true });
	}
}

if (values.compare) {
	const [first, ...others] = positionals.map(
		(file) => JSON.parse(readFileSync(file, "utf8")) as Record<string, string>,
	);
	assert.ok(first !== undefined && others.length > 0, "pass the digests of two hosts");
	assert.equal(Object.keys(first).length, combinations.length);
	for (const other of others) assert.deepEqual(other, first);
	console.log(
		`${combinations.length} programs are the same on ${positionals.length} hosts`,
	);
} else {
	const digests = await buildCombinations();
	const text = `${JSON.stringify(digests, null, "\t")}\n`;
	if (values.output === undefined) console.log(text);
	else writeFileSync(values.output, text);
}

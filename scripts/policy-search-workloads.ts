import { createHash } from "node:crypto";
import {
	copyFileSync,
	cpSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	existsSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { runWebsite } from "../bench/policy-search/website.ts";
import type { BuildArtifactManifest } from "../src/build-artifact.ts";
import { measureBinaryTextBytes } from "./native-binary-text.ts";
import {
	CommandExitError,
	command,
	OutputMismatchError,
	retiredInstructions,
	run,
} from "./policy-search-process.ts";
import type { Resources } from "./policy-search-process.ts";
import { digestSelfCompileOutput } from "./self-compile-workload.ts";
import type * as SelfCompileWorkload from "./self-compile-workload.ts";

export const workloads = {
	training: ["javascript-v1", "javascript-v2", "express"],
	holdout: ["self-compile", "website"],
} as const;
export type WorkloadSet = keyof typeof workloads;
type Workload = (typeof workloads)[WorkloadSet][number];

const entries: Record<Workload, string> = {
	"javascript-v1": "bench/javascript.mjs",
	"javascript-v2": "bench/javascript-v2.mjs",
	express: "bench/http/express-in-process.cjs",
	"self-compile": "bench/self-compile.mts",
	website: "website/server.mts",
};
const expressEnv = {
	EXPRESS_REQUESTS: "20000",
	EXPRESS_DURATION_MS: "0",
	EXPRESS_ADAPTER_CONTROL: "0",
	EXPRESS_IN_PROCESS_MODE: "parsed",
};
const siteDirectories = [
	".cache/documentation/plain",
	".cache/explorer-site/current",
	".cache/website-build",
];
const closeConfig =
	"export default { engine: { primordials: 'locked', eval: false, realms: false } };\n";
const selfConfig =
	"export default { engine: { primordials: 'locked', eval: false, realms: false, regexp: true, intl: { enabled: false } } };\n";

export interface CompileSample {
	nodeInstructions: number;
	clangInstructions: number;
	linkInstructions: number;
	compileInstructions: number;
	generatedCBytes: number;
	textBytes: number;
	wallMs: number;
}

export interface RuntimeSample extends Resources {
	outputDigest: string;
	generatedCDigest?: string;
}

export interface WorkloadSamples {
	id: Workload;
	compile: Array<CompileSample>;
	runtime: Array<RuntimeSample>;
	oracleDigest?: string;
}

export interface WorkloadContext {
	root: string;
	websiteAssets?: { directory: string };
	frozen: string;
	scratch: string;
	logs: string;
	env: NodeJS.ProcessEnv;
	set: WorkloadSet;
	abort: AbortSignal;
}

export function digest(bytes: string | Buffer): string {
	return createHash("sha256").update(bytes).digest("hex");
}

function fileDigest(root: string, directories: Array<string>): string {
	const hash = createHash("sha256");
	for (const directory of directories) {
		const files = readdirSync(path.join(root, directory), {
			recursive: true,
			withFileTypes: true,
		});
		for (const file of files
			.filter((entry) => entry.isFile())
			.map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)))
			.sort()) {
			hash
				.update(file)
				.update("\0")
				.update(digest(readFileSync(path.join(root, file))));
		}
	}
	return hash.digest("hex");
}

export async function prepareWorkloads(
	context: WorkloadContext,
): Promise<string | undefined> {
	if (context.set === "training") return;
	const { prepareSelfCompileSource } = (await import(
		pathToFileURL(path.join(context.frozen, "scripts/self-compile-workload.ts")).href
	)) as typeof SelfCompileWorkload;
	return prepareSelfCompileSource(
		path.join(context.scratch, "self-compile"),
		context.frozen,
	);
}

export function websiteAssetsDigest(directory: string): string {
	return fileDigest(directory, siteDirectories);
}

export async function buildWebsiteAssets(
	root: string,
	source: string,
	revision: string,
	destination: string,
	logs: string,
	env: NodeJS.ProcessEnv,
	abort: AbortSignal,
): Promise<void> {
	const gitDir = command("git", ["rev-parse", "--absolute-git-dir"], root);
	const tree = command("git", ["rev-parse", `${revision}^{tree}`], root);
	const marker = path.join(source, ".cache/website-build");
	mkdirSync(marker, { recursive: true });
	writeFileSync(
		path.join(marker, "deployment.json"),
		`${JSON.stringify({ schema: 1, revision, digest: digest(tree) })}\n`,
	);
	if (command("git", ["rev-parse", "HEAD"], root) !== revision)
		throw new Error("HEAD changed before generating website documentation");
	await run(
		process.execPath,
		["scripts/generate-documentation.ts"],
		source,
		{ ...env, GIT_DIR: gitDir, GIT_WORK_TREE: source },
		logs,
		"prepare-documentation",
		abort,
		false,
	);
	if (command("git", ["rev-parse", "HEAD"], root) !== revision)
		throw new Error("HEAD changed while generating website documentation");
	await run(
		process.execPath,
		[
			"--input-type=module",
			"-e",
			'import { buildExplorerSite } from "./scripts/build-explorer-site.ts"; await buildExplorerSite();',
		],
		source,
		env,
		logs,
		"prepare-explorer",
		abort,
		false,
	);
	for (const directory of siteDirectories)
		cpSync(path.join(source, directory), path.join(destination, directory), {
			recursive: true,
		});
}

function nativeTools(
	context: WorkloadContext,
	directory: string,
	label: string,
): NodeJS.ProcessEnv {
	const { root, scratch, logs } = context;
	const tools = path.join(scratch, "tools");
	mkdirSync(tools, { recursive: true });
	const wrapper = path.join(root, "bench/policy-search/native-tool.sh");
	for (const tool of ["cc", "cxx", "ld"]) {
		const destination = path.join(tools, tool);
		if (!existsSync(destination)) copyFileSync(wrapper, destination);
	}
	const env = {
		...context.env,
		CC: path.join(tools, "cc"),
		CXX: path.join(tools, "cxx"),
		POLICY_LINK_WRAPPER: path.join(tools, "ld"),
		POLICY_TOOL_REPORT: path.join(logs, `${label}-tools`),
		MALIGATOR_CACHE_DIR: path.join(directory, "cache"),
	};
	mkdirSync(env.POLICY_TOOL_REPORT);
	return env;
}

function normalizeFixtureOutput(id: Workload, output: string): string {
	if (id === "express") {
		const { elapsedMs, requestsPerSecond, ...observed } = JSON.parse(output) as {
			mode: string;
			control: boolean;
			completed: number;
			checksum: number;
			oracles: Array<unknown>;
			elapsedMs: number;
			requestsPerSecond: number;
		};
		if (
			!Number.isFinite(elapsedMs) ||
			!Number.isFinite(requestsPerSecond) ||
			observed.mode !== expressEnv.EXPRESS_IN_PROCESS_MODE ||
			observed.control !== false ||
			observed.completed !== Number(expressEnv.EXPRESS_REQUESTS) ||
			!Number.isFinite(observed.checksum) ||
			observed.oracles.length === 0
		)
			throw new Error("Invalid Express output");
		return JSON.stringify(observed);
	}
	const observed = JSON.parse(output) as {
		workload: string;
		phases: Record<string, { checksum: number; elapsedMs: number }>;
	};
	if (observed.workload !== id || Object.keys(observed.phases).length === 0)
		throw new Error(`Invalid ${id} output`);
	const normalized = Object.fromEntries(
		Object.entries(observed.phases).map(([phase, { elapsedMs, ...result }]) => {
			if (!Number.isFinite(elapsedMs) || !Number.isInteger(result.checksum))
				throw new Error(`Invalid ${id} output for ${phase}`);
			return [phase, result];
		}),
	);
	return JSON.stringify({ ...observed, phases: normalized });
}

function fixtureDigest(id: Workload, file: string): string {
	const output = readFileSync(file, "utf8");
	try {
		return digest(normalizeFixtureOutput(id, output));
	} catch (error) {
		throw new OutputMismatchError(`Invalid ${id} output in ${file}`, { cause: error });
	}
}

function sumTools(directory: string) {
	let clangInstructions = 0;
	let linkInstructions = 0;
	for (const file of readdirSync(directory)) {
		const instructions = retiredInstructions(
			readFileSync(path.join(directory, file), "utf8"),
		);
		if (file.startsWith("link-")) linkInstructions += instructions;
		else clangInstructions += instructions;
	}
	if (clangInstructions === 0 || linkInstructions === 0)
		throw new Error("Expected cold Clang and linker invocations");
	return { clangInstructions, linkInstructions };
}

async function build(
	context: WorkloadContext,
	revision: string,
	id: Workload,
	label: string,
	work: string,
): Promise<{ binary: string; compile: CompileSample }> {
	const { abort, logs } = context;
	const config =
		id === "website" ? "website/maligator.build.ts" : path.join(work, "build.mts");
	if (id !== "website")
		writeFileSync(config, id === "self-compile" ? selfConfig : closeConfig);
	const artifact = path.join(work, "artifact");
	const env = nativeTools(context, work, label);
	const measured = await run(
		process.execPath,
		[
			"src/index.ts",
			"build",
			entries[id],
			"--production",
			"--config",
			config,
			"--name",
			id,
			"--artifact",
			artifact,
		],
		revision,
		env,
		logs,
		label,
		abort,
	);
	const node = measured.resources!;
	const manifest = JSON.parse(
		readFileSync(path.join(artifact, "artifact.json"), "utf8"),
	) as BuildArtifactManifest;
	if (manifest.production !== true || manifest.name !== id)
		throw new Error(`Unexpected production manifest: ${manifest.name}`);
	const binary = path.join(artifact, "bin", manifest.name);
	const generated = path.join(revision, ".cache/mal-build/production");
	const generatedCBytes = readdirSync(generated)
		.filter(
			(name) =>
				name.endsWith(".c") && (name.startsWith(`${id}.`) || name.startsWith(`${id}-`)),
		)
		.reduce((sum, name) => sum + statSync(path.join(generated, name)).size, 0);
	if (generatedCBytes === 0) throw new Error(`No generated C for ${id}`);
	const { clangInstructions, linkInstructions } = sumTools(env.POLICY_TOOL_REPORT!);
	return {
		binary,
		compile: {
			nodeInstructions: node.instructions,
			clangInstructions,
			linkInstructions,
			compileInstructions: node.instructions + clangInstructions + linkInstructions,
			generatedCBytes,
			textBytes: measureBinaryTextBytes(binary, {
				reportPath: path.join(logs, `${label}.size`),
			}),
			wallMs: node.wallMs,
		},
	};
}

export async function measureWorkloads(
	context: WorkloadContext,
	revision: string,
	selfInput: string | undefined,
	samples: number,
	isBase: boolean,
): Promise<Array<WorkloadSamples>> {
	const { abort, env, websiteAssets, logs, scratch, set } = context;
	if (websiteAssets !== undefined) {
		for (const directory of siteDirectories) {
			cpSync(
				path.join(websiteAssets.directory, directory),
				path.join(revision, directory),
				{
					recursive: true,
				},
			);
		}
	}
	const results: Array<WorkloadSamples> = [];
	for (const id of workloads[set]) {
		const result: WorkloadSamples = {
			id,
			compile: [],
			runtime: [],
			oracleDigest: undefined,
		};
		const coldBuilds = isBase ? 3 : 1;
		const runtimeCount = isBase ? Math.max(samples, 3) : samples;
		const prefix = isBase ? `base-${id}` : id;
		if (id === "self-compile" && selfInput !== undefined) {
			const output = path.join(scratch, "node-oracle");
			try {
				await run(
					process.execPath,
					[entries[id], selfInput, output],
					revision,
					env,
					logs,
					`${prefix}-oracle`,
					abort,
					false,
				);
				result.oracleDigest = fileDigest(output, ["."]);
			} finally {
				rmSync(output, { recursive: true, force: true });
			}
		}
		for (let index = 0; index < coldBuilds; index++) {
			const work = path.join(scratch, "build");
			mkdirSync(work);
			const label = `${prefix}-build-${index + 1}`;
			process.stderr.write(`[policy-search] ${label}\n`);
			try {
				const { binary, compile } = await build(context, revision, id, label, work);
				result.compile.push(compile);
				for (let runIndex = index; runIndex < runtimeCount; runIndex += coldBuilds) {
					const runLabel = `${prefix}-run-${runIndex + 1}`;
					if (id === "website") {
						const website = await runWebsite(
							binary,
							revision,
							env,
							logs,
							runLabel,
							abort,
						);
						result.runtime.push({
							...website.resources,
							outputDigest: website.outputDigest,
						});
					} else {
						const output = path.join(work, "output");
						const args = id === "self-compile" ? [selfInput!, output] : [];
						try {
							const measured = await run(
								binary,
								args,
								revision,
								{ ...env, ...expressEnv },
								logs,
								runLabel,
								abort,
							);
							const outputDigest =
								id === "self-compile"
									? fileDigest(output, ["."])
									: fixtureDigest(id, measured.stdout);
							result.runtime.push({
								...measured.resources!,
								outputDigest,
								...(id === "self-compile"
									? {
											generatedCDigest: digestSelfCompileOutput(output, [
												path.dirname(path.dirname(selfInput!)),
											]),
										}
									: {}),
							});
						} catch (error) {
							if (error instanceof CommandExitError)
								throw new OutputMismatchError(error.message, { cause: error });
							throw error;
						} finally {
							rmSync(output, { recursive: true, force: true });
						}
					}
				}
			} finally {
				rmSync(work, { recursive: true, force: true });
				rmSync(path.join(revision, ".cache/mal-build"), { recursive: true, force: true });
			}
		}
		results.push(result);
	}
	return results;
}

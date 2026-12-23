/**
 * Freezes the legacy product CLI's function graph as inert benchmark input. The script
 * runs the legacy compiler over `src/product-cli-entry.mts` with the product build's
 * configuration and compile path, observing it at three points:
 *
 * - Constructed Core, before optimization: the source-level graph. Function identities,
 *   modules, instruction and record sizes, closure captures and the call graph come from
 *   here, because later stages inline and drop functions.
 * - Optimized Core: which functions survive and how large they are.
 * - The program image and its split C translation units: bytecode size and emitted C per
 *   function, attributed through the image's symbol stems.
 *
 * The legacy compiler is loaded by path from the exported legacy tree at run time; the
 * prototype never imports it. Embedded product assets are placeholders, which changes
 * only asset data units, never function code.
 *
 * With `--native`, every code unit is also compiled with the legacy build's generated-C
 * flags under its development plan (-O2, no LTO; production links with ThinLTO and strips
 * symbols, so the shipped binary cannot attribute machine code to functions), and each
 * function's `__text` symbols are sized from the objects.
 *
 *   node --max-old-space-size=8192 bench/poc/fixtures/legacy-graph/generate.ts [--tree=<legacy export>]
 *     [--native [--jobs=4]]
 */
import { spawn } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { getHeapStatistics } from "node:v8";
import { integerFlag, runCommand } from "../../controls/command.ts";
import { legacyRevision, legacyTreeFlag } from "../../controls/legacy-tree.ts";
import { captureRunManifest, repositoryRoot, writeResult } from "../../manifest.ts";
import { summarize, type LegacyGraph } from "./graph.ts";

const tree = legacyTreeFlag();
const output = import.meta.dirname;
const scratch = path.join(repositoryRoot, ".cache", "poc", "legacy", "graph");
const entry = path.join(tree, "src", "product-cli-entry.mts");
const measureNative = process.argv.includes("--native");
const jobs = integerFlag("jobs", 4);

type Phase = <T>(phase: string, run: () => T) => T;

interface CoreFunction {
	readonly metadata: {
		readonly sourcePath: string;
		readonly nameStringIndex: number;
		readonly capturedCount: number;
		readonly toolchain?: true;
	};
	readonly isGenerator: boolean;
	readonly isAsync?: boolean;
	liveStorageCounts(): { readonly instructions: number; readonly blocks: number };
	functionRecord(): unknown;
	blockIds(): Iterable<number>;
	instructionIds(block?: number): Iterable<number>;
	instructionKind(id: number): string;
	instructionOpcodeName(id: number): string;
	instructionSourcePosition(id: number): number | undefined;
	instructionAttributes(id: number): Readonly<Record<string, unknown>>;
}

interface CoreProgram {
	functionIds(): Iterable<number>;
	function(id: number): CoreFunction;
	readonly stringConstants: ReadonlyArray<ReadonlyArray<number>>;
	readonly sourcePositions: ReadonlyArray<{
		readonly line: number;
		readonly column: number;
		readonly inlinedFunctionIndex?: number;
	}>;
}

interface Compilation {
	readonly program: CoreProgram;
	readonly context: unknown;
	readonly plan?: {
		readonly liveFunctions?: ReadonlySet<number> | ReadonlyArray<number>;
	};
}

interface CallSite {
	readonly targets: {
		readonly functions: ReadonlyArray<number>;
		readonly anyScript: boolean;
		readonly opaque: boolean;
	};
}

interface ImageFunction {
	readonly instructions: ReadonlyArray<unknown>;
}

interface ProgramImage {
	readonly runtime: { readonly functions: ReadonlyArray<ImageFunction> };
	readonly native: {
		readonly functions: ReadonlyArray<{
			readonly functionIndex: number;
			readonly mode: string;
		}>;
	};
}

interface TranslationUnit {
	readonly id: string;
	readonly kind: string;
	readonly sourceCodeUnits: number;
	readonly sourceChunks: ReadonlyArray<string>;
	readonly definitions: ReadonlyArray<{
		readonly kind: string;
		readonly symbol: string;
		readonly sourceCodeUnits: number;
	}>;
}

interface EmbeddedAsset {
	readonly name: string;
	readonly files: Array<{ embeddedSymbol?: string }>;
}

const load = async <T>(relative: string): Promise<T> =>
	(await import(pathToFileURL(path.join(tree, "src", relative)).href)) as T;

const [
	{ productCliConfig },
	{ compilerProgramFactsFromConfig },
	{ loadEntrypointAndRunSemanticAnalysis },
	{ stripCompactTypes },
	{ constructSemanticProgramCore, optimizeConstructedCore },
	{ lowerPrivateRestIteration },
	{ CoreAnalysisManager },
	{ CoreOptimizationReportBuilder },
	{ CORE_CALL_GRAPH_ANALYSIS },
	{ encodeCoreFunctionRecord },
	{ prepareCoreCompilationToTargets },
	{ lowerCoreCompilationToExecution },
	{ lowerCoreCompilationToNativeProgram },
	{ prepareProgramImageTargets, lowerProgramImageTargets },
	{ mappedFunctionArrayCallHints },
	{ emitProgramTranslationUnits, splitEmissionSymbolStems },
	{ collectEmbeddedAssets, embedDeclarationsOf },
	{ FrontendCompilationSession },
	{ buildDerivationFromConfig },
	{ selectNativeBuildPlan },
	{ resolveNativeBuildContext },
	{ generatedCCompileArguments },
	{ requireToolchain },
] = await Promise.all([
	load<{
		productCliConfig(
			wire: string,
			producers: string,
		): { modules: { aliases: Record<string, string> } };
	}>("product-builder.ts"),
	load<{ compilerProgramFactsFromConfig(config: unknown): unknown }>(
		"compiler/shared/compiler-facts.ts",
	),
	load<{
		loadEntrypointAndRunSemanticAnalysis(entry: string, options: unknown): unknown;
	}>("compiler/frontend/semantic-program.ts"),
	load<{ stripCompactTypes: unknown }>("compiler/frontend/compact-type-strip.ts"),
	load<{
		constructSemanticProgramCore(
			semantic: unknown,
			options: unknown,
			runPhase: Phase,
		): Compilation;
		optimizeConstructedCore(
			core: Compilation,
			options: unknown,
			runPhase: Phase,
			rest: unknown,
		): Compilation;
	}>("compiler/pipeline/compile-core-common.ts"),
	load<{ lowerPrivateRestIteration: unknown }>("compiler/core/core-rest-iteration.ts"),
	load<{
		CoreAnalysisManager: new (
			program: CoreProgram,
			context: unknown,
			report: unknown,
		) => {
			get(
				definition: unknown,
				request: unknown,
			): { outgoing(id: number): ReadonlyArray<CallSite> };
		};
	}>("compiler/core/core-analysis-manager.ts"),
	load<{ CoreOptimizationReportBuilder: new (program: CoreProgram) => unknown }>(
		"compiler/core/core-optimization-report.ts",
	),
	load<{ CORE_CALL_GRAPH_ANALYSIS: unknown }>(
		"compiler/core/core-program-flow-analysis.ts",
	),
	load<{ encodeCoreFunctionRecord(record: unknown): Uint8Array }>(
		"compiler/core/core-function-record-codec.ts",
	),
	load<{ prepareCoreCompilationToTargets(core: Compilation, options: unknown): unknown }>(
		"compiler/target/lower-core-target.ts",
	),
	load<{
		lowerCoreCompilationToExecution(
			core: Compilation,
			options: unknown,
		): { readonly functionMap: { readonly executionToCore: ReadonlyArray<number> } };
	}>("compiler/target/lower-native-execution.ts"),
	load<{
		lowerCoreCompilationToNativeProgram(core: Compilation, options: unknown): unknown;
	}>("compiler/target/lower-native.ts"),
	load<{
		prepareProgramImageTargets(
			execution: unknown,
			native: unknown,
			profile: boolean,
		): unknown;
		lowerProgramImageTargets(targets: () => unknown, schedule: unknown): ProgramImage;
	}>("compiler/target/lower-native-program-image.ts"),
	load<{ mappedFunctionArrayCallHints: unknown }>(
		"compiler/target/mapped-function-array-hints.ts",
	),
	load<{
		emitProgramTranslationUnits(
			image: ProgramImage,
			options: unknown,
		): Array<TranslationUnit>;
		splitEmissionSymbolStems(image: ProgramImage, partitionRoot?: string): Array<string>;
	}>("compiler/target/emit-program-image.ts"),
	load<{
		collectEmbeddedAssets(declarations: unknown, options: unknown): Array<EmbeddedAsset>;
		embedDeclarationsOf(
			images: ReadonlyArray<unknown>,
		): Array<{ name: string; kind: string; path?: string }>;
	}>("assets.ts"),
	load<{ FrontendCompilationSession: new () => unknown }>("frontend-cache.ts"),
	load<{
		buildDerivationFromConfig(config: unknown): {
			features: { cargoFeatures: ReadonlyArray<string> } & Record<string, unknown>;
		};
	}>("build-config.ts"),
	load<{ selectNativeBuildPlan(toolchain: unknown, purpose: "development"): unknown }>(
		"build-flags.ts",
	),
	load<{ resolveNativeBuildContext(options: unknown): unknown }>(
		"native-build-context.ts",
	),
	load<{ generatedCCompileArguments(context: unknown): Array<string> }>("local-build.ts"),
	load<{ requireToolchain(options: unknown): { tools: { cc: { path: string } } } }>(
		"toolchain.ts",
	),
]);

const phases: Array<{ phase: string; ms: number }> = [];
const runPhase: Phase = (phase, run) => {
	const started = performance.now();
	const result = run();
	phases.push({ phase, ms: performance.now() - started });
	process.stderr.write(`${phase}: ${(performance.now() - started).toFixed(0)} ms\n`);
	return result;
};

rmSync(scratch, { recursive: true, force: true });
mkdirSync(scratch, { recursive: true });
const wire = path.join(scratch, "compiler.malw");
const producers = path.join(scratch, "compiler-producers.json");
writeFileSync(wire, "placeholder eval compiler wire\n");
writeFileSync(producers, "{}\n");
const config = productCliConfig(wire, producers);
const coreOptions = {
	facts: compilerProgramFactsFromConfig(config),
	profile: false,
	runPhase,
};

// Mirrors the product builder: aliased assets keep their specifier, others a checkout path.
const embedLogicalPath = (specifier: string, resolved: string) => {
	if (config.modules.aliases[specifier] === resolved) return specifier;
	const relative = path.relative(tree, resolved);
	if (path.isAbsolute(relative) || relative.startsWith("..")) {
		throw new Error(`Product asset is outside the checkout: ${resolved}`);
	}
	return `./${relative.split(path.sep).join("/")}`;
};

const constructed = runPhase("semantic analysis and core construction", () => {
	const semantic = loadEntrypointAndRunSemanticAnalysis(entry, {
		buildConfig: config,
		stripTypes: stripCompactTypes,
		embedLogicalPath,
	});
	return constructSemanticProgramCore(semantic, coreOptions, runPhase);
});

const decode = (codeUnits: ReadonlyArray<number> | undefined) =>
	codeUnits === undefined ? "" : String.fromCharCode(...codeUnits);

// Line starts per source file, for turning Core line/column positions into offsets.
const lineStarts = new Map<string, Array<number> | undefined>();
function offsetOf(file: string, line: number, column: number): number | undefined {
	if (!lineStarts.has(file)) {
		let text: string | undefined;
		try {
			text = readFileSync(file, "utf8");
		} catch {
			text = undefined;
		}
		const starts = text === undefined ? undefined : [0];
		if (text !== undefined) {
			for (let index = 0; index < text.length; index++)
				if (text.charCodeAt(index) === 10) starts!.push(index + 1);
		}
		lineStarts.set(file, starts);
	}
	const start = lineStarts.get(file)?.[line - 1];
	return start === undefined ? undefined : start + column;
}

interface Row {
	readonly id: number;
	readonly name: string;
	readonly module: string;
	readonly sourceBytes: number;
	readonly instructions: number;
	readonly blocks: number;
	readonly recordBytes: number;
	readonly captures: number;
	readonly environmentSlots: number;
	readonly openCallSites: number;
	readonly toolchain: boolean;
	readonly generator: boolean;
	readonly async: boolean;
}

const rows: Array<Row> = [];
const edgeSites = new Map<string, number>();
runPhase("observe constructed core", () => {
	const { program } = constructed;
	const calls = new CoreAnalysisManager(
		program,
		constructed.context,
		new CoreOptimizationReportBuilder(program),
	).get(CORE_CALL_GRAPH_ANALYSIS, { scope: "program" });
	for (const id of program.functionIds()) {
		const fn = program.function(id);
		const metadata = fn.metadata;
		const outer = new Set<string>();
		let first: number | undefined;
		let last: number | undefined;
		for (const block of fn.blockIds()) {
			for (const instruction of fn.instructionIds(block)) {
				const opcode =
					fn.instructionKind(instruction) === "operation"
						? fn.instructionOpcodeName(instruction)
						: undefined;
				if (opcode === "loadCaptured" || opcode === "storeCaptured") {
					const attributes = fn.instructionAttributes(instruction);
					if (attributes.functionIndex !== id)
						outer.add(`${String(attributes.functionIndex)}:${String(attributes.index)}`);
				}
				const positionId = fn.instructionSourcePosition(instruction);
				const position =
					positionId === undefined ? undefined : program.sourcePositions[positionId];
				if (position === undefined || position.inlinedFunctionIndex !== undefined)
					continue;
				const offset = offsetOf(metadata.sourcePath, position.line, position.column);
				if (offset === undefined) continue;
				first = first === undefined ? offset : Math.min(first, offset);
				last = last === undefined ? offset : Math.max(last, offset);
			}
		}
		let openCallSites = 0;
		for (const site of calls.outgoing(id)) {
			if (site.targets.anyScript || site.targets.opaque) openCallSites++;
			for (const target of site.targets.functions) {
				const key = `${id} ${target}`;
				edgeSites.set(key, (edgeSites.get(key) ?? 0) + 1);
			}
		}
		const counts = fn.liveStorageCounts();
		rows.push({
			id,
			name: decode(program.stringConstants[metadata.nameStringIndex]),
			module: path.relative(tree, metadata.sourcePath).split(path.sep).join("/"),
			sourceBytes: first === undefined || last === undefined ? -1 : last - first + 1,
			instructions: counts.instructions,
			blocks: counts.blocks,
			recordBytes: encodeCoreFunctionRecord(fn.functionRecord()).length,
			captures: outer.size,
			environmentSlots: metadata.capturedCount,
			openCallSites,
			toolchain: metadata.toolchain === true,
			generator: fn.isGenerator,
			async: fn.isAsync === true,
		});
	}
});

const optimized = optimizeConstructedCore(
	constructed,
	coreOptions,
	runPhase,
	lowerPrivateRestIteration,
);
const optimizedInstructions = new Map<number, number>();
for (const id of optimized.program.functionIds()) {
	optimizedInstructions.set(
		id,
		optimized.program.function(id).liveStorageCounts().instructions,
	);
}
const liveFunctions = optimized.plan?.liveFunctions;
const live = liveFunctions === undefined ? undefined : new Set<number>(liveFunctions);

// The product compile path, kept open here only to read the execution function map.
let preparation: unknown;
const execution = runPhase("core to execution", () => {
	preparation = prepareCoreCompilationToTargets(optimized, {
		excludeGuardedDirectCalls: false,
		excludeClassAccessorSites: false,
		mappedFunctionArrayCallHints,
		familySchedule: undefined,
	});
	return lowerCoreCompilationToExecution(optimized, {
		preparation,
		reuseRegisters: true,
		excludeGuardedDirectCalls: false,
		familySchedule: undefined,
	});
});
const nativeProgram = runPhase("core to native", () =>
	lowerCoreCompilationToNativeProgram(optimized, {
		preparation,
		excludeGuardedDirectCalls: false,
		functionKeys: undefined,
		familySchedule: undefined,
	}),
);
const executionToCore = [...execution.functionMap.executionToCore];
let targets: unknown = prepareProgramImageTargets(execution, nativeProgram, false);
const image = runPhase("execution to image", () =>
	lowerProgramImageTargets(() => {
		const prepared = targets;
		targets = undefined;
		return prepared;
	}, undefined),
);

const units = runPhase("emit translation units", () => {
	const declarations = embedDeclarationsOf([image.runtime]).sort((left, right) =>
		left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
	);
	const assets = collectEmbeddedAssets(declarations, {
		cacheDirectory: scratch,
		session: new FrontendCompilationSession(),
	});
	const wireName = declarations.find(
		(declaration) => declaration.kind === "file" && declaration.path === wire,
	)?.name;
	const wireAsset = assets.find((asset) => asset.name === wireName);
	if (wireAsset?.files[0] !== undefined)
		wireAsset.files[0].embeddedSymbol = "mal_compiler_wire_data";
	return emitProgramTranslationUnits(image, {
		sourcePath: (file: string) =>
			path.isAbsolute(file) ? path.relative(tree, file).split(path.sep).join("/") : file,
		compiled: true,
		assets,
		assetEmbedPath: (file: string) =>
			path.relative(scratch, file).split(path.sep).join("/"),
		toolchainBridge: true,
	});
});

const stems = splitEmissionSymbolStems(image);
const runtimeByStem = new Map(stems.map((stem, index) => [stem, index]));
const codeBytes = new Map<number, number>();
const linkBytes = new Map<number, number>();
let unattributedBytes = 0;
for (const unit of units) {
	for (const definition of unit.definitions) {
		const stem = /^mal_(?:compiled|direct)_([0-9a-f]{16})/.exec(definition.symbol)?.[1];
		const runtime = stem === undefined ? undefined : runtimeByStem.get(stem);
		if (runtime === undefined) {
			unattributedBytes += definition.sourceCodeUnits;
			continue;
		}
		const bucket = definition.kind === "compiled function" ? codeBytes : linkBytes;
		bucket.set(runtime, (bucket.get(runtime) ?? 0) + definition.sourceCodeUnits);
	}
}

/**
 * Compiles the code units and sizes each `__text` symbol by the distance to the next one.
 * Bodies and direct entries are attributed through their symbol stems; static helpers
 * and literal pools stay unattributed.
 */
async function measureNativeBytes() {
	const toolchainCache = path.join(scratch, "toolchain-cache");
	const derivation = buildDerivationFromConfig(config);
	const toolchain = requireToolchain({
		needsCxx: derivation.features.cargoFeatures.includes("url"),
		rustDir: path.join(tree, "runtime", "rust"),
		cacheDirectory: toolchainCache,
	});
	const context = resolveNativeBuildContext({
		toolchain,
		plan: selectNativeBuildPlan(toolchain, "development"),
		runtimeDirectory: path.join(tree, "runtime"),
		features: { ...derivation.features, developmentApiEnabled: true },
		compilerBake: { kind: "prebuilt", path: wire },
		cacheDirectory: toolchainCache,
	});
	const flags = generatedCCompileArguments(context);
	const directory = path.join(scratch, "units");
	mkdirSync(directory, { recursive: true });
	const code = units.filter((unit) =>
		unit.definitions.some((definition) => definition.kind === "compiled function"),
	);
	const failures: Array<{ unit: string; status: number | null; stderr: string }> = [];
	const sizes = new Map<number, number>();
	let unattributed = 0;
	let textBytes = 0;
	let next = 0;
	const started = performance.now();
	const compileOne = (unit: TranslationUnit) =>
		new Promise<void>((resolve) => {
			const source = path.join(directory, `${unit.id}.c`);
			const object = path.join(directory, `${unit.id}.o`);
			writeFileSync(source, unit.sourceChunks.join(""));
			const child = spawn(
				"/usr/bin/nice",
				["-n", "15", toolchain.tools.cc.path, ...flags, "-w", "-c", source, "-o", object],
				{
					stdio: ["ignore", "ignore", "pipe"],
				},
			);
			let stderr = "";
			child.stderr.on(
				"data",
				(chunk: Buffer) => (stderr = (stderr + chunk.toString()).slice(-4000)),
			);
			child.on("close", (status) => {
				if (status !== 0) failures.push({ unit: unit.id, status, stderr });
				else {
					const sized = sizeTextSymbols(object);
					textBytes += sized.text;
					for (const [symbol, bytes] of sized.symbols) {
						const stem = /^_mal_(?:compiled|direct)_([0-9a-f]{16})/.exec(symbol)?.[1];
						const runtime = stem === undefined ? undefined : runtimeByStem.get(stem);
						if (runtime === undefined) unattributed += bytes;
						else sizes.set(runtime, (sizes.get(runtime) ?? 0) + bytes);
					}
				}
				rmSync(source, { force: true });
				rmSync(object, { force: true });
				resolve();
			});
		});
	const worker = async () => {
		while (next < code.length) await compileOne(code[next++]!);
	};
	await Promise.all(Array.from({ length: Math.max(1, jobs) }, worker));
	process.stderr.write(
		`native bytes: ${code.length} units in ${(performance.now() - started).toFixed(0)} ms\n`,
	);
	return {
		sizes,
		summary: {
			compiler: toolchain.tools.cc.path,
			flags,
			jobs,
			units: code.length,
			failedUnits: failures.length,
			failures: failures.slice(0, 5),
			textBytes,
			unattributedTextBytes: unattributed,
			wallMs: performance.now() - started,
		},
	};
}

function sizeTextSymbols(object: string) {
	const listing = runCommand("nm", ["/usr/bin/nm", "-n", "-m", object]).stdout;
	const sections = runCommand("size", ["/usr/bin/size", "-m", "-l", object]).stdout;
	// Object files name the section "(__TEXT, __text)"; linked images name it "__text".
	const text = /Section (?:\(__TEXT, __text\)|__text): (\d+) \(addr 0x([0-9a-f]+)/.exec(
		sections,
	);
	const textSize = text ? Number(text[1]) : 0;
	const textEnd = text ? Number.parseInt(text[2]!, 16) + textSize : 0;
	const starts = listing
		.split("\n")
		.map((line) =>
			/^([0-9a-f]+) \(__TEXT,__text\) (?:non-)?external (?:\[[^\]]+\] )?(\S+)/.exec(line),
		)
		.filter((match) => match !== null && !match[2]!.startsWith("ltmp"))
		.map((match) => ({ address: Number.parseInt(match![1]!, 16), symbol: match![2]! }));
	const symbols = new Map<string, number>();
	starts.forEach(({ address, symbol }, index) => {
		const end = starts[index + 1]?.address ?? textEnd;
		symbols.set(symbol, (symbols.get(symbol) ?? 0) + Math.max(0, end - address));
	});
	return { text: textSize, symbols };
}

const native = measureNative ? await measureNativeBytes() : undefined;

const coreToRuntime = new Map<number, number>();
executionToCore.forEach((core, runtime) => coreToRuntime.set(core, runtime));
const nativeMode = new Map(
	image.native.functions.map((plan) => [plan.functionIndex, plan.mode]),
);

const flag = {
	liveAfterOptimization: 1,
	inImage: 2,
	compiledNatively: 4,
	toolchainModule: 8,
	generator: 16,
	async: 32,
	resumable: 64,
} as const;

const moduleIndex = new Map<string, number>();
const rowIndex = new Map(rows.map((row, index) => [row.id, index]));
const columns = {
	name: [] as Array<string>,
	module: [] as Array<number>,
	sourceBytes: [] as Array<number>,
	instructions: [] as Array<number>,
	blocks: [] as Array<number>,
	recordBytes: [] as Array<number>,
	optimizedInstructions: [] as Array<number>,
	imageInstructions: [] as Array<number>,
	captures: [] as Array<number>,
	environmentSlots: [] as Array<number>,
	openCallSites: [] as Array<number>,
	emittedCBytes: [] as Array<number>,
	linkTableCBytes: [] as Array<number>,
	nativeBytes: [] as Array<number>,
	flags: [] as Array<number>,
};
for (const row of rows) {
	if (!moduleIndex.has(row.module)) moduleIndex.set(row.module, moduleIndex.size);
	const runtime = coreToRuntime.get(row.id);
	const mode = runtime === undefined ? undefined : nativeMode.get(runtime);
	columns.name.push(row.name);
	columns.module.push(moduleIndex.get(row.module)!);
	columns.sourceBytes.push(row.sourceBytes);
	columns.instructions.push(row.instructions);
	columns.blocks.push(row.blocks);
	columns.recordBytes.push(row.recordBytes);
	columns.optimizedInstructions.push(optimizedInstructions.get(row.id) ?? -1);
	columns.imageInstructions.push(
		runtime === undefined
			? -1
			: (image.runtime.functions[runtime]?.instructions.length ?? -1),
	);
	columns.captures.push(row.captures);
	columns.environmentSlots.push(row.environmentSlots);
	columns.openCallSites.push(row.openCallSites);
	columns.emittedCBytes.push(runtime === undefined ? -1 : (codeBytes.get(runtime) ?? -1));
	columns.linkTableCBytes.push(
		runtime === undefined ? -1 : (linkBytes.get(runtime) ?? -1),
	);
	columns.nativeBytes.push(
		runtime === undefined || native === undefined
			? -1
			: (native.sizes.get(runtime) ?? -1),
	);
	columns.flags.push(
		(live === undefined || live.has(row.id) ? flag.liveAfterOptimization : 0) |
			(runtime === undefined ? 0 : flag.inImage) |
			(mode === undefined ? 0 : flag.compiledNatively) |
			(mode === "resumable" ? flag.resumable : 0) |
			(row.toolchain ? flag.toolchainModule : 0) |
			(row.generator ? flag.generator : 0) |
			(row.async ? flag.async : 0),
	);
}
const edges = {
	from: [] as Array<number>,
	to: [] as Array<number>,
	sites: [] as Array<number>,
};
for (const [key, sites] of [...edgeSites].sort(([left], [right]) =>
	left < right ? -1 : 1,
)) {
	const [caller, callee] = key.split(" ").map(Number) as [number, number];
	const from = rowIndex.get(caller);
	const to = rowIndex.get(callee);
	if (from === undefined || to === undefined) continue;
	edges.from.push(from);
	edges.to.push(to);
	edges.sites.push(sites);
}

const graph: LegacyGraph = {
	format: "maligator-legacy-graph/1",
	source: {
		revision: legacyRevision,
		entry: "src/product-cli-entry.mts",
		configuration:
			"productCliConfig: locked primordials, eval, realms, regexp, no Intl; open program closure",
		generator: "bench/poc/fixtures/legacy-graph/generate.ts",
	},
	columns: {
		name: "Function name from Core metadata; empty for anonymous functions",
		module: "Index into modules, the source file relative to the legacy tree",
		sourceBytes:
			"UTF-16 code units from the first to the last source position of the function's own Core instructions, before optimization; nested function text in between counts, the header before the first statement does not",
		instructions: "Live Core instructions after construction, before optimization",
		blocks: "Live Core blocks after construction, before optimization",
		recordBytes:
			"Bytes of the encoded Core function record after construction, before optimization",
		optimizedInstructions:
			"Live Core instructions after optimization; -1 when the optimizer removed the function",
		imageInstructions:
			"Bytecode instructions in the program image; -1 when the function is not in the image",
		captures:
			"Distinct outer environment slots the function reads or writes (loadCaptured/storeCaptured), before optimization",
		environmentSlots: "Slots of the function's own closure environment",
		openCallSites:
			"Call sites whose targets include any script function or an opaque value, before optimization",
		emittedCBytes:
			"Generated C code units of the function's compiled bodies and direct entries in the split product units; -1 when none",
		linkTableCBytes:
			"Generated C code units of the function's link-table data arrays; -1 when none",
		nativeBytes: native
			? "__text bytes of the function's compiled body and direct entries, compiling each unit at the legacy development plan (-O2, no LTO); helpers the unit shares stay unattributed; -1 when the object has no symbol of the function's own, because clang inlined every body or none was emitted"
			: "Not measured in this capture (run with --native); -1 everywhere",
		flags: `Bit flags: ${Object.entries(flag)
			.map(([name, bit]) => `${bit}=${name}`)
			.join(", ")}`,
		edges:
			"Static call sites per caller and callee pair, from Core call-target analysis before optimization; a site with up to four resolved targets counts for each",
	},
	modules: [...moduleIndex.keys()],
	functions: columns,
	edges,
};

// About 1.5 MB as formatted JSON, small enough to commit uncompressed.
const text = `${JSON.stringify(graph)}\n`;
writeFileSync(path.join(output, "graph.json"), text);
const summary = {
	...summarize(graph),
	emission: {
		translationUnits: units.length,
		generatedCBytes: units.reduce((sum, unit) => sum + unit.sourceCodeUnits, 0),
		unattributedDefinitionBytes: unattributedBytes,
		imageFunctions: image.runtime.functions.length,
		nativeFunctions: image.native.functions.length,
	},
	...(native === undefined ? {} : { native: native.summary }),
};
writeFileSync(
	path.join(output, "summary.json"),
	`${JSON.stringify(summary, null, "\t")}\n`,
);
rmSync(scratch, { recursive: true, force: true });
const manifest = captureRunManifest("legacy-graph", {
	legacyRevision,
	heapLimitBytes: getHeapStatistics().heap_size_limit,
});
const result = writeResult(manifest, {
	phases,
	graphBytes: text.length,
	peakRssBytes: process.resourceUsage().maxRSS * 1024,
	summary,
});
copyFileSync(result, path.join(output, "generation.json"));
// The committed fixture follows the repository's formatter like any other tracked file.
const formatted = runCommand("oxfmt", [
	path.join(repositoryRoot, "node_modules", ".bin", "oxfmt"),
	path.join(output, "graph.json"),
	path.join(output, "summary.json"),
	path.join(output, "generation.json"),
]);
if (formatted.status !== 0) throw new Error(`oxfmt failed: ${formatted.stderr}`);
process.stdout.write(
	`${summary.functions} functions, ${summary.edges} edges, ${summary.components.cyclic} cyclic components; ` +
		`graph.json ${text.length} bytes\n`,
);

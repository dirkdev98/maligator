import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { pinnedLinker } from "#driver/linker";
import { macosSdk, sdkLinkArguments } from "../../src/apple-sdk.ts";
import { analyzeModule } from "../../src/compiler/analyzed-module.ts";
import type {
	AnalyzedModule,
	AnalyzeOptions,
	FamilySummary,
} from "../../src/compiler/analyzed-module.ts";
import { emitFamily } from "../../src/compiler/compile.ts";
import type { EmittedFamily, TargetOptions } from "../../src/compiler/compile.ts";
import { CompileError } from "../../src/compiler/diagnostics.ts";
import { familyInputs, programScope, solveProgram } from "../../src/compiler/facts.ts";
import type { CallTarget, FamilyInputs, ProgramFacts } from "../../src/compiler/facts.ts";
import { objectTraits, reachObjects } from "../../src/compiler/global-reach.ts";
import type { Reached } from "../../src/compiler/global-reach.ts";
import { resolveSpecifier } from "../../src/compiler/graph.ts";
import type { ModuleRole } from "../../src/compiler/graph.ts";
import { familyIr } from "../../src/compiler/ir.ts";
import type { FamilyIr } from "../../src/compiler/ir.ts";
import { numberLayouts } from "../../src/compiler/layout-symbols.ts";
import { planFamily } from "../../src/compiler/plan.ts";
import type { FamilyPlan, PlanOptions } from "../../src/compiler/plan.ts";
import {
	mergeGlobals,
	reachedUses,
	selectInstallers,
} from "../../src/driver/image/installers.ts";
import { installerTableObject, layoutObject } from "../../src/driver/link.ts";
import { readPack } from "../../src/driver/pack.ts";
import type { RuntimePack } from "../../src/driver/pack.ts";

export const repositoryRoot = path.resolve(import.meta.dirname, "../..");

export function sha256(bytes: Uint8Array | string): string {
	return createHash("sha256").update(bytes).digest("hex");
}

export type { RuntimePack };

/**
 * Prepares (or reuses) the PoC runtime pack, honoring `MALIGATOR_DRIVER_PACK`. A pack
 * for another ABI version is rejected: objects would misread its layouts.
 */
export function preparedPack(): RuntimePack {
	const file =
		process.env.MALIGATOR_DRIVER_PACK ??
		spawnSync(
			process.execPath,
			[path.join(repositoryRoot, "src/runtime-pack/prepare.ts")],
			{
				encoding: "utf8",
			},
		)
			.stdout.trim()
			.split("\n")
			.at(-1);
	if (!file) throw new Error("runtime pack preparation printed no pack.json");
	return readPack(file);
}

export type KeyFunction = (
	moduleId: string,
	role: ModuleRole,
	summary: FamilySummary,
	inputs: FamilyInputs,
	target: TargetOptions,
) => string;

/** A record key over everything emission reads: identity, body digest, inputs and target. */
export const completeKey: KeyFunction = (moduleId, role, summary, inputs, target) =>
	sha256(JSON.stringify([moduleId, role, summary.name, summary.body, inputs, target]));

export interface ProgramBuild {
	readonly executable: string;
	/** `module#family` of every family this build emitted rather than reused. */
	readonly emitted: ReadonlyArray<string>;
	readonly program: ProgramFacts;
	readonly modules: ReadonlyMap<string, AnalyzedModule>;
}

function reachedObjects({ outlines, resolve }: ProgramFacts): Reached {
	const all = [...outlines];
	const traits = all.map(([id, outline]) => ({ id, ...objectTraits(outline) }));
	return reachObjects(
		traits.filter(({ roams }) => roams).map(({ id }) => id),
		traits.some(({ loadsAny }) => loadsAny),
		{
			exportsOf: (id) => outlines.get(id)?.exports,
			resolve,
			outlineOf: (id) => outlines.get(id),
			importersOf: (id) =>
				all.flatMap(([importer, { imports }]) =>
					imports.some(({ specifier }) => resolve(importer, specifier) === id)
						? [importer]
						: [],
				),
		},
	);
}

/**
 * Links what the compiler API emits against a runtime pack, without the driver. Objects
 * are reused across builds under the key that `keyOf` gives them, like a build cache.
 */
/** What a family gets when the functions that `staysCalled` accepts offer no body. */
function withoutCopies(
	inputs: FamilyInputs,
	staysCalled: (symbol: string) => boolean,
): FamilyInputs {
	const called = mapTargets(inputs, (target) => {
		if (!staysCalled(target.symbol)) return target;
		const { copy: _, ...others } = target;
		return others;
	});
	return {
		...called,
		targets: called.targets?.filter(
			({ guarded, targets }) =>
				guarded || targets.some(({ copy, entry, result }) => copy ?? entry ?? result),
		),
	};
}

/** The same inputs with every function that a call can reach replaced. */
export function mapTargets(
	inputs: FamilyInputs,
	change: (target: CallTarget) => CallTarget,
): FamilyInputs {
	return {
		...inputs,
		targets: inputs.targets?.map((call) => ({
			...call,
			targets: call.targets.map(change),
		})),
	};
}

export class ProgramHarness {
	readonly #pack: RuntimePack;
	readonly #keyOf: KeyFunction;
	readonly #emitted = new Map<string, EmittedFamily>();
	readonly #directory = mkdtempSync(path.join(tmpdir(), "mal-compiler-program-"));
	#builds = 0;

	constructor(pack: RuntimePack, keyOf: KeyFunction = completeKey) {
		this.#pack = pack;
		this.#keyOf = keyOf;
	}

	get target(): TargetOptions {
		const realms = this.#pack.realmsEnabled ? { realms: true as const } : {};
		if (this.#pack.target === "x86_64-unknown-linux-gnu")
			return { arch: "x86-64", ...realms };
		if (this.#pack.target === "aarch64-unknown-linux-gnu")
			return { arch: "arm64", format: "elf", ...realms };
		return {
			...realms,
			arch: "arm64",
			minimumOs: this.#pack.minimumOs,
			sdk: this.#pack.sdk.version,
		};
	}

	/**
	 * Compiles and links `files` (module id to source) from `entry`, with `extraObjects`
	 * linked ahead of the pack, such as a C `main` that replaces the pack's. `mapFamily`
	 * gets a copy of each verified object, to instrument it before the link. No
	 * function gets a copy of one whose symbol `staysCalled` accepts.
	 */
	build(
		files: ReadonlyMap<string, string>,
		entry: string,
		extraObjects: ReadonlyArray<string> = [],
		options: {
			readonly preciseRoots?: true;
			readonly sharesDispatch?: true;
			readonly staysCalled?: (symbol: string) => boolean;
			readonly mapFamily?: (object: Uint8Array, summary: FamilySummary) => Uint8Array;
		} = {},
	): ProgramBuild {
		const target = {
			...this.target,
			...(options.preciseRoots ? { preciseRoots: true as const } : {}),
			...(options.sharesDispatch ? { sharesDispatch: true as const } : {}),
		};
		const modules = analyzeProgram(files, entry, {
			mutablePrimordials: this.#pack.primordials === "mutable",
		});
		const program = solveProgram(
			entry,
			new Map([...modules].map(([id, module]) => [id, module.outline])),
			resolveSpecifier,
		);
		if (program.diagnostics.length > 0) throw new CompileError(program.diagnostics);
		const objects: Array<{ name: string; bytes: Uint8Array }> = [];
		const emitted: Array<string> = [];
		const layouts: Array<ReadonlyArray<string>> = [];
		for (const module of modules.values()) {
			for (const summary of module.outline.families) {
				const known = familyInputs(
					module.outline,
					summary,
					false,
					programScope(program),
				)!.inputs;
				const inputs = withoutCopies(known, options.staysCalled ?? (() => false));
				const { id, role } = module.outline;
				const key = this.#keyOf(id, role, summary, inputs, target);
				let found = this.#emitted.get(key);
				if (!found) {
					found = emitFamily(module, summary.name, inputs, target);
					this.#emitted.set(key, found);
					emitted.push(`${id}#${summary.name}`);
				}
				const { object } = found;
				if (found.layouts !== undefined) layouts.push(found.layouts);
				objects.push({
					name: `${id}#${summary.name}`,
					bytes: options.mapFamily?.(object.slice(), summary) ?? object,
				});
			}
		}
		const installers = selectInstallers(
			[
				...[...modules.values()].map(({ outline }) => ({
					id: outline.id,
					globals: mergeGlobals(outline.families.map((family) => family.globals)),
					languageMembers: outline.families.flatMap((family) =>
						family.languageMembers.map(({ name }) => name),
					),
				})),
				...reachedUses(reachedObjects(program)).map(({ use }) => use),
			],
			this.#pack.installers,
			this.#pack.identity,
		);
		// The table the driver links, so a C `main` runs the same installers as the product.
		objects.push({
			name: "installers",
			bytes: installerTableObject(this.#pack, installers),
		});
		objects.push({
			name: "layouts",
			bytes: layoutObject(this.#pack, numberLayouts(layouts)),
		});
		const build = path.join(this.#directory, `build-${++this.#builds}`);
		const inputs = objects.map((object, index) => {
			const file = `${build}-${index}.o`;
			writeFileSync(file, object.bytes);
			return file;
		});
		const executable = `${build}.out`;
		const darwin = this.#pack.target === "aarch64-apple-darwin";
		const sdk = `${build}-sdk`;
		const linked = spawnSync(
			pinnedLinker().path,
			[
				"-flavor",
				darwin ? "darwin" : "gnu",
				"-o",
				executable,
				...inputs,
				...extraObjects,
				...this.#pack.linkInputs,
				...this.#pack.linkArgs,
				...(darwin && extraObjects.length > 0
					? sdkLinkArguments(macosSdk(process.env).path, sdk)
					: []),
			],
			{ encoding: "utf8" },
		);
		if (linked.error !== undefined) throw linked.error;
		if (linked.status !== 0) throw new Error(`the link failed:\n${linked.stderr}`);
		for (const file of inputs) rmSync(file);
		rmSync(sdk, { recursive: true, force: true });
		return { executable, emitted, program, modules };
	}

	dispose(): void {
		rmSync(this.#directory, { recursive: true, force: true });
	}
}

type BuildOptions = Pick<
	AnalyzeOptions,
	"limits" | "contradicted" | "mutablePrimordials"
>;

/** Analyzes every module reachable from `entry`, without solving facts. */
export function analyzeProgram(
	files: ReadonlyMap<string, string>,
	entry: string,
	options: BuildOptions = {},
): Map<string, AnalyzedModule> {
	const modules = new Map<string, AnalyzedModule>();
	const pending = [entry];
	while (pending.length > 0) {
		const id = pending.pop()!;
		if (modules.has(id)) continue;
		const text = files.get(id);
		if (text === undefined) throw new Error(`no module ${id}`);
		const role: ModuleRole = id === entry ? "entry" : "dependency";
		const module = analyzeModule(id, role, text, { digest: sha256, ...options });
		modules.set(id, module);
		for (const record of module.outline.imports)
			pending.push(resolveSpecifier(id, record.specifier)!);
	}
	return modules;
}

export interface UsePlan extends FamilyPlan {
	readonly inputs: FamilyInputs;
	/** The symbol of the only function of the program with this name. */
	readonly symbolOf: (functionName: string) => string;
	/** The plan of the family a call reaches by `symbol`. */
	readonly planOf: (symbol: string) => FamilyPlan;
}

/**
 * Plans the function named `use` of a program, whose entry module is the first of
 * `files`. A `.cjs` file is a CommonJS module. With `keepCalls` no call becomes a copy
 * of its callee's body, for a test of what a call is linked to.
 */
export function planUse(
	files: Readonly<Record<string, string>>,
	{ keepCalls, ...options }: Pick<PlanOptions, "keepCalls"> & BuildOptions = {},
): UsePlan {
	const [entry] = Object.keys(files);
	const modules = new Map<string, AnalyzedModule>();
	const pending = [entry!];
	const resolve = (importer: string, specifier: string) =>
		resolveSpecifier(importer, specifier.replace("\0require:", ""));
	for (const id of pending) {
		if (modules.has(id)) continue;
		const module = analyzeModule(id, id === entry ? "entry" : "dependency", files[id]!, {
			digest: sha256,
			...options,
			...(id.endsWith(".cjs") ? { commonJS: [] } : {}),
		});
		modules.set(id, module);
		for (const { specifier } of module.outline.imports)
			pending.push(resolve(id, specifier)!);
	}
	const program = solveProgram(
		entry!,
		new Map([...modules].map(([id, { outline }]) => [id, outline])),
		resolve,
	);
	if (program.diagnostics.length > 0) throw new CompileError(program.diagnostics);
	const families = [...modules.values()].flatMap((module) =>
		module.outline.families.map((summary) => ({ module, summary })),
	);
	const only = (what: string, of: (family: (typeof families)[number]) => boolean) => {
		const [found, ...others] = families.filter(of);
		if (found === undefined || others.length > 0)
			throw new Error(`${others.length + (found ? 1 : 0)} families ${what}`);
		return found;
	};
	const named = (name: string) =>
		only(
			`named ${name}`,
			({ module, summary }) =>
				summary.entry === undefined && module.family(summary.name).functionName === name,
		);
	const inputsOf = ({ module, summary }: (typeof families)[number]) =>
		familyInputs(module.outline, summary, false, programScope(program))!.inputs;
	const plan = (family: (typeof families)[number]) =>
		planFamily(family.module, family.summary.name, inputsOf(family), { keepCalls });
	return {
		...plan(named("use")),
		inputs: inputsOf(named("use")),
		symbolOf: (name) => named(name).summary.symbol,
		planOf: (symbol) =>
			plan(only(`with symbol ${symbol}`, ({ summary }) => summary.symbol === symbol)),
	};
}

/** A revision of `ir` with these columns instead, which nothing was asked about yet. */
export function revised(ir: FamilyIr, columns: Partial<FamilyIr> = {}): FamilyIr {
	return familyIr(ir, { ...ir, ...columns });
}

/** `column`, with a call of `look` for each entry that something reads of it. */
export function watched<Column extends object>(
	column: Column,
	look: (index: number) => void,
): Column {
	return new Proxy(column, {
		get(target, key): unknown {
			if (typeof key === "string" && Number.isInteger(+key)) look(+key);
			const value: unknown = Reflect.get(target, key);
			// The methods of a typed array refuse a Proxy as their receiver.
			return typeof value === "function" && ArrayBuffer.isView(target)
				? value.bind(target)
				: value;
		},
	});
}

export function run(
	executable: string,
	args: ReadonlyArray<string> = [],
): { stdout: string; stderr: string; status: number | null } {
	const result = spawnSync(executable, args, { encoding: "utf8", timeout: 30_000 });
	return { stdout: result.stdout, stderr: result.stderr, status: result.status };
}

/** Runs the same program under Node, from a temporary directory holding `files`. */
export function runNode(
	files: ReadonlyMap<string, string>,
	entry: string,
	args: ReadonlyArray<string> = [],
): { stdout: string; stderr: string; status: number | null } {
	const directory = mkdtempSync(path.join(tmpdir(), "mal-compiler-node-"));
	try {
		writeFileSync(path.join(directory, "package.json"), '{ "type": "module" }\n');
		for (const [id, text] of files) writeFileSync(path.join(directory, id), text);
		const result = spawnSync(process.execPath, [path.join(directory, entry), ...args], {
			encoding: "utf8",
		});
		return { stdout: result.stdout, stderr: result.stderr, status: result.status };
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

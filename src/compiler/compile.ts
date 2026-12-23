import {
	DEFINITION_SECTION,
	DEFINITION_SEGMENT,
	DefinitionField,
	definitionSymbol,
	SITE_SECTION,
	SITE_SEGMENT,
	SITE_SYMBOL,
} from "./abi.ts";
import { verifyArm64ElfObject, writeArm64FamilyObject } from "./arm64-elf.ts";
import { CodegenLimit, generate } from "./codegen.ts";
import { CompileError } from "./diagnostics.ts";
import type { FamilyInputs } from "./facts.ts";
import { familySymbol, MODULE_BODY } from "./graph.ts";
import { writeObject } from "./macho.ts";
import { calledSymbol, checkEntries, definitionRow, planFamily } from "./plan.ts";
import type { FamilyPlan } from "./plan.ts";
import { stageTimer } from "./profile.ts";
import type { StageProfile } from "./profile.ts";
import type { AllocationMode } from "./regalloc.ts";
import { sourceFile } from "./source.ts";
import type { AnalyzedModule } from "./source.ts";
import { rowPointers, verifyObject } from "./verify.ts";
import type { RowTargets } from "./verify.ts";
import type { X64Features } from "./x64/codegen.ts";
import { emitFamilyX64 } from "./x64/compile.ts";
import { elfSymbol } from "./x64/elf.ts";

/** The machine code, calling convention and object format a native family is emitted for. */
export type TargetOptions = (Arm64Target | Arm64ElfTarget | X64Target) & {
	readonly realms?: true;
};

/** AAPCS64 Mach-O objects for macOS `minimumOs` and later, linked against SDK `sdk`. */
export interface Arm64Target {
	readonly arch: "arm64";
	readonly format?: "macho";
	/** Emit only the baseline Armv8-A instruction set. */
	readonly baseline?: boolean;
	readonly minimumOs: string;
	readonly sdk: string;
	/** How code places values between operations; `linear-scan` unless set. */
	readonly allocation?: AllocationMode;
	readonly preciseRoots?: true;
}

/** Baseline AAPCS64 ELF objects for the Linux arm64 runtime pack. */
export interface Arm64ElfTarget {
	readonly arch: "arm64";
	readonly format: "elf";
	readonly allocation?: AllocationMode;
	readonly preciseRoots?: true;
}

/** System V ELF objects for x86-64, with the CPU features beyond the baseline they may use. */
export interface X64Target extends X64Features {
	readonly arch: "x86-64";
}

export interface EmittedFamily {
	readonly name: string;
	readonly symbol: string;
	/** A complete relocatable object in the target's format, holding only this family. */
	readonly object: Uint8Array;
	/** The unplaced text bytes; relocated fields are still zero. */
	readonly text: Uint8Array;
	/**
	 * Where `object` holds its definition row's origin. A build that reuses the object
	 * for a declaration that moved writes the new origin there with `stampOrigin`.
	 */
	readonly origin: number;
	readonly relocations: number;
	readonly frameSize: number;
	/** Symbols the object defines. */
	readonly defines: ReadonlyArray<string>;
	/** Symbols the object needs besides the pack's helpers, as `neededSymbols` lists them. */
	readonly references: ReadonlyArray<string>;
}

/**
 * What must be defined for an object's references. One object defines a function and
 * its definition row, so a function stands for both; every guarded call refers to both,
 * and a build's records hold these names for each family.
 */
export function neededSymbols(references: ReadonlySet<string>): Array<string> {
	const row = definitionSymbol("");
	return [...references]
		.filter(
			(symbol) => !(symbol.endsWith(row) && references.has(symbol.slice(0, -row.length))),
		)
		.sort();
}

/** A diagnostic at a source offset of the module. */
export function sourceDiagnostic(
	module: AnalyzedModule,
	position: number,
	message: string,
): CompileError {
	const before = module.text.slice(0, position).split("\n");
	return new CompileError([
		{
			file: module.outline.id,
			line: before.length,
			column: before[before.length - 1]!.length + 1,
			message,
		},
	]);
}

/**
 * Emits one family as machine code: its plan, with the capture layout or slots from
 * `inputs`, lowered for `target` into a complete object, which is verified before it
 * is returned.
 */
export function emitFamily(
	module: AnalyzedModule,
	name: string,
	inputs: FamilyInputs,
	target: TargetOptions,
	profile?: StageProfile,
): EmittedFamily {
	if (target.arch === "x86-64")
		return emitFamilyX64(module, name, inputs, target, profile);
	const plan = planFamily(module, name, inputs, {
		profile,
		keepCalls: target.realms === true,
	});
	checkEntries(plan);
	const { ir, symbol, callees, positions } = plan;
	const { id, role } = module.outline;
	const lap = stageTimer(profile);
	const references = new Set<string>();
	const definitions = ir.closures.map((closure) =>
		definitionSymbol(familySymbol(id, role, closure)),
	);
	const definition = definitionSymbol(symbol);
	const reported = definitionSymbol(plan.reported);
	references.add(reported);
	let machine;
	try {
		machine = generate(
			ir,
			{
				row: definition,
				reported,
				positions,
				callee: (index) => {
					const called = calledSymbol(plan, index);
					references.add(called);
					return called;
				},
				definition: (index) => {
					references.add(definitions[index]!);
					return definitions[index]!;
				},
				calleeRow: (index) => {
					const row = definitionSymbol(callees[index]!);
					references.add(row);
					return row;
				},
				guards: plan.guards,
				revisits: plan.revisits,
				layout: inputs.layout,
				slots: new Map(inputs.slots),
			},
			{
				...(target.allocation ? { allocation: target.allocation } : {}),
				...(target.realms ? { realms: true } : {}),
				baseline: target.format === "elf" || target.baseline === true,
				...(target.preciseRoots ? { preciseRoots: true } : {}),
			},
		);
	} catch (error) {
		if (error instanceof CodegenLimit)
			throw sourceDiagnostic(module, plan.sourceOffset(error.position), error.message);
		throw error;
	}
	const targets = rowTargets(plan, references);
	references.delete(symbol);
	references.delete(definition);
	lap("encode");

	// Every family carries its definition row, which the pack turns into a runtime
	// function before the program starts, to create its closures and name its frames.
	const sites = machine.sites.length > 0;
	const row = definitionRow(ir, {
		file: sourceFile(id),
		origin: module.origin(name),
		positionCount: machine.positionCount,
		positions: machine.codeSize,
		copied: positions.copied,
		moduleCells: name === MODULE_BODY ? (module.outline.moduleCells ?? 0) : 0,
		...(inputs.moduleGraph ? { moduleRecords: inputs.moduleGraph.length } : {}),
		role,
		workerAliases: inputs.workerAliases,
		...(target.preciseRoots ? { preciseRoots: true } : {}),
		siteCount: machine.siteCount,
		keyCount: machine.keyCount,
	});
	const names =
		target.format === "elf"
			? {
					symbol: elfSymbol(symbol),
					definition: elfSymbol(definition),
					references: new Set([...references].map(elfSymbol)),
				}
			: { symbol, definition, references };
	const written =
		target.format === "elf"
			? writeArm64FamilyObject(machine, row, names, elfTargets(targets))
			: writeObject({
					text: {
						segment: "__TEXT",
						name: "__text",
						bytes: machine.code,
						relocations: machine.relocations,
					},
					data: {
						segment: DEFINITION_SEGMENT,
						name: DEFINITION_SECTION,
						bytes: row,
						relocations: rowPointers(row.length, symbol, targets).map((pointer) => ({
							...pointer,
							kind: "pointer64",
						})),
					},
					...(sites
						? {
								sites: {
									segment: SITE_SEGMENT,
									name: SITE_SECTION,
									bytes: machine.sites,
									relocations: [],
								},
							}
						: {}),
					symbols: [
						{ name: symbol, section: "text", offset: 0 },
						{ name: definition, section: "data", offset: 0 },
						...(sites
							? [{ name: SITE_SYMBOL, section: "sites" as const, offset: 0, local: true }]
							: []),
					],
					minimumOs: target.minimumOs,
					sdk: target.sdk,
				});
	lap("object");
	if (target.format === "elf")
		verifyArm64ElfObject(written.bytes, names, machine, elfTargets(targets));
	else
		verifyObject(written.bytes, {
			symbol,
			definition,
			rows: targets,
			...(sites ? { sites: machine.sites.length } : {}),
			references: new Set([...references, symbol]),
			frameSize: machine.frameSize,
		});
	lap("verify");
	return {
		name,
		symbol: names.symbol,
		object: written.bytes,
		text: written.bytes.subarray(
			written.textOffset,
			written.textOffset + written.textSize,
		),
		origin: written.dataOffset! + DefinitionField.line,
		relocations: machine.relocations.length + 1 + targets.copied.length,
		frameSize: machine.frameSize,
		defines: [names.symbol, names.definition],
		references: neededSymbols(names.references),
	};
}

/**
 * The definition rows a family's own names. An object that names one needs that function,
 * like a guarded call.
 */
export function rowTargets(
	{ positions: { copied = [] }, numbers }: FamilyPlan,
	references: Set<string>,
): RowTargets {
	const rowOf = (symbol: string) => {
		const row = definitionSymbol(symbol);
		references.add(symbol).add(row);
		return row;
	};
	return {
		copied: copied.map(({ symbol }) => rowOf(symbol)),
		numbers: numbers === undefined ? undefined : rowOf(numbers),
	};
}

export function elfTargets({ copied, numbers }: RowTargets): RowTargets {
	return {
		copied: copied.map(elfSymbol),
		numbers: numbers === undefined ? undefined : elfSymbol(numbers),
	};
}

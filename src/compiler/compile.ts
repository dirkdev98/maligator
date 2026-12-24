import { DefinitionField, definitionSymbol } from "./abi.ts";
import { narrowArm64 } from "./arm64-narrow.ts";
import { arm64Elf, arm64MachO } from "./arm64-target.ts";
import { CodegenLimit, generate } from "./codegen.ts";
import type { CodegenInputs } from "./codegen.ts";
import { CompileError } from "./diagnostics.ts";
import type { FamilyInputs } from "./facts.ts";
import { familySymbol, MODULE_BODY } from "./graph.ts";
import { calledSymbol, checkEntries, definitionRow, planFamily } from "./plan.ts";
import type { FamilyPlan } from "./plan.ts";
import { stageTimer } from "./profile.ts";
import type { StageProfile } from "./profile.ts";
import type { AllocationMode } from "./regalloc.ts";
import { sourceFile } from "./source.ts";
import type { AnalyzedModule } from "./source.ts";
import type {
	FamilySymbols,
	MachineFunction,
	ObjectFormat,
	RowTargets,
} from "./target.ts";
import { generateX64 } from "./x64/codegen.ts";
import type { X64Features } from "./x64/codegen.ts";
import { x64Elf } from "./x64/target.ts";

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
function neededSymbols(references: ReadonlySet<string>): Array<string> {
	const row = definitionSymbol("");
	return [...references]
		.filter(
			(symbol) => !(symbol.endsWith(row) && references.has(symbol.slice(0, -row.length))),
		)
		.sort();
}

/** A diagnostic at a source offset of the module. */
function sourceDiagnostic(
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
	const plan = planFamily(module, name, inputs, {
		profile,
		keepCalls: target.realms === true,
	});
	checkEntries(plan);
	const { ir, symbol, callees, positions } = plan;
	const { id, role } = module.outline;

	const emit = <Code extends MachineFunction>(
		format: ObjectFormat<Code>,
		lower: (inputs: CodegenInputs) => Code,
	): EmittedFamily => {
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
			machine = lower({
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
			});
		} catch (error) {
			if (error instanceof CodegenLimit)
				throw sourceDiagnostic(module, plan.sourceOffset(error.position), error.message);
			throw error;
		}
		const { copied, numbers } = rowTargets(plan, references);
		references.delete(symbol);
		references.delete(definition);
		lap("encode");

		// Every family carries its definition row, which the pack turns into a runtime
		// function before the program starts, to create its closures and name its frames.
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
		const names: FamilySymbols = {
			symbol: format.symbol(symbol),
			definition: format.symbol(definition),
			references: new Set([...references].map(format.symbol)),
			rows: {
				copied: copied.map(format.symbol),
				numbers: numbers === undefined ? undefined : format.symbol(numbers),
			},
		};
		const written = format.write(machine, row, names);
		lap("object");
		format.verify(written.bytes, machine, names);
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
			relocations: machine.relocations.length + 1 + copied.length,
			frameSize: machine.frameSize,
			defines: [names.symbol, names.definition],
			references: neededSymbols(names.references),
		};
	};

	if (target.arch === "x86-64")
		return emit(x64Elf, (code) => generateX64(ir, code, target));
	const arm64 =
		target.format === "elf"
			? arm64Elf
			: arm64MachO(target.minimumOs, target.sdk, target.baseline === true);
	const { allocation } = target;
	const lowered =
		allocation === "narrow" || allocation === "narrow-spill-only"
			? narrowArm64(arm64, allocation === "narrow-spill-only")
			: arm64;
	return emit(arm64, (code) => generate(ir, code, lowered, target));
}

/**
 * The definition rows a family's own names. An object that names one needs that function,
 * like a guarded call.
 */
function rowTargets(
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

import type { SourceOrigin } from "./abi.ts";
import { DefinitionField, definitionSymbol } from "./abi.ts";
import type { AnalyzedModule } from "./analyzed-module.ts";
import { narrowArm64 } from "./arm64/narrow.ts";
import { arm64Elf, arm64MachO } from "./arm64/target.ts";
import { moduleImageHeader } from "./closed-commonjs-graph.ts";
import { CompileError } from "./diagnostics.ts";
import type { FamilyInputs } from "./facts.ts";
import { countedCells, familySymbol } from "./graph.ts";
import {
	closingText,
	FamilyFlag,
	fieldTypes,
	hasFamilyFlag,
	KEPT,
	MADE,
	Op,
} from "./ir.ts";
import { joinTextNative } from "./late-text.ts";
import { keepFrameText } from "./local-text.ts";
import { CodegenLimit, generate } from "./lowering.ts";
import { calledSymbol, checkEntries, definitionRow, planFamily } from "./plan.ts";
import type { FamilyPlan } from "./plan.ts";
import { stageTimer } from "./profile.ts";
import type { StageProfile } from "./profile.ts";
import type { AllocationMode } from "./regalloc.ts";
import { sourceFile } from "./request-names.ts";
import { keepsSlots, keptTextOf } from "./sites.ts";
import type { FamilySymbols, RowTargets, Target } from "./target.ts";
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
	readonly sharesDispatch?: true;
}

/** Baseline AAPCS64 ELF objects for the Linux arm64 runtime pack. */
export interface Arm64ElfTarget {
	readonly arch: "arm64";
	readonly format: "elf";
	readonly allocation?: AllocationMode;
	readonly preciseRoots?: true;
	readonly sharesDispatch?: true;
}

/** Baseline System V ELF objects for the Linux x86-64 runtime pack. */
export interface X64Target {
	readonly arch: "x86-64";
	readonly allocation?: Exclude<AllocationMode, "narrow" | "narrow-spill-only">;
	readonly preciseRoots?: true;
	readonly sharesDispatch?: true;
}

export interface EmittedFamily {
	readonly name: string;
	readonly symbol: string;
	/** A complete relocatable object in the target's format, holding only this family. */
	readonly object: Uint8Array;
	/** The unplaced text bytes; relocated fields are still zero. */
	readonly text: Uint8Array;
	readonly patch?: {
		readonly sites: string;
		readonly helpers: ReadonlyArray<string>;
	};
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
	/** The layouts whose `layoutSymbols` it needs, by their text. */
	readonly layouts?: ReadonlyArray<string>;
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
	const before = module.text.slice(0, Math.max(position, 0)).split("\n");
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
 * Emits one family as machine code: its plan, with what `inputs` tells of the program,
 * lowered for `target` into a complete object, which is verified before it is returned.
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
	try {
		return emitNativePlan(
			plan,
			nativeFamilySource(module, name, inputs),
			target,
			profile,
		);
	} catch (error) {
		if (error instanceof CodegenLimit)
			throw sourceDiagnostic(module, plan.sourceOffset(error.position), error.message);
		throw error;
	}
}

export interface NativeFamilySource {
	readonly id: string;
	readonly role: AnalyzedModule["outline"]["role"];
	readonly name: string;
	readonly origin: SourceOrigin;
	readonly moduleCells: number;
	readonly moduleRecords?: number;
	readonly workerAliases: FamilyInputs["workerAliases"];
	readonly inheritedReads?: ReadonlyArray<string>;
	readonly receiverMethods?: ReadonlyArray<string>;
}

export function nativeFamilySource(
	module: AnalyzedModule,
	name: string,
	inputs: FamilyInputs,
): NativeFamilySource {
	const { id, role } = module.outline;
	return {
		id,
		role,
		name,
		origin: module.origin(name),
		moduleCells: countedCells(name, module.outline.moduleCells),
		...(inputs.moduleGraph ? { moduleRecords: inputs.moduleGraph.length } : {}),
		workerAliases: inputs.workerAliases,
		...(inputs.receiverMethods === undefined
			? {}
			: { receiverMethods: inputs.receiverMethods }),
		...(inputs.inheritedReads === undefined
			? {}
			: { inheritedReads: inputs.inheritedReads }),
	};
}

export function emitNativePlan(
	plan: FamilyPlan,
	source: NativeFamilySource,
	target: TargetOptions,
	profile?: StageProfile,
): EmittedFamily {
	const { symbol, callees, positions } = plan;
	const text = keepFrameText(plan.ir);
	const ir = joinTextNative(text?.ir ?? plan.ir);
	const { id, role, name } = source;

	const emit = <Relocation>(format: Target<Relocation>): EmittedFamily => {
		const lap = stageTimer(profile);
		// By the names the object format gives them.
		const references = new Set<string>();
		const definitions = ir.closures.map((closure) =>
			definitionSymbol(familySymbol(id, role, closure)),
		);
		const definition = definitionSymbol(symbol);
		const referencedRows = new Set<string>();
		const referenceRow = (row: string): string => {
			const named = format.symbol(row);
			references.add(named);
			referencedRows.add(named);
			return row;
		};
		const isEntry = plan.reported !== symbol;
		const calleeRows: Array<string | undefined> = [];
		const machine = generate(
			ir,
			{
				...(plan.directEntry === undefined ? {} : { direct: plan.directEntry }),
				row: definition,
				positions,
				callee: (index) => {
					const called = calledSymbol(plan, index);
					references.add(format.symbol(called));
					return called;
				},
				version: (symbol) => {
					references.add(format.symbol(symbol));
					return symbol;
				},
				entry: (index) => {
					references.add(format.symbol(callees[index]!));
					return callees[index]!;
				},
				definition: (index) => referenceRow(definitions[index]!),
				calleeRow: (index) =>
					(calleeRows[index] ??= referenceRow(definitionSymbol(callees[index]!))),
				guards: plan.guards,
				revisits: plan.revisits,
				frameTextCount: text?.count ?? 0,
				inheritedReads: source.inheritedReads,
				receiverMethods: source.receiverMethods,
			},
			format,
			target,
		);
		const { copied, numbers, iteratorNext, image } = rowTargets(plan, (target) => {
			references.add(format.symbol(target));
			return referenceRow(definitionSymbol(target));
		});
		const pointed = isEntry ? referenceRow(definitionSymbol(plan.reported)) : numbers;
		references.delete(format.symbol(symbol));
		references.delete(format.symbol(definition));
		lap("encode");

		// Every family carries its definition row, which the pack turns into a runtime
		// function before the program starts, to create its closures and name it in traces.
		const row = definitionRow(ir, {
			isEntry,
			origin: source.origin,
			positionCount: machine.positionCount,
			positions: machine.codeSize,
			copied: positions.copied,
			moduleCells: source.moduleCells,
			...(source.moduleRecords === undefined
				? {}
				: { moduleRecords: source.moduleRecords }),
			role,
			workerAliases: source.workerAliases,
			moduleImage: plan.moduleImage,
			getterRecipe: plan.getterRecipe,
			...(target.preciseRoots ? { preciseRoots: true } : {}),
			siteCount: machine.siteCount,
			keyCount: machine.keyCount,
		});
		const names: FamilySymbols = {
			symbol: format.symbol(symbol),
			definition: format.symbol(definition),
			file: new TextEncoder().encode(`${sourceFile(id)}\0`),
			references,
			referencedRows,
			rows: {
				copied: copied.map(format.symbol),
				image:
					image === undefined
						? undefined
						: {
								bytes: image.bytes,
								definitions: image.definitions.map(format.symbol),
							},
				numbers: pointed === undefined ? undefined : format.symbol(pointed),
				iteratorNext:
					iteratorNext === undefined ? undefined : format.symbol(iteratorNext),
			},
		};
		const written = format.write(machine, row, names);
		lap("object");
		format.verify(written.bytes, machine, names);
		lap("verify");
		const layouts = new Set<string>();
		/** The runtime has to know the types of the fields of what this makes, and who has its type. */
		const askFor = (kept: string) => {
			layouts.add(`${MADE}${KEPT},${kept}`);
			for (const { id } of fieldTypes(kept).values()) layouts.add(closingText(id, []));
		};
		if (hasFamilyFlag(ir, FamilyFlag.layouts) || hasFamilyFlag(ir, FamilyFlag.receivers))
			for (let index = 0; index < ir.length; index++)
				if (ir.op[index] === Op.Layout) layouts.add(ir.names[ir.b[index]!]!);
				else if (keepsSlots(ir, index)) askFor(keptTextOf(ir, index));
		for (const kept of ir.kept?.values() ?? []) askFor(kept);
		return {
			name,
			symbol: names.symbol,
			object: written.bytes,
			text: written.bytes.subarray(
				written.textOffset,
				written.textOffset + written.textSize,
			),
			origin: written.dataOffset! + DefinitionField.line,
			...(written.patch === undefined ? {} : { patch: written.patch }),
			relocations:
				machine.relocations.length +
				2 +
				copied.length +
				(image?.definitions.length ?? 0) +
				Number(pointed !== undefined) +
				Number(iteratorNext !== undefined) +
				Number(target.arch === "arm64" && target.format !== "elf"),
			frameSize: machine.frameSize,
			defines: [names.symbol, names.definition],
			references: neededSymbols(names.references),
			...(layouts.size === 0 ? {} : { layouts: [...layouts].sort() }),
		};
	};

	if (target.arch === "x86-64") return emit(x64Elf);
	const arm64 =
		target.format === "elf"
			? arm64Elf
			: arm64MachO(target.minimumOs, target.sdk, target.baseline === true);
	const { allocation } = target;
	const narrow = allocation === "narrow" || allocation === "narrow-spill-only";
	return emit(narrow ? narrowArm64(arm64, allocation === "narrow-spill-only") : arm64);
}

/**
 * The definition rows a family's own names. An object that names one needs that function,
 * like a guarded call.
 */
function rowTargets(
	{ positions: { copied = [] }, numbers, iteratorNext, moduleImage }: FamilyPlan,
	rowOf: (symbol: string) => string,
): RowTargets {
	return {
		copied: copied.map(({ symbol }) => rowOf(symbol)),
		image:
			moduleImage === undefined || moduleImage.references.length === 0
				? undefined
				: {
						bytes: moduleImage.data.length + moduleImageHeader(moduleImage),
						definitions: moduleImage.references.map(rowOf),
					},
		numbers: numbers === undefined ? undefined : rowOf(numbers),
		iteratorNext: iteratorNext === undefined ? undefined : rowOf(iteratorNext),
	};
}

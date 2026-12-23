import {
	DefinitionField,
	definitionSymbol,
	ELF_DEFINITION_SECTION,
	SITE_SYMBOL,
} from "../abi.ts";
import { CodegenLimit } from "../codegen.ts";
import { elfTargets, neededSymbols, rowTargets, sourceDiagnostic } from "../compile.ts";
import type { EmittedFamily } from "../compile.ts";
import type { FamilyInputs } from "../facts.ts";
import { MODULE_BODY } from "../graph.ts";
import { familySymbol } from "../graph.ts";
import { calledSymbol, checkEntries, definitionRow, planFamily } from "../plan.ts";
import type { StageProfile } from "../profile.ts";
import { stageTimer } from "../profile.ts";
import { sourceFile } from "../source.ts";
import type { AnalyzedModule } from "../source.ts";
import { rowPointers } from "../verify.ts";
import { generateX64 } from "./codegen.ts";
import type { X64Features } from "./codegen.ts";
import { elfSymbol, writeElfObject } from "./elf.ts";
import { verifyX64Object } from "./verify.ts";

/**
 * Emits one family as an x86-64 System V ELF relocatable object from the same plan
 * the arm64 backend lowers, and verifies it before it is returned. Symbols follow
 * ELF's C naming, so every name drops the Mach-O underscore.
 */
export function emitFamilyX64(
	module: AnalyzedModule,
	name: string,
	inputs: FamilyInputs,
	features: X64Features,
	profile?: StageProfile,
): EmittedFamily {
	const plan = planFamily(module, name, inputs, {
		profile,
		keepCalls: features.realms === true,
	});
	checkEntries(plan);
	const { ir, positions } = plan;
	const { id, role } = module.outline;
	const lap = stageTimer(profile);
	const symbol = elfSymbol(plan.symbol);
	const definitions = ir.closures.map((closure) =>
		elfSymbol(definitionSymbol(familySymbol(id, role, closure))),
	);
	const definition = elfSymbol(definitionSymbol(plan.symbol));
	const reported = elfSymbol(definitionSymbol(plan.reported));
	const references = new Set([reported]);
	let machine;
	try {
		machine = generateX64(
			ir,
			{
				row: definition,
				reported,
				positions,
				callee: (index) => {
					const called = elfSymbol(calledSymbol(plan, index));
					references.add(called);
					return called;
				},
				definition: (index) => {
					references.add(definitions[index]!);
					return definitions[index]!;
				},
				calleeRow: (index) => {
					const row = elfSymbol(definitionSymbol(plan.callees[index]!));
					references.add(row);
					return row;
				},
				layout: inputs.layout,
				slots: new Map(inputs.slots),
			},
			features,
		);
	} catch (error) {
		if (error instanceof CodegenLimit)
			throw sourceDiagnostic(module, plan.sourceOffset(error.position), error.message);
		throw error;
	}
	const needed = new Set<string>();
	const targets = elfTargets(rowTargets(plan, needed));
	for (const name of needed) references.add(elfSymbol(name));
	references.delete(symbol);
	references.delete(definition);
	lap("encode");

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
		...(features.preciseRoots ? { preciseRoots: true } : {}),
		siteCount: machine.siteCount,
		keyCount: machine.keyCount,
	});
	const sites = machine.sites.length > 0;
	const written = writeElfObject({
		text: { bytes: machine.code, relocations: machine.relocations },
		data: {
			name: ELF_DEFINITION_SECTION,
			bytes: row,
			relocations: rowPointers(row.length, symbol, targets).map((pointer) => ({
				...pointer,
				kind: "abs64" as const,
				addend: 0,
			})),
		},
		...(sites ? { sites: { bytes: machine.sites, relocations: [] } } : {}),
		symbols: [
			{ name: symbol, section: "text", offset: 0, size: machine.codeSize },
			{ name: definition, section: "data", offset: 0, size: row.length },
			...(sites
				? [
						{
							name: elfSymbol(SITE_SYMBOL),
							section: "sites" as const,
							offset: 0,
							size: machine.sites.length,
							local: true,
						},
					]
				: []),
		],
	});
	lap("object");
	verifyX64Object(written.bytes, {
		symbol,
		definition: { symbol: definition, section: ELF_DEFINITION_SECTION },
		rows: targets,
		...(sites ? { sites: machine.sites.length } : {}),
		references: new Set([...references, symbol]),
		frameSize: machine.frameSize,
		savedRbx: machine.savedRbx,
		incomingCallee: machine.incomingCallee,
		incomingEntryState: machine.incomingEntryState,
	});
	lap("verify");
	return {
		name,
		symbol,
		object: written.bytes,
		text: written.bytes.subarray(
			written.textOffset,
			written.textOffset + written.textSize,
		),
		origin: written.dataOffset! + DefinitionField.line,
		relocations: machine.relocations.length + 1 + targets.copied.length,
		frameSize: machine.frameSize,
		defines: [symbol, definition],
		references: neededSymbols(references),
	};
}

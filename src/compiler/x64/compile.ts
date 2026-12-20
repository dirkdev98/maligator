import { definitionSymbol, SITE_SYMBOL } from "../abi.ts";
import { CodegenLimit } from "../codegen.ts";
import { definitionRow, planFamily, sourceDiagnostic } from "../compile.ts";
import type { EmittedFamily, FamilyInputs, StageProfile } from "../compile.ts";
import { familySymbol } from "../graph.ts";
import { stageTimer } from "../profile.ts";
import type { AnalyzedModule } from "../source.ts";
import { generateX64 } from "./codegen.ts";
import type { X64Features } from "./codegen.ts";
import { elfSymbol, writeElfObject } from "./elf.ts";
import { verifyX64Object } from "./verify.ts";

/**
 * The ELF section of closure definition rows. A C identifier, so GNU ld and lld
 * define `__start_mal_poc_defs` and `__stop_mal_poc_defs` around the rows the pack
 * walks, as Mach-O's `section$start$__DATA$__mal_poc_defs` does.
 */
export const ELF_DEFINITION_SECTION = "mal_poc_defs";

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
	const plan = planFamily(module, name, inputs, profile);
	const { ir } = plan;
	const { id, role } = module.outline;
	const lap = stageTimer(profile);
	const symbol = elfSymbol(plan.symbol);
	const callees = plan.callees.map(elfSymbol);
	const definitions = ir.closures.map((closure) =>
		elfSymbol(definitionSymbol(familySymbol(id, role, closure))),
	);
	const references = new Set<string>();
	let machine;
	try {
		machine = generateX64(
			ir,
			{
				callee: (index) => {
					references.add(callees[index]!);
					return callees[index]!;
				},
				definition: (index) => {
					references.add(definitions[index]!);
					return definitions[index]!;
				},
				layout: inputs.layout,
				slots: new Map(inputs.slots),
			},
			features,
		);
	} catch (error) {
		if (error instanceof CodegenLimit)
			throw sourceDiagnostic(module, error.position, error.message);
		throw error;
	}
	references.delete(symbol);
	lap("encode");

	const definition =
		ir.kind === "closure" ? elfSymbol(definitionSymbol(plan.symbol)) : undefined;
	const row = definition ? definitionRow(ir) : undefined;
	const sites = machine.sites.length > 0;
	const written = writeElfObject({
		text: { bytes: machine.code, relocations: machine.relocations },
		...(row
			? {
					data: {
						name: ELF_DEFINITION_SECTION,
						bytes: row,
						relocations: [{ offset: 0, symbol, kind: "abs64" as const, addend: 0 }],
					},
				}
			: {}),
		...(sites ? { sites: { bytes: machine.sites, relocations: [] } } : {}),
		symbols: [
			{ name: symbol, section: "text", offset: 0, size: machine.code.length },
			...(definition && row
				? [{ name: definition, section: "data" as const, offset: 0, size: row.length }]
				: []),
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
		...(definition
			? { definition: { symbol: definition, section: ELF_DEFINITION_SECTION } }
			: {}),
		...(sites ? { sites: machine.sites.length } : {}),
		references: new Set([...references, symbol]),
		frameSize: machine.frameSize,
		savedRbx: machine.savedRbx,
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
		relocations: machine.relocations.length + (definition ? 1 : 0),
		frameSize: machine.frameSize,
		defines: definition ? [symbol, definition] : [symbol],
		references: [...references].sort(),
	};
}

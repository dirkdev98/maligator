import { CodegenLimit, generate } from "./codegen.ts";
import { CompileError } from "./diagnostics.ts";
import { familySymbol } from "./graph.ts";
import type { ExportInterface } from "./graph.ts";
import { Op } from "./ir.ts";
import { writeObject } from "./macho.ts";
import type { AnalyzedModule } from "./source.ts";

/**
 * The portable compile entry points a worker runs. They take bytes, ids and facts
 * and return bytes; file access, hashing, threads and storage stay with the host.
 */

export { analyzeModule } from "./source.ts";
export type { AnalyzedModule, FamilySummary, ModuleOutline } from "./source.ts";

export interface TargetOptions {
	readonly minimumOs: string;
	readonly sdk: string;
}

/** The interface of one import binding a family consumes, as the coordinator resolved it. */
export interface ImportFact {
	readonly specifier: string;
	readonly imported: string;
	readonly interface: ExportInterface;
}

export interface EmittedFamily {
	readonly name: string;
	readonly symbol: string;
	/** A complete MH_OBJECT holding only this family. */
	readonly object: Uint8Array;
	/** The unplaced `__text` bytes; branch displacements are still zero. */
	readonly text: Uint8Array;
	readonly relocations: number;
	readonly frameSize: number;
}

export function emitFamily(
	module: AnalyzedModule,
	name: string,
	facts: ReadonlyArray<ImportFact>,
	target: TargetOptions,
): EmittedFamily {
	const ir = module.families.get(name);
	if (!ir) throw new Error(`${module.outline.id} has no family ${name}`);
	const { id, role } = module.outline;
	const locate = (position: number) => {
		const before = module.text.slice(0, position).split("\n");
		return { line: before.length, column: before[before.length - 1]!.length + 1 };
	};

	const resolveCallee = (index: number): string => {
		const callee = ir.callees[index]!;
		if (callee.kind === "local") return familySymbol(id, role, callee.family);
		const fact = facts.find(
			(entry) =>
				entry.specifier === callee.specifier && entry.imported === callee.imported,
		);
		if (!fact) {
			throw new Error(
				`no fact for ${callee.specifier}#${callee.imported} in ${id}#${name}`,
			);
		}
		if (fact.interface.kind === "function") return fact.interface.symbol;
		const position =
			ir.position[
				ir.a.findIndex((value, op) => ir.op[op] === Op.Call && value === index)
			];
		throw new CompileError([
			{
				file: id,
				...locate(position ?? 0),
				message: `${JSON.stringify(callee.specifier)} has no exported function \`${callee.imported}\``,
			},
		]);
	};

	let machine;
	try {
		machine = generate(ir, resolveCallee);
	} catch (error) {
		if (error instanceof CodegenLimit) {
			throw new CompileError([
				{ file: id, ...locate(error.position), message: error.message },
			]);
		}
		throw error;
	}
	const symbol = familySymbol(id, role, name);
	const object = writeObject({
		symbol,
		code: machine.code,
		externals: machine.externals,
		minimumOs: target.minimumOs,
		sdk: target.sdk,
	});
	return {
		name,
		symbol,
		object: object.bytes,
		text: object.bytes.subarray(object.textOffset, object.textOffset + object.textSize),
		relocations: machine.externals.length,
		frameSize: machine.frameSize,
	};
}

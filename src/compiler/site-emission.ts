import { MODULE_BODY } from "./graph.ts";
import { Op } from "./ir.ts";
import { emitModuleCellInitialize, emitModuleCellRead } from "./module-names.ts";
import type { ModuleCell } from "./module-names.ts";
import { emitRuntime } from "./ssa.ts";
import type { SsaBuilder } from "./ssa.ts";

export interface CachedSite {
	readonly cell: ModuleCell;
	readonly position: number;
	readonly result: number;
	readonly join: number;
}

/** The site object is created only on the missing-cell path. */
export function beginCachedSite(
	builder: SsaBuilder,
	cell: ModuleCell,
	position: number,
): CachedSite {
	const existing = emitModuleCellRead(builder, cell.slot, cell, position, cell.name);
	const result = builder.newVariable();
	builder.write(result, existing);
	const create = builder.newBlock();
	const join = builder.newBlock();
	builder.branch(builder.emit(Op.IsNullish, position, existing), create, join, position);
	builder.seal(create);
	builder.switchTo(create);
	return { cell, position, result, join };
}

/** Other operands of the use can run on both paths once they have one site object. */
export function finishCachedSite(
	builder: SsaBuilder,
	{ cell, position, result, join }: CachedSite,
	value: number,
): number {
	emitModuleCellInitialize(builder, cell, position, value);
	builder.write(result, value);
	builder.jump(join, position);
	builder.seal(join);
	builder.switchTo(join);
	return builder.read(result, position);
}

export function emitImportMeta(
	builder: SsaBuilder,
	cell: ModuleCell,
	entry: boolean,
	position: number,
): number {
	const site = beginCachedSite(builder, cell, position);
	const value = emitRuntime(builder, "importMeta", position, [
		builder.emit(
			Op.FunctionValue,
			position,
			builder.callee({ kind: "local", family: MODULE_BODY }),
		),
		builder.emit(Op.Boolean, position, Number(entry)),
	]);
	return finishCachedSite(builder, site, value);
}

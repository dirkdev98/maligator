import { ffiExportSymbol } from "../../ffi/module-contract.ts";
import { Op } from "../ir.ts";
import type { ModuleCell, ModuleTarget } from "../module-names.ts";
import {
	canonicalHostSpecifier,
	hostImportSlot,
	NODE_HOST_NAMESPACE,
} from "../node-host.ts";
import { emitRuntime } from "../ssa.ts";
import type { SsaBuilder } from "../ssa.ts";
import { emitString } from "../string-emission.ts";
import { HirOp } from "./hir.ts";
import type { ModuleEnum } from "./module-enums.ts";
import type { ProgramBody } from "./module-syntax.ts";
import type { ScriptPlacement } from "./script.ts";

export interface ModulePlacement {
	readonly source: string;
	readonly entry: boolean;
	readonly runtimeImports: boolean;
	readonly templates?: ReadonlyMap<number, ModuleCell>;
	readonly meta?: ModuleCell;
	readonly generated?: GeneratedModule;
	readonly requestLiterals?: ReadonlyMap<number, string>;
	/** The calls that the build answers, by where the name of the function in them is. */
	readonly embeds?: ReadonlyMap<number, PlacedEmbed>;
}

/** A read of the file that such a call asked for, which takes the place of the call. */
export interface PlacedEmbed {
	/** The operation after the call. */
	readonly end: number;
	readonly name: string;
	readonly target: ModuleTarget;
	/** Where the call starts. */
	readonly at: number;
}

export type GeneratedModule =
	| { readonly kind: "data" }
	| { readonly kind: "asset" }
	| { readonly kind: "ffi"; readonly library: string };

export type GeneratedCall =
	| { readonly runtime: "bytesModule" | "jsonModule" | "assetHandle" }
	| { readonly symbol: string };

export function generatedCall(
	module: GeneratedModule,
	name: string,
	count: number,
): GeneratedCall | undefined {
	if (module.kind === "data") {
		if (name === "__maligator_bytes") return { runtime: "bytesModule" };
		if (name === "__maligator_json") return { runtime: "jsonModule" };
	} else if (module.kind === "asset") {
		if (name === "__maligator_asset") return { runtime: "assetHandle" };
	} else if (count === 0) {
		const binding = /^__ffi_(\d+)$/.exec(name);
		if (binding)
			return { symbol: `_${ffiExportSymbol(module.library, Number(binding[1]))}` };
	}
	return undefined;
}

export function emitGeneratedCall(
	builder: SsaBuilder,
	call: GeneratedCall,
	position: number,
	values: ReadonlyArray<number>,
): number {
	return "runtime" in call
		? emitRuntime(builder, call.runtime, position, values)
		: builder.emit(
				Op.Call,
				position,
				builder.callee({ kind: "symbol", symbol: call.symbol }),
				builder.operandList([]),
				0,
			);
}

export interface ModuleBodyPlacement {
	readonly entry: number;
	/** Unique to the module, if an isolate runs its body once at most. */
	readonly runsOnceAs?: string;
	/** Slots projected by module scope instead of the function's local storage. */
	readonly targets: ReadonlyMap<number, ModuleTarget>;
	readonly cells: ReadonlyMap<number, ModuleCell>;
	/** Variables whose initializer supplies every read in this module. */
	readonly lexicalVariables?: ReadonlySet<number>;
	readonly repeatedVariables?: ProgramBody["repeatedVariables"];
	readonly enums?: ReadonlyMap<number, ModuleEnum>;
	/** Whole statements lifted into declaration units, by their HIR interval. */
	readonly skip: ReadonlyMap<number, number>;
	readonly lifted: ReadonlyMap<
		number,
		{ readonly family: string; readonly position: number }
	>;
	readonly script?: ScriptPlacement;
	readonly publication?: {
		readonly id: string;
		readonly name: string;
		readonly target: ModuleTarget;
		readonly local?: number;
	};
}

export function emitLiteralImport(
	builder: SsaBuilder,
	literal: string,
	position: number,
): number {
	const specifier = canonicalHostSpecifier(literal);
	const slot = hostImportSlot(specifier, NODE_HOST_NAMESPACE);
	if (slot >= 0) {
		const request = emitString(builder, literal, position);
		const namespace = emitRuntime(builder, "hostRead", position, [
			builder.number(slot, position),
		]);
		return emitRuntime(builder, "importModule", position, [
			request,
			namespace,
			builder.emit(Op.Undefined, position),
		]);
	}
	return builder.emit(
		Op.ConstantRead,
		position,
		builder.constantRef({ specifier, name: "", dynamic: true }),
	);
}

export function emitComputedImport(
	builder: SsaBuilder,
	placement: ModulePlacement,
	op: number,
	source: number,
	options: number | undefined,
	position: number,
): number {
	const phase = op === HirOp.SourceImport ? 1 : op === HirOp.DeferImport ? 2 : 0;
	if (!placement.runtimeImports && options === undefined && op === HirOp.DynamicImport)
		return emitRuntime(builder, "importRegisteredModule", position, [
			source,
			emitString(builder, placement.source, position),
		]);
	return emitRuntime(builder, "importModuleRequest", position, [
		source,
		options ?? builder.emit(Op.Undefined, position),
		placement.runtimeImports
			? builder.emit(Op.Undefined, position)
			: emitString(builder, placement.source, position),
		builder.number(phase, position),
	]);
}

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
import { emitString } from "./emit.ts";
import type { ScriptPlacement } from "./entries-script.ts";
import { HirOp } from "./hir.ts";
import type { BodyReader } from "./hir.ts";
import type { ModuleEmbeds } from "./module-embed.ts";
import type { ModuleEnum } from "./module-enums.ts";
import type { ModuleRequireSite, ModuleRequires } from "./module-require.ts";
import { seekConsumer } from "./outer-uses.ts";
import { Rejection } from "./rejection.ts";

export interface ModulePlacement {
	readonly source: string;
	readonly entry: boolean;
	readonly runtimeImports: boolean;
	readonly templates?: ReadonlyMap<number, ModuleCell>;
	readonly meta?: ModuleCell;
	readonly generated?: GeneratedModule;
	readonly requestLiterals?: ReadonlyMap<number, string>;
	readonly requireSites?: ModuleRequires;
	readonly validateJson?: (text: string) => void;
	readonly embeds?: {
		readonly reads: ModuleEmbeds["reads"];
		readonly target: (name: string) => ModuleTarget;
	};
}

export interface RequireRead {
	readonly end: number;
	readonly slot: number;
	readonly method: boolean;
}

export interface RequireProjection {
	readonly reads: ReadonlyMap<number, RequireRead>;
	readonly calls: ReadonlyMap<number, number>;
}

export function planRequireProjection(
	reader: BodyReader,
	sites: ReadonlyMap<number, ModuleRequireSite>,
	origin: number,
): RequireProjection {
	const reads = new Map<number, RequireRead>();
	const calls = new Map<number, number>();
	const restore = reader.pc;
	for (const [member, { require: slot, receiver, key }] of sites) {
		reader.seek(receiver);
		const start = origin + reader.position;
		if (slot === undefined)
			throw new Rejection(
				"unsupported",
				"A module.require read without a wrapper require capture",
				start,
				start,
			);
		if (
			member !== receiver + (key === undefined ? 1 : 2) ||
			(key !== undefined && key !== receiver + 1)
		)
			throw new Rejection("unsupported", "An indirect module.require read", start, start);
		reader.seek(member);
		const memberOp = reader.op;
		const method = memberOp === HirOp.PeekNamed || memberOp === HirOp.ElementMethod;
		if (method) {
			const count = seekConsumer(reader);
			if (
				(reader.op !== HirOp.CallMethod || count !== reader.operand) &&
				reader.op !== HirOp.SpreadMethod
			)
				throw new Rejection(
					"unsupported",
					"An optional module.require call",
					start,
					start,
				);
			const call = reader.pc;
			reader.seek(receiver);
			calls.set(call, reader.position);
		}
		reads.set(receiver, { end: member, slot, method });
	}
	reader.seek(restore);
	return { reads, calls };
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
	/** Slots projected by module scope instead of the function's local storage. */
	readonly targets: ReadonlyMap<number, ModuleTarget>;
	readonly cells: ReadonlyMap<number, ModuleCell>;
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

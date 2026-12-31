import { closedCommonJSGraph } from "./closed-commonjs-graph.ts";
import type { PreparedGraph } from "./closed-commonjs-graph.ts";
import { readCopyBody } from "./copies.ts";
import type { ResolvedCall } from "./facts.ts";
import { COMMONJS_WRAPPER, CommonJSParameter } from "./graph.ts";
import { prepareDescriptorCalls } from "./initializers/descriptor-call.ts";
import { prepareDescriptorLoops } from "./initializers/descriptor-loop.ts";
import { preparePartialModule } from "./initializers/partial-module.ts";
import { familyIr, Op, recounted } from "./ir.ts";
import type { CalleeRef, FamilyIr } from "./ir.ts";
import { runtime } from "./runtime-operations.ts";

const MATERIALIZE = runtime("materializeModuleData");

/** The whole body may be replaced when its only effect is publishing an image root. */
export function preparedCommonJS(
	ir: FamilyIr,
	symbol: string,
	closureSymbol: (name: string) => string,
	symbolOf: (callee: CalleeRef) => string,
	targets: ReadonlyArray<ResolvedCall>,
	callbacks: ReadonlyArray<readonly [string, FamilyIr]> = [],
): { readonly ir: FamilyIr; readonly image: PreparedGraph } | undefined {
	if (ir.name !== COMMONJS_WRAPPER)
		return (
			prepareDescriptorCalls(ir, symbol, closureSymbol, callbacks) ??
			prepareDescriptorLoops(ir, symbol, closureSymbol)
		);
	const whole = ir.blocks === 1 ? preparedMaterialization(ir, symbol) : undefined;
	if (whole !== undefined) return whole;
	const bodies = new Map<string, FamilyIr | undefined>(callbacks);
	const graph = closedCommonJSGraph(
		ir,
		closureSymbol,
		(target) => {
			if (!bodies.has(target)) {
				const offer = targets
					.flatMap(({ targets }) => targets)
					.find(({ symbol, copy }) => symbol === target && copy !== undefined)?.copy;
				bodies.set(target, offer === undefined ? undefined : readCopyBody(offer));
			}
			return bodies.get(target);
		},
		symbolOf,
	);
	return graph === undefined
		? (prepareDescriptorCalls(ir, symbol, closureSymbol, callbacks) ??
				prepareDescriptorLoops(ir, symbol, closureSymbol) ??
				preparePartialModule(ir, symbol, closureSymbol))
		: {
				ir:
					graph.kind === "exports" ? ir : preparedFallback(ir, symbol, graph.publication),
				image: graph,
			};
}

function preparedMaterialization(ir: FamilyIr, symbol: string) {
	let root = -1;
	let source = -1;
	let published = false;
	for (let index = 0; index < ir.length; index++) {
		const a = ir.a[index]!;
		const b = ir.b[index]!;
		const c = ir.c[index]!;
		switch (ir.op[index]) {
			case Op.Param:
			case Op.String:
			case Op.Undefined:
				break;
			case Op.Runtime: {
				if (a !== MATERIALIZE || c !== 1 || root !== -1) return undefined;
				source = ir.operands[b]!;
				if (ir.op[source] !== Op.String) return undefined;
				root = index;
				break;
			}
			case Op.SetNamed:
			case Op.SetNamedSloppy:
				if (
					root < 0 ||
					published ||
					c !== root ||
					ir.op[a] !== Op.Param ||
					ir.a[a] !== CommonJSParameter.module ||
					ir.names[b] !== "exports"
				)
					return undefined;
				published = true;
				break;
			case Op.Return:
				return published && ir.op[a] === Op.Undefined && c === 0
					? attachImage(ir, symbol, source)
					: undefined;
			default:
				return undefined;
		}
	}
	return undefined;
}

function attachImage(ir: FamilyIr, symbol: string, source: number) {
	const op = ir.op.slice();
	const a = ir.a.slice();
	const names = ir.names.slice();
	const name = a[source]!;
	const data = names[name]!;
	// Bypassing the wrapper is conditional. The original assignment still has
	// to run on a miss, using the same bytes from its own definition.
	names[name] = "";
	op[source] = Op.FunctionValue;
	a[source] = ir.callees.length;
	const callees: FamilyIr["callees"] = [...ir.callees, { kind: "symbol", symbol }];
	const fallback = familyIr(
		ir,
		{ ...ir, op, a, names, callees },
		recounted(ir, op, a, [source]),
	);
	return { ir: fallback, image: { data, references: [] } };
}

function preparedFallback(ir: FamilyIr, symbol: string, publication: number): FamilyIr {
	const store = ir.op[publication]!;
	const site = ir.position[publication]!;
	return familyIr(
		{ ...ir, contextKinds: undefined },
		{
			length: 6,
			blocks: 1,
			blockStart: Int32Array.of(0, 6),
			op: Uint8Array.of(
				Op.Param,
				Op.FunctionValue,
				Op.Runtime,
				store,
				Op.Undefined,
				Op.Return,
			),
			a: Int32Array.of(CommonJSParameter.module, 0, MATERIALIZE, 0, 0, 4),
			b: Int32Array.of(0, 0, 0, 0, 0, 1),
			c: Int32Array.of(0, 0, 1, 2, 0, 0),
			position: Int32Array.of(site, site, site, site, site, site),
			operands: Int32Array.of(1),
			constants: new Float64Array(),
			bindings: [],
			callees: [{ kind: "symbol", symbol }],
			closures: [],
			vectors: [],
			constantRefs: [],
			names: ["exports"],
			literals: [],
		},
	);
}

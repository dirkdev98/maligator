import { POSITION_LIMIT, PositionName } from "./abi.ts";
import type { SourceOrigin } from "./abi.ts";
import { OptionalRevisits } from "./analysis.ts";
import type { FamilySummary, ImportRecord, UseAt } from "./analyzed-module.ts";
import { inlineCallbacks } from "./callback-loops.ts";
import type { CallbackPositions } from "./callback-loops.ts";
import { describeCalls } from "./calls.ts";
import type { CallSites, DeclaredFamily, FamilyCalls } from "./calls.ts";
import { layOutVectors, shareVectors } from "./capture-vectors.ts";
import { growthLimit } from "./code-size.ts";
import type { Growth } from "./code-size.ts";
import { copyableBody } from "./copies.ts";
import { COMMONJS_WRAPPER, ENTRY_LAUNCHER, familySymbol, MODULE_BODY } from "./graph.ts";
import type { ModuleRole } from "./graph.ts";
import {
	canonicalBytes,
	GlobalRead,
	isDeclaredCell,
	mayThrow,
	namedKind,
	Op,
	positionRow,
	sourceOffsetOf,
} from "./ir.ts";
import type { FamilyIr, PositionTable } from "./ir.ts";
import { languageMembers } from "./language-members.ts";
import type { LimitsProfile } from "./limits.ts";
import { GLOBAL_OBJECT } from "./member-installers.ts";
import {
	canonicalHostSpecifier,
	HOST_IMPORTS,
	hostImportKey,
	hostImportSlot,
	NODE_HOST_NAMESPACE,
} from "./node-host.ts";
import { optimize } from "./optimize.ts";
import { RUNTIME } from "./runtime-operations.ts";
import { describeFlow, positionOf } from "./value-flow.ts";
import type { DescribedFlow, NamedUse, ValueFlow } from "./value-flow.ts";
import { verifySsa } from "./verify-ssa.ts";

export interface LoweredFamily {
	readonly ir: FamilyIr;
	readonly owner: string | null;
	readonly exported: boolean;
	/** Initializer flags for half-open source ranges, with the last matching range winning. */
	readonly initializers: ReadonlyArray<{ start: number; end: number; kind: number }>;
}

/** All families lowered together, with the source coordinates and identity of their declaration. */
export interface LoweredDeclaration {
	/** The root family from which surviving closures are reached. */
	readonly name: string;
	readonly identity: string;
	readonly origin: SourceOrigin;
	/** The half-open range of the declaration in module UTF-16 offsets. */
	readonly start: number;
	readonly end: number;
	readonly families: ReadonlyMap<string, LoweredFamily>;
	/** V8 diagnostic spellings by `PositionName` and source offset, undefined when ambiguous. */
	readonly names: Readonly<Record<PositionKind, ReadonlyMap<number, string | undefined>>>;
}

type PositionKind = (typeof PositionName)[keyof typeof PositionName];

export interface OptimizeDeclarationInputs {
	readonly id: string;
	readonly role: ModuleRole;
	readonly lineStarts: Int32Array;
	readonly limits: LimitsProfile;
	readonly runtimeSource: boolean;
	readonly loaded: boolean;
	readonly mutablePrimordials: boolean;
	readonly digest: ((bytes: Uint8Array) => string) | undefined;
	readonly hostInitializers: ReadonlySet<string>;
	readonly imports: ReadonlyArray<Pick<ImportRecord, "require">>;
	readonly lateTables: ReadonlySet<string>;
	readonly optionalInitializer: boolean;
	readonly initializesImports: boolean;
	readonly moduleCells: number;
}

/** A family summary before the outline places it in the file. */
export type LoweredSummary = Omit<FamilySummary, "origin">;

const NO_CALLS: ReturnType<typeof describeCalls> = new Map();
const NO_FLOW: DescribedFlow = { flow: undefined, global: [], intl: [], methods: [] };
const POSITION_KINDS = Object.values(PositionName);

/**
 * Verifies, optimizes and describes the families of a declaration. Capture vectors
 * keep the bindings that surviving closures read. Call descriptions can be skipped
 * when compiling a runtime batch with no functions.
 */
export function optimizeDeclaration(
	unit: LoweredDeclaration,
	inputs: OptimizeDeclarationInputs,
	describesCalls: boolean,
	lap?: (stage: string) => void,
): {
	summaries: Array<LoweredSummary>;
	lowered: Map<string, FamilyIr>;
	positions: Map<string, PositionTable>;
	callSites: Map<string, CallSites>;
	revisits: Map<string, number>;
	growth: Map<string, Growth>;
} {
	const { id, role, limits, lineStarts, runtimeSource, mutablePrimordials } = inputs;
	const optimized = new Map<string, FamilyIr>();
	const optional = new Map<string, OptionalRevisits>();
	const growth = new Map<string, Growth>();
	for (const [name, { ir }] of unit.families) {
		lap?.("optimize");
		verifySsa(ir);
		lap?.("verify");
		const revisits = OptionalRevisits.of(ir, limits);
		optional.set(name, revisits);
		growth.set(name, growthLimit(ir, limits));
		const result = shareVectors(optimize(ir, { revisits }));
		lap?.("optimize");
		if (result !== ir) {
			verifySsa(result);
			lap?.("verify");
		}
		optimized.set(name, result);
	}
	const created = new Set<string>();
	const reachable = [unit.name];
	for (const family of reachable) {
		const ir = optimized.get(family)!;
		for (let index = 0; index < ir.length; index++) {
			if (ir.op[index] !== Op.Closure) continue;
			const child = ir.closures[ir.a[index]!]!;
			if (created.has(child)) continue;
			created.add(child);
			reachable.push(child);
		}
	}

	// A closure comes after the function that makes it, and may itself take the body of a
	// callback before it goes into that function.
	const callbacks = new Map<string, CallbackPositions>();
	for (const name of [...reachable].reverse()) {
		const inlined = inlineCallbacks(
			optimized.get(name)!,
			(family) => {
				const ir = optimized.get(family);
				return ir && { ir, callbacks: callbacks.get(family) ?? new Map() };
			},
			{
				callback: limits.callback,
				// A function that runs a callback itself has the loop of the method.
				growth: growthLimit(unit.families.get(name)!.ir, limits, true),
				revisits: optional.get(name)!,
			},
		);
		if (inlined === undefined) continue;
		callbacks.set(name, inlined.callbacks);
		growth.set(name, inlined.growth);
		lap?.("optimize");
		verifySsa(inlined.ir);
		lap?.("verify");
		optimized.set(name, inlined.ir);
	}
	for (const name of reachable) layOutVectors(name, optimized);
	lap?.("optimize");

	const kept = new Map<string, DeclaredFamily>();
	for (const [name, { owner }] of unit.families) {
		const ir = optimized.get(name)!;
		if (ir.kind === "closure" && !created.has(name)) continue;
		kept.set(name, { ir, owner, revisits: optional.get(name)! });
	}
	const described = describesCalls ? describeCalls(kept) : NO_CALLS;
	const place = (position: number) =>
		relativePosition(lineStarts, unit.origin, sourceOffsetOf(position));
	// What a program does with the global object and `Intl` selects its installers. A
	// running program has them already.
	const objects = runtimeSource ? NO_FLOW : describeFlow(kept, place, mutablePrimordials);
	const [standing] = kept.keys();

	const summaries: Array<LoweredSummary> = [];
	const positions = new Map<string, PositionTable>();
	const callSites = new Map<string, CallSites>();
	for (const [name, { initializers, owner, exported }] of unit.families) {
		const ir = optimized.get(name)!;
		if (!kept.has(name)) {
			// Optimization removed every creation site, so the family has nothing to emit.
			optimized.delete(name);
			continue;
		}
		const table = positionTable(ir, unit, initializers, inputs, callbacks.get(name));
		positions.set(name, table);
		const calls = described.get(name);
		if (calls !== undefined) callSites.set(name, calls.sites);
		const copy = copyableBody(
			ir,
			table,
			(family) => familySymbol(id, role, family),
			limits.copy,
		);
		summaries.push(
			summarize(
				ir,
				exported,
				owner,
				unit.identity,
				table,
				copy === undefined ? calls?.calls : { ...calls?.calls, copy },
				calls?.sites ?? [],
				{ revisits: optional.get(name)!.left, growth: growth.get(name)! },
				{
					global: objects.global.filter(({ family }) => family === name),
					intl: objects.intl.filter(({ family }) => family === name),
					methods: objects.methods.filter(({ family }) => family === name),
					place,
					flow: name === standing ? objects.flow : undefined,
				},
				inputs,
			),
		);
	}
	return {
		summaries,
		lowered: optimized,
		positions,
		callSites,
		revisits: new Map([...kept].map(([name, { revisits }]) => [name, revisits.left])),
		growth,
	};
}

let positionBuffer = new Int32Array(1024);

/** Room for `length` positions, until the next call. */
function positionsOf(length: number): Int32Array {
	if (length > positionBuffer.length) positionBuffer = new Int32Array(length * 2);
	return positionBuffer;
}

/**
 * The positions a family's code can report: where each operation that may throw
 * sits in its declaration. A position beyond what a table row holds is left out,
 * so the code reports none there.
 */
function positionTable(
	ir: FamilyIr,
	unit: LoweredDeclaration,
	initializers: LoweredFamily["initializers"],
	{ id, role, lineStarts }: OptimizeDeclarationInputs,
	callbacks: CallbackPositions | undefined,
): PositionTable {
	const offsets = positionsOf(ir.length + 1);
	let count = 0;
	let isSorted = true;
	const named: Array<Set<number> | undefined> = [];
	if (ir.entry >= unit.start && ir.entry < unit.end) offsets[count++] = ir.entry;
	for (let index = 0; index < ir.length; index++) {
		const offset = ir.position[index]!;
		const source = sourceOffsetOf(offset);
		if (mayThrow(ir.op[index]!) && source >= unit.start && source < unit.end) {
			if (count > 0 && offset < offsets[count - 1]!) isSorted = false;
			offsets[count++] = offset;
		}
		const kind = namedKind(ir, index);
		if (kind !== undefined) (named[kind] ??= new Set()).add(offset);
	}
	const kept: Array<number> = [];
	const rows: Array<number> = [];
	const names: Array<PositionTable["names"][number]> = [];
	const copied: Array<{ symbol: string; call: number }> = [];
	if (!isSorted) offsets.subarray(0, count).sort();
	let previous = -1;
	// The next position is mostly on the line of the one before.
	let at = 0;
	let lineStart = 0;
	let lineEnd = 0;
	for (let entry = 0; entry < count; entry++) {
		const position = offsets[entry]!;
		if (position === previous) continue;
		previous = position;
		const offset = sourceOffsetOf(position);
		if (offset < lineStart || offset >= lineEnd) {
			const located = locate(lineStarts, offset);
			at = located.line;
			lineStart = offset - located.column;
			lineEnd = lineStarts[at] ?? Infinity;
		}
		const line = at - unit.origin.line;
		const column = relativeColumn(unit.origin, line, offset - lineStart);
		if (line > POSITION_LIMIT || column > POSITION_LIMIT) continue;
		const initializer = initializers.findLast(
			({ start, end }) => offset >= start && offset < end,
		);
		const callback = callbacks?.get(position);
		// The runtime looks up what a callback calls in the callback's own table.
		if (callback === undefined) {
			for (const kind of POSITION_KINDS) {
				const text = named[kind]?.has(position)
					? unit.names[kind].get(offset)
					: undefined;
				if (text !== undefined) names.push({ row: kept.length, kind, text });
			}
		} else
			copied.push({
				symbol: familySymbol(id, role, callback.family),
				call: callback.call,
			});
		kept.push(position);
		rows.push(line, column | (initializer?.kind ?? 0));
	}
	const table = { offsets: new Int32Array(kept), rows: new Int32Array(rows), names };
	if (copied.length === 0) return table;
	return {
		...table,
		copied: copied.map(({ symbol, call }) => ({
			symbol,
			caller: positionRow(table, call) + 1,
			constructs: false,
		})),
	};
}

function summarize(
	ir: FamilyIr,
	exported: boolean,
	owner: string | null,
	declaration: string,
	positions: PositionTable,
	calls: FamilyCalls | undefined,
	callSites: CallSites,
	left: OptionalWork,
	objects: ObjectUses,
	{
		id,
		role,
		runtimeSource,
		loaded,
		digest,
		hostInitializers,
		imports,
		lateTables,
		optionalInitializer,
		initializesImports,
		moduleCells,
	}: OptimizeDeclarationInputs,
): LoweredSummary {
	const consumes: Array<{ specifier: string; imported: string }> = [];
	const reads: Array<FamilySummary["reads"][number]> = [];
	const closures: Array<string> = [];
	let importMeta = false;
	let createdRequires = false;
	const globals = new Map<string, { optional: boolean; at?: UseAt }>();
	const useGlobal = (
		name: string,
		optional: boolean,
		index = ir.length,
		why?: string,
	) => {
		const known = globals.get(name);
		if (known === undefined) globals.set(name, { optional, ...useAt(index, why) });
		else known.optional &&= optional;
	};
	const useAt = (index: number, why?: string): { at?: UseAt } => {
		if (index >= ir.length) return {};
		const position = positionOf(ir, index);
		if (position < 0) return {};
		const at = objects.place(position);
		return { at: why === undefined ? at : [...at, why] };
	};
	const seen = new Set<string>();
	if (ir.name === MODULE_BODY)
		for (const specifier of hostInitializers)
			useGlobal(
				hostImportKey(
					specifier,
					specifier.startsWith("maligator:") ? NODE_HOST_NAMESPACE : "default",
				),
				false,
			);
	if (ir.name === COMMONJS_WRAPPER) {
		for (const { require } of imports) {
			if (require === undefined) continue;
			const specifier = canonicalHostSpecifier(require);
			if (hostImportSlot(specifier, "default") >= 0)
				useGlobal(hostImportKey(specifier, "default"), false);
		}
	}
	const first = (key: string) => {
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	};
	for (let index = 0; index < ir.length; index++) {
		const op = ir.op[index]!;
		const a = ir.a[index]!;
		if (op === Op.Call) {
			const callee = ir.callees[a]!;
			if (callee.kind === "import" && first(`call ${a}`))
				consumes.push({ specifier: callee.specifier, imported: callee.imported });
		} else if (op === Op.CallValue && ir.op[a] === Op.ConstantRead) {
			const ref = ir.constantRefs[ir.a[a]!]!;
			if (
				ref.specifier !== null &&
				!ref.namespace &&
				!ref.dynamic &&
				first(`call-read ${ir.a[a]}`)
			)
				consumes.push({ specifier: ref.specifier, imported: ref.name });
		} else if (op === Op.ConstantRead && first(`read ${a}`)) {
			const { specifier, name, namespace, deferred, dynamic } = ir.constantRefs[a]!;
			if (dynamic) useGlobal("import.meta", false);
			if (first(JSON.stringify([specifier, name, namespace, deferred, dynamic])))
				reads.push({
					specifier,
					name,
					...(namespace ? { namespace } : {}),
					...(deferred ? { deferred } : {}),
					...(dynamic ? { dynamic } : {}),
				});
		} else if (op === Op.Closure && first(`closure ${a}`)) {
			closures.push(ir.closures[a]!);
		} else if (op === Op.Global) {
			// Uses of the global object itself are followed to its members below.
			if (ir.names[a] !== GLOBAL_OBJECT)
				useGlobal(ir.names[a]!, ir.b[index] === GlobalRead.typeof, index);
		} else if (op === Op.SetGlobal) {
			useGlobal(ir.names[a]!, false, index);
		} else if (op === Op.Runtime && RUNTIME[a]?.name === "attachCreatedRequire") {
			createdRequires = true;
		} else if (op === Op.Runtime && RUNTIME[a]?.name === "importMeta") {
			importMeta = true;
			useGlobal("import.meta", false, index);
		} else if (
			op === Op.Runtime &&
			(RUNTIME[a]?.name === "importRegisteredModule" ||
				RUNTIME[a]?.name === "importModuleRequest")
		) {
			useGlobal("import.meta", false, index);
			// The request finds a built-in only among those the program installs.
			const source = ir.operands[ir.b[index]!]!;
			if (ir.op[source] === Op.String) {
				const specifier = canonicalHostSpecifier(ir.names[ir.a[source]!]!);
				if (hostImportSlot(specifier, NODE_HOST_NAMESPACE) >= 0)
					useGlobal(hostImportKey(specifier, NODE_HOST_NAMESPACE), false, index);
			}
		} else if (op === Op.Runtime && RUNTIME[a]?.name === "jsonModule") {
			useGlobal("JSON", false, index);
		} else if (op === Op.Runtime && RUNTIME[a]?.name === "newDisposeCapability") {
			// Declarations use the stack's GC hooks even without a constructor read.
			useGlobal("DisposableStack", false, index);
		} else if (
			op === Op.Runtime &&
			(RUNTIME[a]?.name === "regexpLiteral" || RUNTIME[a]?.name === "regexpShared")
		) {
			useGlobal("RegExp", false, index);
		} else if (op === Op.MathCall) {
			useGlobal("Math", false, index);
		} else if (op === Op.Runtime && RUNTIME[a]?.name === "bigintLiteral") {
			// The literal needs the BigInt implementation even without a global read.
			useGlobal("BigInt", false, index);
		} else if (op === Op.Runtime && RUNTIME[a]?.name === "assetHandle") {
			useGlobal("maligator:assets", false, index);
		} else if (op === Op.Runtime && RUNTIME[a]?.name === "hostRead") {
			const slot = ir.operands[ir.b[index]!]!;
			const entry = HOST_IMPORTS[ir.constants[ir.a[slot]!]!]!;
			useGlobal(hostImportKey(entry.specifier, entry.imported), false, index);
		}
	}
	// The program may test for any of these before it uses them, so none is required.
	for (const { name, index, why } of objects.global)
		useGlobal(name ?? GLOBAL_OBJECT, true, index, why);
	return {
		name: ir.name,
		...(importMeta ? { importMeta: true as const } : {}),
		// The loader of a file read at run time passes a `require` of its own.
		...(ir.name === COMMONJS_WRAPPER && !loaded ? { requires: true as const } : {}),
		...(createdRequires ? { createdRequires: true as const } : {}),
		symbol: familySymbol(id, role, ir.name),
		kind: ir.kind,
		owner,
		exported,
		params: ir.params,
		...(ir.name === MODULE_BODY && optionalInitializer
			? { optionalInitializer: true }
			: {}),
		...(ir.name === ENTRY_LAUNCHER && initializesImports
			? { initializesImports: true }
			: {}),
		body:
			digest?.(
				codeInputs(
					ir,
					positions,
					callSites,
					left,
					ir.kind === "module" ? moduleCells : 0,
				),
			) ?? "",
		declaration,
		consumes,
		reads,
		...memberReads(ir, lateTables),
		closures,
		globals: [...globals]
			.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
			.map(([name, use]) => ({ name, ...use })),
		languageMembers: runtimeSource
			? []
			: languageMembers(ir, objects).map(({ name, index, why }) => ({
					name,
					...useAt(index, why),
				})),
		...(objects.flow === undefined ? {} : { flow: objects.flow }),
		...(calls === undefined ? {} : { calls }),
		operations: ir.length,
		blocks: ir.blocks,
	};
}
/** `FamilySummary.members` of a body, with `late` the other cells that can hold a constant object. */
function memberReads(
	ir: FamilyIr,
	late: ReadonlySet<string>,
): Pick<FamilySummary, "members"> {
	const found = new Map<
		string,
		{
			readonly specifier: string | null;
			readonly name: string;
			readonly fields: Set<string>;
		}
	>();
	for (let index = 0; index < ir.length; index++) {
		if (ir.op[index] !== Op.GetNamed) continue;
		const object = ir.a[index]!;
		let specifier: string | null = null;
		let name: string;
		if (ir.op[object] === Op.ConstantRead) {
			const ref = ir.constantRefs[ir.a[object]!]!;
			if (ref.specifier === null || ref.namespace || ref.dynamic) continue;
			({ specifier, name } = ref);
		} else if (ir.op[object] === Op.ModuleRead) {
			name = ir.names[ir.b[object]!]!;
			if (!isDeclaredCell(ir.c[object]!) && !late.has(name)) continue;
		} else continue;
		const key = `${specifier ?? ""}\t${name}`;
		let reads = found.get(key);
		if (reads === undefined)
			found.set(key, (reads = { specifier, name, fields: new Set() }));
		reads.fields.add(ir.names[ir.b[index]!]!);
	}
	if (found.size === 0) return {};
	return {
		members: [...found.values()].map(({ specifier, name, fields }) => ({
			specifier,
			name,
			fields: [...fields].sort(),
		})),
	};
}

/** What a declaration does with the global object and `Intl`, as far as one family shows it. */
interface ObjectUses {
	readonly global: ReadonlyArray<NamedUse>;
	readonly intl: ReadonlyArray<NamedUse>;
	readonly methods: ReadonlyArray<NamedUse>;
	readonly flow: ValueFlow | undefined;
	place(offset: number): readonly [line: number, column: number];
}

/** What a family may still spend on optional work once its declaration is optimized. */
interface OptionalWork {
	readonly revisits: number;
	readonly growth: Growth;
}

/**
 * A family's canonical body together with its position table, the row each operation
 * that may throw reports, the operations of each described call, and the optional work it
 * has left, which together decide its code. The calls belong here because another family of
 * the declaration can change which of them ask for the same callee. What is left follows
 * from the family's size before optimization, which the body no longer shows.
 */
function codeInputs(
	ir: FamilyIr,
	table: PositionTable,
	callSites: CallSites,
	{ revisits, growth }: OptionalWork,
	moduleCells: number,
): Uint8Array {
	const { rows, names, copied = [] } = table;
	const words = [moduleCells, revisits, growth.operations, growth.bytes, rows.length];
	for (const row of rows) words.push(row);
	words.push(positionRow(table, ir.entry));
	const reported = words.push(0);
	for (let index = 0; index < ir.length; index++)
		if (mayThrow(ir.op[index]!)) words.push(positionRow(table, ir.position[index]!));
	words[reported - 1] = words.length - reported;
	words.push(callSites.length);
	for (const sites of callSites) {
		words.push(sites.length);
		for (const site of sites) words.push(site);
	}
	const text: Array<string> = [];
	words.push(names.length);
	for (const { row, kind, text: name } of names) {
		words.push(row, kind);
		text.push(name);
	}
	words.push(copied.length);
	for (const { symbol, caller } of copied) {
		words.push(caller);
		text.push(symbol);
	}
	return canonicalBytes(ir, words, text);
}

/**
 * A source offset as a position table row: the lines after `origin`, then the
 * 1-based column, counted from the origin's column on the origin's own line.
 */
export function relativePosition(
	lines: Int32Array,
	origin: SourceOrigin,
	offset: number,
): [number, number] {
	const { line, column } = locate(lines, offset);
	const delta = line - origin.line;
	return [delta, relativeColumn(origin, delta, column)];
}

/** The column of `relativePosition`, for a 0-based one that is `delta` lines after the origin. */
function relativeColumn(origin: SourceOrigin, delta: number, column: number): number {
	return (delta === 0 ? column - origin.column : column) + 1;
}

/** The 1-based line and 0-based UTF-16 column of a source offset. */
export function locate(starts: Int32Array, offset: number): SourceOrigin {
	let low = 0;
	let high = starts.length;
	while (high - low > 1) {
		const middle = (low + high) >>> 1;
		if (starts[middle]! <= offset) low = middle;
		else high = middle;
	}
	return { line: low + 1, column: offset - starts[low]! };
}

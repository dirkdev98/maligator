import { FamilyAnalysis } from "./analysis.ts";
import type { OptionalRevisits } from "./analysis.ts";
import { directRequires } from "./commonjs-initialization.ts";
import type { DirectRequires } from "./commonjs-initialization.ts";
import { linkAsks, linkedBody } from "./copies.ts";
import type { CopyableBody } from "./copies.ts";
import { effectsOf } from "./effects.ts";
import { byName } from "./exports.ts";
import { decodeConstant } from "./facts.ts";
import type {
	FamilyInputs,
	ModuleGraphEntry,
	NamespaceMemberInput,
	ObjectInput,
	CallTarget,
	ResolvedCall,
} from "./facts.ts";
import { makeConstant } from "./folding.ts";
import type { ConstantValue } from "./folding.ts";
import {
	CommonJSParameter,
	COMMONJS_EXPORT_GUARD,
	COMMONJS_WRAPPER,
	isLibraryModule,
	MODULE_BODY,
	scriptFile,
} from "./graph.ts";
import {
	forEachValueOperand,
	isComparison,
	mayThrow,
	moduleCell,
	NO_SOURCE,
	Op,
	symbolCallee,
	toGraph,
} from "./ir.ts";
import type { FamilyIr, Graph } from "./ir.ts";
import { ModuleData } from "./module-data.ts";
import { optimizeAnalyzed } from "./optimize.ts";
import { moduleFile, sourceFile } from "./request-names.ts";
import { Effect, runtime } from "./runtime-operations.ts";
import type { RuntimeName } from "./runtime-operations.ts";
import { Type } from "./value-types.ts";

/** What a read of a module's name is called. A name of the module itself has no specifier. */
export function readName(specifier: string | null, name: string): string {
	return specifier === null ? name : `${specifier}\0${name}`;
}

export const constantNamed = byName(
	(constants: FamilyInputs["constants"]) => constants,
	({ specifier, name }) => readName(specifier, name),
);
export const callNamed = byName(
	(calls: FamilyInputs["calls"]) => calls,
	({ specifier, imported }) => readName(specifier, imported),
);
const moduleReadNamed = byName(
	(reads: NonNullable<FamilyInputs["moduleReads"]>) => reads,
	({ specifier, name }) => readName(specifier, name),
);
const objectNamed = byName(
	(objects: NonNullable<FamilyInputs["objects"]>) => objects,
	({ specifier, name }) => readName(specifier, name),
);
const namespaceMemberNamed = byName(
	(members: ReadonlyArray<NamespaceMemberInput>) => members,
	({ name }) => name,
);
const propertyNamed = byName(
	({ fields }: ObjectInput) => fields,
	([name]) => name,
);
const hostReadNamed = byName(
	(reads: NonNullable<FamilyInputs["hostReads"]>) => reads,
	({ specifier, name }) => readName(specifier, name),
);

const IMPORT_META = runtime("importMeta");
const ATTACH_CREATED_REQUIRE = runtime("attachCreatedRequire");

/** Whether a plan reads another module's facts, or evaluates other modules first. */
function resolvesReads(inputs: FamilyInputs): boolean {
	return (
		inputs.calls.length > 0 ||
		!!inputs.objects?.length ||
		!!inputs.moduleReads?.length ||
		!!inputs.namespaceReads?.length ||
		!!inputs.hostReads?.length ||
		!!inputs.namespaces?.length ||
		!!inputs.dynamicImports?.length ||
		inputs.importMeta !== undefined ||
		!!inputs.trackedEvaluation?.length ||
		inputs.requires !== undefined ||
		inputs.commonJSVerification !== undefined ||
		inputs.requiredMembers !== undefined ||
		!!inputs.initializers?.length ||
		inputs.moduleGraph !== undefined
	);
}

/** Resolves reads and inserts the dependency bodies ahead of the entry's own evaluation. */
export function linkInputs(
	ir: FamilyIr,
	inputs: FamilyInputs,
	revisits: OptionalRevisits,
	source = ir,
): FamilyIr {
	if (!resolvesReads(inputs)) return ir;
	const analysis = FamilyAnalysis.begin(ir, "optimize", revisits);
	const graph = toGraph(ir);
	new InputReads(
		graph,
		inputs,
		"local",
		directRequires(analysis, inputs.requires),
	).resolve();
	if (inputs.commonJSVerification !== undefined)
		prepareCommonJSExports(graph, inputs.commonJSVerification);
	if (inputs.requiredMembers !== undefined)
		linkCommonJSReads(graph, source, inputs.requiredMembers);
	if (
		inputs.initializers?.length ||
		inputs.namespaces?.length ||
		inputs.trackedEvaluation?.length
	)
		prepareModules(graph, inputs);
	const linked = analysis.layOut(graph);
	return optimizeAnalyzed(analysis.replace(linked), { revisits });
}

/**
 * What came of an offered body with some inputs, by its column of operations. Resolving a
 * call puts the inputs next to that column, so each caller of a function finds it here.
 */
const linkedBodies = new WeakMap<CopyableBody["op"], Map<string, CopyableBody>>();

/** Whether a body still has to get what it reads of modules, or which functions it calls. */
function readsModules(copy: CopyableBody | undefined): boolean {
	return (
		copy?.inputs !== undefined && (copy.refs ?? copy.members ?? copy.asks) !== undefined
	);
}

/**
 * Puts in place what the bodies that a family may copy read of their own modules, so that
 * whoever chooses among them knows how much code each comes down to.
 */
export function linkCopies(
	calls: ReadonlyArray<ResolvedCall>,
): ReadonlyArray<ResolvedCall> {
	const link = (target: CallTarget): CallTarget => {
		const { copy } = target;
		if (copy === undefined || !readsModules(copy)) return target;
		const linked = linkedBodies.get(copy.op) ?? new Map<string, CopyableBody>();
		linkedBodies.set(copy.op, linked);
		const key = JSON.stringify(copy.inputs);
		let body = linked.get(key);
		if (body === undefined) {
			const inputs = { calls: [], constants: [], ...copy.inputs };
			body = linkedBody(copy, (graph) => {
				linkAsks(graph, copy.asks ?? [], inputs.targets ?? []);
				new InputReads(graph, inputs, "symbol").resolve();
				for (const [index, op] of graph.op.entries()) {
					if (op !== Op.ConstantRead) continue;
					const { specifier, name } = graph.constantRefs[graph.a[index]!]!;
					const constant = constantNamed(inputs.constants, readName(specifier, name));
					makeConstant(graph, index, decodeConstant(constant!.value));
				}
			});
			linked.set(key, body);
		}
		return { ...target, copy: body };
	};
	const isUnlinked = ({ copy }: CallTarget) => readsModules(copy);
	return calls.map((call) => {
		const { targets, made = [] } = call;
		if (!targets.some(isUnlinked) && !made.some(([, target]) => isUnlinked(target)))
			return call;
		return {
			...call,
			targets: targets.map(link),
			...(made.length === 0
				? {}
				: { made: made.map(([family, target]) => [family, link(target)] as const) }),
		};
	});
}

/** Adds operations at one position to the end of a block's body. */
class Appender {
	readonly #graph: Graph;
	readonly #body: Array<number>;
	readonly #position: number;

	constructor(graph: Graph, body: Array<number>, position: number) {
		this.#graph = graph;
		this.#body = body;
		this.#position = position;
	}

	add(op: number, a = 0, b = 0, c = 0): number {
		const graph = this.#graph;
		graph.a.push(a);
		graph.b.push(b);
		graph.c.push(c);
		graph.position.push(this.#position);
		const index = graph.op.push(op) - 1;
		this.#body.push(index);
		return index;
	}

	/** A text, or `undefined` without one. */
	text(text: string | undefined): number {
		return text === undefined
			? this.add(Op.Undefined)
			: this.add(Op.String, this.#graph.names.push(text) - 1);
	}

	number(constant: number): number {
		return this.add(Op.Number, this.#graph.constants.push(constant) - 1);
	}

	constant(constant: ConstantValue): number {
		if (typeof constant === "string") return this.text(constant);
		if (typeof constant === "number") return this.number(constant);
		if (typeof constant === "boolean") return this.add(Op.Boolean, Number(constant));
		return this.add(constant === null ? Op.Null : Op.Undefined);
	}

	/** The function of a symbol, or `undefined` without one. */
	fn(symbol: string | undefined): number {
		return symbol === undefined
			? this.add(Op.Undefined)
			: this.add(Op.FunctionValue, this.#symbol(symbol));
	}

	call(symbol: string): number {
		return this.add(Op.Call, this.#symbol(symbol));
	}

	array(values: ReadonlyArray<number>): number {
		return this.add(Op.Array, 0, listOperands(this.#graph, values), values.length);
	}

	runtime(name: RuntimeName, operands: ReadonlyArray<number>): number {
		const first = listOperands(this.#graph, operands);
		return this.add(Op.Runtime, runtime(name), first, operands.length);
	}

	namespace(module: string, deferred?: boolean): number {
		return this.runtime(deferred ? "deferredNamespace" : "moduleNamespace", [
			this.text(moduleFile(module)),
		]);
	}

	#symbol(symbol: string): number {
		return this.#graph.callees.push({ kind: "symbol", symbol }) - 1;
	}
}

/** Prepares validation only on a normal exit, after the wrapper's finally blocks. */
function prepareCommonJSExports(
	graph: Graph,
	verification: NonNullable<FamilyInputs["commonJSVerification"]>,
): void {
	const data = new ModuleData();
	data.array(verification.entries.length * 2);
	for (const [name, prediction] of verification.entries) {
		data.primitive(name);
		if (prediction.kind === "constant") data.primitive(decodeConstant(prediction.value));
		else {
			data.array(prediction.fields.length * 2);
			for (const [field, value] of prediction.fields) {
				data.primitive(field);
				data.primitive(decodeConstant(value));
			}
		}
	}
	const text = data.finish(Infinity)!;
	const entry: Array<number> = [];
	const at = new Appender(graph, entry, NO_SOURCE);
	const module = at.add(Op.Param, CommonJSParameter.module);
	graph.blocks[0]!.unshift(...entry);
	for (const block of graph.blocks) {
		const last = block.at(-1)!;
		if (graph.op[last] !== Op.Return) continue;
		block.pop();
		const before = new Appender(graph, block, NO_SOURCE);
		before.runtime("prepareCommonJSExports", [
			before.fn(verification.wrapper),
			module,
			before.fn(verification.body),
			before.number(verification.guard),
			before.text(text),
		]);
		block.push(last);
	}
}

function linkCommonJSReads(
	graph: Graph,
	source: FamilyIr,
	members: NonNullable<FamilyInputs["requiredMembers"]>,
): void {
	const sites = new Map<number, Array<(typeof members)[number]>>();
	for (const member of members) {
		if (source.op[member.site] !== Op.GetNamed) continue;
		const name = source.names[source.b[member.site]!]!;
		if (name !== member.name) continue;
		const position = source.position[member.site]!;
		const at = sites.get(position);
		if (at === undefined) sites.set(position, [member]);
		else at.push(member);
	}
	const uses = new Uint32Array(graph.op.length);
	for (const block of graph.blocks)
		for (const index of block)
			forEachValueOperand(graph, index, (value) => uses[value]!++);
	const unknown = { isPrimitive: () => false, mayBeString: () => true };
	const originalBlocks = graph.blocks.length;
	for (let block = 0; block < originalBlocks; block++) {
		const operations = graph.blocks[block]!;
		if (graph.op[operations.at(-1)!] === Op.Check) continue;
		// Parameters must stay in the block that receives the incoming arguments.
		const first = operations.findLastIndex((index) => graph.op[index] === Op.Param) + 1;
		let current = block;
		let start = 0;
		let proof:
			| { readonly receiver: number; readonly body: string; readonly same: number }
			| undefined;
		for (let at = first; at < operations.length - 1; at++) {
			const index = operations[at]!;
			if (graph.op[index] !== Op.GetNamed) {
				if (
					proof !== undefined &&
					(effectsOf(graph, index, unknown) & (Effect.writes | Effect.reenters)) !== 0
				)
					proof = undefined;
				continue;
			}
			const name = graph.names[graph.b[index]!]!;
			const nested = operations[at + 1]!;
			const nestedEntry =
				uses[index] === 1 && graph.op[nested] === Op.GetNamed && graph.a[nested] === index
					? sites
							.get(graph.position[nested]!)
							?.find(
								(entry) =>
									entry.name === graph.names[graph.b[nested]!]! &&
									entry.outer?.name === name,
							)
					: undefined;
			const entry =
				nestedEntry ??
				sites
					.get(graph.position[index]!)
					?.find((entry) => entry.name === name && entry.outer === undefined);
			if (entry === undefined) {
				proof = undefined;
				continue;
			}
			const head =
				current === block
					? operations.slice(start, at)
					: graph.blocks[current]!.concat(operations.slice(start, at));
			const slow: Array<number> = [];
			const fast: Array<number> = [];
			const hit = graph.blocks.push(fast) - 1;
			const miss = graph.blocks.push(slow) - 1;
			const join = graph.blocks.push([]) - 1;
			graph.edges.push([], [], []);
			graph.blocks[current] = head;
			const before = new Appender(graph, head, graph.position[index]!);
			const read = new Appender(graph, fast, graph.position[index]!);
			const ordinary = new Appender(graph, slow, graph.position[index]!);
			const callee = symbolCallee(graph, entry.body);
			const receiver = graph.a[index]!;
			if (proof?.receiver !== receiver || proof.body !== entry.body) {
				const guard = before.add(
					Op.ModuleRead,
					callee,
					graph.names.push(COMMONJS_EXPORT_GUARD) - 1,
					// Naming the guard an object makes the comparison one of words. What it holds
					// without one is no value that a program can have.
					moduleCell(entry.guard, { hoisted: true, filled: true, kinds: Type.object }),
				);
				proof = {
					receiver,
					body: entry.body,
					same: before.add(Op.StrictEq, receiver, guard),
				};
			}
			before.add(Op.Branch, proof.same, hit, miss);
			const old = ordinary.add(Op.GetNamed, receiver, graph.b[index], graph.c[index]);
			let selected: number;
			let fallback = old;
			if (entry.outer !== undefined && entry.prediction.kind === "object") {
				fallback = new Appender(graph, slow, graph.position[nested]!).add(
					Op.GetNamed,
					old,
					graph.b[nested],
					graph.c[nested],
				);
				selected = read.constant(
					decodeConstant(entry.prediction.fields.find(([key]) => key === entry.name)![1]),
				);
				at++;
			} else if (entry.prediction.kind === "constant") {
				selected = read.constant(decodeConstant(entry.prediction.value));
			} else throw new Error("Missing CommonJS field for literal prediction");

			// A literal read that feeds an adjacent comparison can give the
			// comparison its constant on a hit, without a phi hiding it from folding.
			const readValue = operations[at]!;
			const comparison = operations[at + 1]!;
			const compareOp = graph.op[comparison]!;
			if (
				uses[readValue] === 1 &&
				isComparison(compareOp) &&
				(graph.a[comparison] === readValue || graph.b[comparison] === readValue)
			) {
				const left = graph.a[comparison]!;
				const right = graph.b[comparison]!;
				selected = read.add(
					compareOp,
					left === readValue ? selected : left,
					right === readValue ? selected : right,
				);
				fallback = ordinary.add(
					compareOp,
					left === readValue ? fallback : left,
					right === readValue ? fallback : right,
				);
				at++;
			}
			const exit = operations[at + 1]!;
			if (
				at + 2 === operations.length &&
				uses[operations[at]!] === 1 &&
				graph.op[exit] === Op.Branch &&
				graph.a[exit] === operations[at]
			) {
				const yes = graph.b[exit]!;
				const no = graph.c[exit]!;
				read.add(Op.Branch, selected, yes, no);
				ordinary.add(Op.Branch, fallback, yes, no);
				graph.blocks.pop();
				graph.edges.pop();
				start = operations.length;
				break;
			}
			read.add(Op.Jump, join, listOperands(graph, [selected]), 1);
			ordinary.add(Op.Jump, join, listOperands(graph, [fallback]), 1);
			const value = operations[at]!;
			graph.op[value] = Op.Phi;
			graph.a[value] = 0;
			graph.b[value] = 0;
			graph.c[value] = 0;
			graph.blocks[join]!.push(value);
			current = join;
			start = at + 1;
		}
		if (current !== block) graph.blocks[current]!.push(...operations.slice(start));
	}
}

/** Writes operands down and returns where they start. */
function listOperands({ operands }: Graph, values: ReadonlyArray<number>): number {
	const first = operands.length;
	for (const value of values) operands.push(value);
	return first;
}

function becomeRuntime(
	graph: Graph,
	index: number,
	name: RuntimeName,
	operands: ReadonlyArray<number>,
): void {
	graph.op[index] = Op.Runtime;
	graph.a[index] = runtime(name);
	graph.b[index] = listOperands(graph, operands);
	graph.c[index] = operands.length;
}

/**
 * A handler reads the values a block held when its one throwing operation ran.
 * Rewrites put operations ahead of the one they replace, and some of those throw,
 * so a checked block ends at each throwing operation, with the block's handler.
 */
function endAtThrows(graph: Graph, block: number): void {
	const body = graph.blocks[block]!;
	const end = body[body.length - 1]!;
	if (graph.op[end] !== Op.Check) return;
	const handler = graph.c[end]!;
	let last = body.length - 2;
	while (last >= 0 && !mayThrow(graph.op[body[last]!]!)) last--;
	let current = block;
	let start = 0;
	for (let at = 0; at < last; at++) {
		const index = body[at]!;
		if (!mayThrow(graph.op[index]!)) continue;
		const next = graph.blocks.push([]) - 1;
		graph.edges.push([]);
		const ending = body.slice(start, at + 1);
		new Appender(graph, ending, graph.position[index]!).add(Op.Check, 0, next, handler);
		graph.blocks[current] = ending;
		current = next;
		start = at + 1;
	}
	if (current !== block) graph.blocks[current] = body.slice(start);
}

/**
 * Turns what a family reads of its program into what the program decided. Nearly every
 * family only reads calls and cells of modules, so the rest has methods of its own.
 */
class InputReads {
	readonly #graph: Graph;
	readonly #inputs: FamilyInputs;
	readonly #own: "local" | "symbol";
	/** By value that is a known function: its entry of `callees`. */
	readonly #direct = new Map<number, number>();
	readonly #ignoresReceiver = new Set<number>();
	#namespaces:
		| Map<
				number,
				{
					readonly module: string;
					readonly members: ReadonlyArray<NamespaceMemberInput>;
				}
		  >
		| undefined;
	/** Reads of one cell have to name its module alike to be found equal. */
	readonly #bodies = new Map<string, number>();
	/** The values that are a constant object, each with what is known of it. */
	readonly #objects = new Map<number, ObjectInput>();
	readonly #requireCalls: DirectRequires | undefined;
	#requireModule: number | undefined;

	constructor(
		graph: Graph,
		inputs: FamilyInputs,
		/** How the graph names the module that has the inputs. A copied body names its own. */
		own: "local" | "symbol" = "local",
		requireCalls?: DirectRequires,
	) {
		this.#graph = graph;
		this.#inputs = inputs;
		this.#own = own;
		this.#requireCalls = requireCalls;
	}

	resolve(): void {
		const graph = this.#graph;
		const { blocks } = graph;
		const inserted: Array<number> = [];
		for (let block = 0, count = blocks.length; block < count; block++) {
			const before = blocks[block]!;
			let body: Array<number> | undefined;
			for (let at = 0; at < before.length; at++) {
				const index = before[at]!;
				this.#resolveOne(index, inserted);
				if (inserted.length > 0) {
					body ??= before.slice(0, at);
					for (const addition of inserted) body.push(addition);
					inserted.length = 0;
				}
				body?.push(index);
			}
			if (body === undefined) continue;
			blocks[block] = body;
			endAtThrows(graph, block);
		}
		if (this.#namespaces !== undefined) this.#materializeNamespaces(this.#namespaces);
	}

	/** Puts what the operation at `index` reads instead in `body`, which it comes after. */
	#resolveOne(index: number, body: Array<number>): void {
		const graph = this.#graph;
		const a = graph.a[index]!;
		switch (graph.op[index]) {
			case Op.ConstantRead:
				this.#readConstant(index, body);
				return;
			case Op.ModuleRead:
				// Another module has other objects by these names.
				if (graph.callees[a]!.kind === this.#own)
					this.#readObject(index, null, graph.names[graph.b[index]!]!);
				return;
			case Op.GetNamed: {
				const namespace = this.#namespaces?.get(a);
				if (namespace !== undefined)
					this.#readNamespaceMember(index, body, namespace.members);
				const object = this.#objects.get(a);
				if (object !== undefined) this.#readField(index, object);
				return;
			}
			case Op.CallMethod:
				this.#callMethod(index, a);
				return;
			case Op.GuardedCallMethod:
				this.#callMethod(index, graph.operands[graph.b[index]!]!);
				return;
			case Op.CallValue: {
				const linked = this.#requireCalls?.calls.get(index);
				if (linked !== undefined) {
					const before = new Appender(graph, body, graph.position[index]!);
					if (linked.kind === "commonjs")
						becomeRuntime(graph, index, "requireCommonJS", [
							before.fn(linked.symbol),
							this.#requireModule!,
						]);
					else becomeRuntime(graph, index, "requireBuiltin", [before.text(linked.name)]);
					return;
				}
				const callee = this.#direct.get(a);
				if (callee === undefined) return;
				graph.op[index] = Op.Call;
				graph.a[index] = callee;
				return;
			}
			case Op.Runtime:
				if (a === IMPORT_META) this.#describeModule(index, body);
				else if (a === ATTACH_CREATED_REQUIRE) this.#attachRequire(index, body);
				return;
			case Op.Param:
				if (
					a === CommonJSParameter.require &&
					graph.name === COMMONJS_WRAPPER &&
					this.#inputs.requires !== undefined
				)
					this.#makeRequire(index, body);
				return;
			case Op.Call: {
				if (this.#inputs.moduleGraph === undefined) return;
				const callee = graph.callees[a]!;
				if (callee.kind === "local" && callee.family === MODULE_BODY)
					this.#evaluateGraph(index, body, this.#inputs.moduleGraph);
			}
		}
	}

	#callMethod(index: number, value: number): void {
		const direct = this.#direct.get(value);
		if (direct === undefined) return;
		const graph = this.#graph;
		const start = graph.b[index]!;
		const count = graph.c[index]!;
		const guarded = graph.op[index] === Op.GuardedCallMethod;
		const ignoresReceiver = this.#ignoresReceiver.has(direct);
		if (guarded) {
			const given = graph.callees[graph.a[index]!]!;
			const linked = graph.callees[direct]!;
			if (
				!ignoresReceiver ||
				given.kind !== "symbol" ||
				linked.kind !== "symbol" ||
				given.symbol !== linked.symbol
			)
				return;
			graph.b[index] = start + 2;
			graph.c[index] = count - 2;
			graph.op[index] = Op.Call;
			return;
		}
		if (ignoresReceiver) {
			graph.op[index] = Op.Call;
			graph.a[index] = direct;
			graph.b[index] = start + 1;
			graph.c[index] = count - 1;
		} else {
			const linked = graph.callees[direct]!;
			if (linked.kind !== "symbol") return;
			graph.op[index] = Op.GuardedCallMethod;
			graph.a[index] = graph.callees.push({ ...linked, certain: true }) - 1;
			graph.b[index] = listOperands(graph, [
				value,
				...graph.operands.slice(start, start + count),
			]);
			graph.c[index] = count + 1;
		}
	}

	#readConstant(index: number, body: Array<number>): void {
		const graph = this.#graph;
		const inputs = this.#inputs;
		const ref = graph.constantRefs[graph.a[index]!]!;
		if (ref.dynamic) {
			this.#importModule(index, body, ref.specifier);
			return;
		}
		const namespace = inputs.namespaceReads?.find(
			(entry) =>
				entry.specifier === ref.specifier &&
				entry.name === ref.name &&
				entry.namespace === ref.namespace &&
				entry.receiver === ref.receiver &&
				(!ref.namespace || entry.deferred === ref.deferred),
		);
		if (namespace !== undefined) {
			if (namespace.ignored) {
				makeConstant(graph, index, undefined);
				return;
			}
			this.#namespace(index, body, namespace);
			return;
		}
		const named = readName(ref.specifier, ref.name);
		const call = callNamed(inputs.calls, named);
		if (call !== undefined) {
			this.#function(index, call.symbol, call.ignoresReceiver);
			return;
		}
		const host = inputs.hostReads && hostReadNamed(inputs.hostReads, named);
		if (host !== undefined) {
			this.#host(index, body, host.slot);
			return;
		}
		const live = inputs.moduleReads && moduleReadNamed(inputs.moduleReads, named);
		if (live === undefined) return;
		this.#moduleCell(index, live.symbol, live.slot, ref.local ?? ref.name);
		this.#readObject(index, ref.specifier, ref.name);
	}

	#function(index: number, symbol: string, ignoresReceiver?: true): void {
		const graph = this.#graph;
		const callee = graph.callees.push({ kind: "symbol", symbol }) - 1;
		graph.op[index] = Op.FunctionValue;
		graph.a[index] = callee;
		this.#direct.set(index, callee);
		if (ignoresReceiver) this.#ignoresReceiver.add(callee);
	}

	#host(index: number, body: Array<number>, slot: number): void {
		const graph = this.#graph;
		const value = new Appender(graph, body, graph.position[index]!).number(slot);
		becomeRuntime(graph, index, "hostRead", [value]);
	}

	#moduleCell(index: number, symbol: string, slot: number, name: string): void {
		const graph = this.#graph;
		let module = this.#bodies.get(symbol);
		if (module === undefined)
			this.#bodies.set(symbol, (module = symbolCallee(graph, symbol)));
		graph.op[index] = Op.ModuleRead;
		graph.a[index] = module;
		graph.b[index] = graph.names.push(name) - 1;
		graph.c[index] = slot;
	}

	#readNamespaceMember(
		index: number,
		body: Array<number>,
		members: ReadonlyArray<NamespaceMemberInput>,
	): void {
		const graph = this.#graph;
		const name = graph.names[graph.b[index]!]!;
		const member = namespaceMemberNamed(members, name);
		if (member === undefined) return;
		const binding = member.binding;
		switch (binding.kind) {
			case "constant":
				makeConstant(graph, index, decodeConstant(binding.value));
				break;
			case "function":
				this.#function(index, binding.symbol, binding.ignoresReceiver);
				break;
			case "host":
				this.#host(index, body, binding.slot);
				break;
			case "state":
				this.#moduleCell(index, binding.symbol, binding.slot, name);
				break;
			case "namespace":
				this.#namespace(index, body, binding);
				break;
		}
	}

	#namespace(
		index: number,
		body: Array<number>,
		input: {
			readonly module: string;
			readonly deferred?: true;
			readonly members?: ReadonlyArray<NamespaceMemberInput>;
		},
	): void {
		if (input.members !== undefined && !input.deferred) {
			(this.#namespaces ??= new Map()).set(index, {
				module: input.module,
				members: input.members,
			});
			makeConstant(this.#graph, index, undefined);
			return;
		}
		this.#loadNamespace(index, body, input.module, input.deferred);
	}

	#loadNamespace(
		index: number,
		body: Array<number>,
		module: string,
		deferred?: true,
	): void {
		const graph = this.#graph;
		const key = new Appender(graph, body, graph.position[index]!).text(
			moduleFile(module),
		);
		becomeRuntime(graph, index, deferred ? "deferredNamespace" : "moduleNamespace", [
			key,
		]);
	}

	/** All selected members read their binding directly, so only remaining uses need the object. */
	#materializeNamespaces(
		namespaces: ReadonlyMap<number, { readonly module: string }>,
	): void {
		const graph = this.#graph;
		const used = new Set<number>();
		const use = (value: number) => {
			if (namespaces.has(value)) used.add(value);
		};
		for (const values of graph.phiInputs.values()) for (const value of values) use(value);
		for (const body of graph.blocks)
			for (const index of body) forEachValueOperand(graph, index, use);
		if (used.size === 0) return;
		for (let block = 0, count = graph.blocks.length; block < count; block++) {
			const before = graph.blocks[block]!;
			if (!before.some((index) => used.has(index))) continue;
			const body: Array<number> = [];
			for (const index of before) {
				if (used.has(index))
					this.#loadNamespace(index, body, namespaces.get(index)!.module);
				body.push(index);
			}
			graph.blocks[block] = body;
			endAtThrows(graph, block);
		}
	}

	/** Remembers a read of a cell that holds a constant object. */
	#readObject(index: number, specifier: string | null, name: string): void {
		const { objects } = this.#inputs;
		const object = objects && objectNamed(objects, readName(specifier, name));
		if (object === undefined) return;
		this.#objects.set(index, object);
		// Like that of a `var`, such a read can't fail, so it goes once nothing uses it.
		const { c } = this.#graph;
		if (object.made && c[index]! >= 0) c[index] = ~c[index]!;
	}

	#readField(index: number, object: ObjectInput): void {
		const graph = this.#graph;
		const value = propertyNamed(object, graph.names[graph.b[index]!]!)?.[1];
		if (value === undefined) return;
		const constant = decodeConstant(value);
		if (!object.guarded) makeConstant(graph, index, constant);
		else if (typeof constant === "number" && Object.is(constant, constant & 0x7fff_ffff))
			graph.c[index] = ~constant;
	}

	#importModule(index: number, body: Array<number>, specifier: string | null): void {
		const graph = this.#graph;
		const imported = this.#inputs.dynamicImports!.find(
			(entry) => entry.specifier === specifier,
		)!;
		const before = new Appender(graph, body, graph.position[index]!);
		const name = before.text(imported.specifier);
		if (imported.importer !== undefined) {
			const importer = before.text(sourceFile(imported.importer));
			becomeRuntime(graph, index, "importRegisteredModule", [name, importer]);
			return;
		}
		const module =
			imported.error === undefined && imported.module !== undefined
				? before.namespace(imported.module)
				: before.text(imported.error);
		const functions = imported.initializers.map((symbol) => before.fn(symbol));
		becomeRuntime(graph, index, "importModule", [name, module, before.array(functions)]);
	}

	/** Hands `import.meta` what the build resolved for the module. */
	#describeModule(index: number, body: Array<number>): void {
		const meta = this.#inputs.importMeta;
		if (meta === undefined) return;
		const graph = this.#graph;
		const before = new Appender(graph, body, graph.position[index]!);
		const files = meta.table.map(([, value]) => before.text(value));
		const names = meta.table.map(([name]) => ({ kind: "data" as const, name }));
		const map = before.add(
			Op.Object,
			graph.literals.push(names) - 1,
			listOperands(graph, files),
			files.length,
		);
		const scope = before.text(meta.scope);
		const patterns = meta.patterns.flatMap(([key, value]) => [
			before.text(key),
			before.text(value),
		]);
		const first = graph.b[index]!;
		const given = graph.operands.slice(first, first + graph.c[index]!);
		becomeRuntime(graph, index, "importMeta", [
			...given,
			map,
			scope,
			before.array(patterns),
		]);
	}

	/** An Array of what a `require` finds: per request its name, the value and a file. */
	#listRequires(before: Appender, base?: string): number {
		const fields: Array<number> = [];
		for (const { specifier, ...target } of this.#inputs.requires ?? []) {
			if (target.base !== base) continue;
			const name = before.text(specifier);
			let value: number;
			if (target.kind === "commonjs") value = before.fn(target.symbol);
			else if (target.kind === "esm") value = before.namespace(target.module);
			else if (target.kind === "resolve") value = before.text(undefined);
			else if (target.kind === "builtin") value = before.text(target.name);
			else value = before.runtime("hostRead", [before.number(target.slot)]);
			const hasFile = target.kind === "esm" || target.kind === "resolve";
			fields.push(
				name,
				value,
				before.text(hasFile ? moduleFile(target.module) : undefined),
			);
		}
		return before.array(fields);
	}

	#makeRequire(index: number, body: Array<number>): void {
		const graph = this.#graph;
		const before = new Appender(graph, body, graph.position[index]!);
		if (this.#requireCalls?.parameter === index) {
			const module = before.add(Op.Param, CommonJSParameter.module);
			this.#requireModule = module;
			// A parent's children hook can observe the module before it runs and put
			// a getter on path. A require function reads it during construction.
			graph.op[index] = Op.GetNamed;
			graph.a[index] = module;
			graph.b[index] = graph.names.push("path") - 1;
			graph.c[index] = 0;
			return;
		}
		const requires = this.#listRequires(before);
		const module = before.add(Op.Param, CommonJSParameter.module);
		becomeRuntime(graph, index, "requireFunction", [requires, module]);
	}

	#attachRequire(index: number, body: Array<number>): void {
		const graph = this.#graph;
		const first = graph.b[index]!;
		const [require, base] = [graph.operands[first]!, graph.operands[first + 1]!];
		const before = new Appender(graph, body, graph.position[index]!);
		const requires = this.#listRequires(before, graph.names[graph.a[base]!]);
		becomeRuntime(graph, index, "attachCreatedRequire", [require, requires]);
	}

	/** Lets the module evaluation order start the program, instead of a call of its body. */
	#evaluateGraph(
		index: number,
		body: Array<number>,
		moduleGraph: ReadonlyArray<ModuleGraphEntry>,
	): void {
		const { importConditions = ["node"], programPackages } = this.#inputs;
		const before = new Appender(this.#graph, body, this.#graph.position[index]!);
		const numbers = new Map<number, number>();
		const number = (constant: number) => {
			let known = numbers.get(constant);
			if (known === undefined) numbers.set(constant, (known = before.number(constant)));
			return known;
		};
		const modules = before.array(
			moduleGraph.flatMap(({ symbol, requests }) => [
				before.fn(symbol),
				before.array(requests.map(number)),
			]),
		);
		const files: Array<number> = [];
		const aliases: Array<number> = [];
		const importErrors = new Map<string, string>();
		for (const { filename, importError } of moduleGraph)
			if (filename !== undefined && importError !== undefined)
				importErrors.set(filename, importError);
		const loaded: Array<number> = [];
		for (const [module, entry] of moduleGraph.entries()) {
			const { deferredNamespace, filename, importError } = entry;
			const exports =
				entry.namespace === undefined || importError !== undefined
					? undefined
					: before.namespace(entry.namespace);
			if (filename !== undefined) {
				// A Script is never in the module map: a computed import of its file
				// loads the Module record, and the Script's path only keys its aliases.
				const path = before.text(sourceFile(filename));
				const registered = importError === undefined ? exports : before.text(importError);
				if (
					registered !== undefined &&
					!filename.startsWith("maligator:data:") &&
					!isLibraryModule(filename) &&
					scriptFile(filename) === undefined
				)
					files.push(path, registered);
				for (const [specifier, target] of entry.importAliases ?? []) {
					const error = importErrors.get(target);
					aliases.push(
						path,
						before.text(specifier),
						error === undefined ? before.namespace(target) : before.text(error),
					);
				}
			}
			if (exports !== undefined) {
				loaded.push(exports, number(module));
				for (const name of entry.builtinNames ?? [])
					loaded.push(before.text(name), exports);
			}
			if (deferredNamespace !== undefined && importError === undefined)
				loaded.push(before.namespace(deferredNamespace, true), number(module));
		}
		const namespaces = before.array(loaded);
		let computed: number;
		if (files.length === 0) computed = before.text(undefined);
		else {
			const lists = [
				before.array(files),
				before.array(aliases),
				before.array(importConditions.map((condition) => before.text(condition))),
			];
			if (programPackages !== undefined)
				lists.push(before.array(programPackages.map((text) => before.text(text))));
			computed = before.array(lists);
		}
		becomeRuntime(this.#graph, index, "evaluateModuleGraph", [
			modules,
			namespaces,
			computed,
		]);
	}
}

/** Fills the namespaces that a family needs and runs other modules before its own code. */
function prepareModules(graph: Graph, inputs: FamilyInputs): void {
	const prefix: Array<number> = [];
	const before = new Appender(graph, prefix, graph.entry);
	for (const definition of inputs.namespaces ?? []) {
		const object = before.namespace(definition.module, definition.deferred);
		const descriptors: Array<number> = [];
		for (const { name, binding } of definition.exports) {
			descriptors.push(before.text(name));
			if (binding.kind === "state") {
				descriptors.push(before.fn(binding.symbol), before.number(binding.slot));
				continue;
			}
			let value: number;
			if (binding.kind === "namespace")
				value = before.namespace(binding.module, binding.deferred);
			else if (binding.kind === "function") value = before.fn(binding.symbol);
			else if (binding.kind === "host")
				value = before.runtime("hostRead", [before.number(binding.slot)]);
			else value = before.constant(decodeConstant(binding.value));
			descriptors.push(value, before.text(undefined));
		}
		before.runtime("populateNamespace", [object, before.array(descriptors)]);
	}
	for (const symbol of inputs.initializers ?? []) before.call(symbol);
	for (const symbol of inputs.trackedEvaluation ?? [])
		before.runtime("evaluateModule", [before.fn(symbol)]);
	graph.blocks[0] = [...prefix, ...graph.blocks[0]!];
	endAtThrows(graph, 0);
}

import { CommonJSParameter } from "../graph.ts";
import { locate } from "../lowered-declaration.ts";
import type { ModuleBinding } from "../module-names.ts";
import {
	canonicalHostSpecifier,
	HOST_IMPORTS,
	hostImportSlot,
	INTERNAL_WORKERS_MODULE,
	NODE_HOST_NAMESPACE,
	sourceNodeModule,
} from "../node-host.ts";
import { joinPath } from "../posix-path.ts";
import { ALIAS_REQUEST_PREFIX, aliasedRequest } from "../request-names.ts";
import type { RequestAliases } from "../request-names.ts";
import type { ImportRecord, WorkerRequest } from "../source.ts";
import { BodyFlag, Header, HirOp, LocalKind, OPERATIONS, popsOf } from "./hir.ts";
import type { BodyReader, FunctionHir } from "./hir.ts";
import { requireReader } from "./module-require.ts";
import type { ModuleRequires } from "./module-require.ts";
import type { NameTable } from "./names.ts";

const Value = {
	uses: 0,
	flags: 1,
	name: 2,
	at: 3,
	binding: 4,
	receiver: 5,
	path: 6,
	constant: 7,
	owner: 8,
	parameter: 9,
	args: 10,
	argc: 11,
	seen: 12,
	width: 13,
} as const;

const Flag = {
	slot: 1,
	moduleSlot: 2,
	identifier: 4,
	literal: 8,
	meta: 16,
	filename: 32,
	metaFile: 64,
	require: 128,
	module: 256,
	kept: 512,
	parameterRequire: 1024,
	parameterResolve: 2048,
	wrapperResolve: 4096,
	metaResolve: 8192,
	computedMetaResolve: 16384,
	possibleMetaResolve: 32768,
	named: 65536,
	template: 131072,
	construct: 262144,
	sequence: 524288,
	functionValue: 1048576,
} as const;

const Use = { next: 0, target: 1, kind: 2, at: 3, width: 4 } as const;
const Follow = { value: 0, member: 1, call: 2, await: 3, escape: 4 } as const;
const Frame = { start: 0, links: 1, callable: 2, width: 3 } as const;
const Loader = {
	factory: 1,
	module: 2,
	prototype: 3,
	lookup: 4,
	process: 5,
	global: 6,
	importedModule: 7,
	importedProcess: 8,
	created: 9,
} as const;

/** A zero row stands for an absent value or dependency. */
class Words {
	data = new Int32Array(128);
	end: number;

	constructor(width = 1) {
		this.end = width;
	}

	reserve(count: number): number {
		const start = this.end;
		this.end += count;
		if (this.end > this.data.length) {
			const next = new Int32Array(Math.max(this.end, this.data.length * 2));
			next.set(this.data);
			this.data = next;
		}
		return start;
	}

	get(row: number, column = 0): number {
		return this.data[row + column]!;
	}

	set(row: number, column: number, word: number): void {
		this.data[row + column] = word;
	}

	push(word: number): void {
		const row = this.reserve(1);
		this.data[row] = word;
	}

	pop(): number {
		return this.end > 1 ? this.data[--this.end]! : 0;
	}
}

export interface LoaderWork {
	flows: number;
}

export interface LoaderFacts {
	readonly createdRequires: ReadonlyMap<number, string>;
	readonly literals: ReadonlyMap<number, string>;
	readonly imports: ReadonlyArray<ImportRecord>;
	readonly metaSpecifiers: ReadonlyArray<string>;
	readonly workerRequests: ReadonlyArray<WorkerRequest>;
}

const FACTORY_DEFAULT = hostImportSlot("node:module", "default");
const FACTORY_NAMED = hostImportSlot("node:module", "createRequire");
const FACTORY_MODULE = hostImportSlot("node:module", "Module");
const FACTORY_NAMESPACE = hostImportSlot("node:module", NODE_HOST_NAMESPACE);
const LOOKUP_NAMED = hostImportSlot("node:process", "getBuiltinModule");
const PROCESS_DEFAULT = hostImportSlot("node:process", "default");
const PROCESS_NAMESPACE = hostImportSlot("node:process", NODE_HOST_NAMESPACE);
const URL = hostImportSlot("node:url", "URL");
const CREATE_WORKER_URL = hostImportSlot(INTERNAL_WORKERS_MODULE, "createWorkerUrl");
const NO_LOADERS: LoaderFacts = {
	createdRequires: new Map(),
	literals: new Map(),
	imports: [],
	metaSpecifiers: [],
	workerRequests: [],
};

/** Propagates loader values through bound aliases without interpreting unrelated JavaScript values. */
export function moduleLoaders(
	root: FunctionHir,
	functions: ReadonlyArray<FunctionHir & { readonly start: number }>,
	names: NameTable,
	scope: ReadonlyMap<string, ModuleBinding>,
	lines: Int32Array,
	options: {
		readonly commonJS: boolean;
		readonly runtimeSource: boolean;
		readonly possibleLoaders: boolean;
		readonly meta: boolean;
		readonly workers: boolean;
		readonly requireSites?: ModuleRequires;
		readonly aliases: RequestAliases | undefined;
		readonly source: () => string;
		readonly computed: (at: number) => void;
		readonly onHost: (specifier: string) => void;
		readonly linkedImports: Array<ImportRecord>;
		readonly work?: LoaderWork;
	},
): LoaderFacts {
	if (
		options.runtimeSource ||
		(!options.possibleLoaders &&
			!options.meta &&
			!options.workers &&
			options.requireSites === undefined)
	)
		return NO_LOADERS;
	if (options.work !== undefined) options.work.flows++;
	const tracksLoaders = options.possibleLoaders || options.requireSites !== undefined;
	const values = new Words(Value.width);
	const uses = new Words(Use.width);
	const frames = new Words(Frame.width);
	const bodies: Array<FunctionHir> = [];
	const operands = new Words();
	const conditionals = new Words();
	const links = new Words();
	const slots = new Words();
	const args = new Words();
	const queue = new Words();
	const work = new Words();
	const shared = new Map<string, number>();
	const orderedUses: Array<number> = [];
	const named: Array<number> = [];
	const dynamic: Array<number> = [];
	const wrapperLoads: Array<number> = [];
	const workers: Array<number> = [];
	const paths = ["", ".", ".."];
	const files = new Map<string, ImportRecord>();
	const required: Array<{ text: string; at: number; guessed?: true }> = [];
	const resolved = new Map<string, ImportRecord>();
	const literals = new Map<number, string>();
	const createdRequires = new Map<number, string>();
	const createdImports = new Map<string, number>();
	const metaSpecifiers = new Set<string>();
	const workerRequests: Array<WorkerRequest & { readonly order: number }> = [];
	const created: Array<{ base: string | undefined; resolve: boolean; forward: number }> =
		[];
	const createdIds = new Map<string, number>();
	const reached = new Set<number>();
	let passedWrapper = false;
	let keptWrapper = false;
	let computed = false;
	let followLookups = false;

	addBody(root, 0, 0, 0);
	for (const written of functions) addBody(written, written.start, 0, 0);
	for (let index = 0; index < bodies.length; index++) collect(bodies[index]!, index);
	followLookups =
		tracksLoaders &&
		(named.some(isLookup) || options.source().includes("getBuiltinModule"));
	// Imported bindings queue their uses before the syntax seeds are classified. Within a seed, an
	// expression is followed immediately, and each binding it assigns queues its uses in turn.
	for (const [name, binding] of scope) {
		if (binding.kind !== "host") continue;
		const loader = hostLoader(binding.slot);
		const slot = shared.get(name);
		if (
			slot !== undefined &&
			loader !== 0 &&
			(followLookups || loader !== Loader.process)
		)
			start(slot, loader);
	}
	for (const node of named.sort(byPosition)) {
		const loader = namedLoader(text(node));
		start(
			(flags(node) & Flag.slot) !== 0 ? values.get(node, Value.binding) : node,
			loader,
		);
	}
	if (followLookups)
		for (const name of ["process", "globalThis", "global"]) {
			if (scope.has(name)) continue;
			const slot = shared.get(name);
			if (slot !== undefined)
				start(slot, name === "process" ? Loader.process : Loader.global, true);
		}
	for (const node of dynamic.sort(byPosition)) {
		const loader = values.get(node, Value.constant);
		if (followLookups || loader !== Loader.importedProcess) start(node, loader);
	}
	for (const node of wrapperLoads.sort(byPosition)) {
		const loader = values.get(node, Value.constant);
		if (followLookups || loader !== Loader.process) start(node, loader);
	}
	for (let next = 1; next < queue.end; next += 2)
		propagate(queue.get(next), queue.get(next + 1));
	for (const { text, at, guessed } of required.sort(
		(left, right) => left.at - right.at,
	)) {
		if (
			guessed &&
			(files.has(text) ||
				(!passedWrapper && !(keptWrapper && !/^(\.{0,2}\/|\.{1,2}$)/.test(text))))
		)
			continue;
		if (canonicalHostSpecifier(text) === "node:worker_threads")
			options.onHost("node:worker_threads");
		files.set(text, {
			...place(at),
			names: [],
			specifier: `\0require:${text}`,
			require: text,
			...(guessed ? { guessed } : {}),
		});
	}
	for (const node of workers) reportWorker(node);
	return {
		createdRequires,
		literals,
		metaSpecifiers: [...metaSpecifiers],
		workerRequests: workerRequests
			.sort((left, right) => left.order - right.order)
			.map(({ order: _order, ...request }) => request),
		imports: [
			...files.values(),
			...[...resolved.values()].filter(({ specifier }) => !files.has(specifier)),
		],
	};

	function addBody(
		written: FunctionHir,
		start: number,
		captured: number,
		callable: number,
	): void {
		bodies.push(written);
		const frame = frames.reserve(Frame.width);
		frames.set(frame, Frame.start, start);
		frames.set(frame, Frame.links, captured);
		frames.set(frame, Frame.callable, callable);
	}

	function value(at: number, traits = 0, name = -1): number {
		const node = values.reserve(Value.width);
		values.set(node, Value.at, at);
		values.set(node, Value.flags, traits);
		values.set(node, Value.name, name + 1);
		return node;
	}

	function text(node: number): string | undefined {
		const name = values.get(node, Value.name);
		return name === 0 ? undefined : names.text(name - 1);
	}

	function flags(node: number): number {
		return values.get(node, Value.flags);
	}

	function position(node: number): number {
		return values.get(node, Value.at);
	}

	function byPosition(left: number, right: number): number {
		return position(left) - position(right);
	}

	function isLookup(node: number): boolean {
		return text(node) === "getBuiltinModule";
	}

	function literal(node: number): string | undefined {
		return (flags(node) & Flag.literal) !== 0 ? text(node) : undefined;
	}

	function moduleSlot(name: number): number {
		const text = names.text(name);
		let slot = shared.get(text);
		if (slot === undefined) {
			slot = value(0, Flag.slot | Flag.moduleSlot, name);
			shared.set(text, slot);
		}
		return slot;
	}

	function binding(reader: BodyReader, frame: number, operand: number): number {
		if (operand < 0) {
			const outer = frames.get(frame, Frame.links);
			return outer === 0
				? moduleSlot(reader.tableName(reader.outerName(~operand)))
				: links.get(outer + ~operand);
		}
		let slot = slots.get(operand + 1);
		if (slot !== 0) return slot;
		const name = reader.tableName(reader.localName(operand));
		const root = frame === Frame.width;
		if (root && !options.commonJS && reader.isOwnLocal(operand)) {
			slot = moduleSlot(name);
		} else {
			let traits: number = Flag.slot;
			if (root && options.commonJS) {
				if (operand === CommonJSParameter.require) traits |= Flag.require;
				if (operand === CommonJSParameter.module) traits |= Flag.module;
				if (operand === CommonJSParameter.__filename) traits |= Flag.filename;
			} else if (
				options.commonJS &&
				operand < reader.header(Header.parameters) &&
				names.text(name) === "require"
			) {
				traits |= Flag.parameterRequire;
			}
			slot = value(0, traits, name);
			if (root && options.commonJS) {
				if (operand === CommonJSParameter.__filename) values.set(slot, Value.path, 1);
				if (operand === CommonJSParameter.__dirname) values.set(slot, Value.path, 2);
			}
			const callable = frames.get(frame, Frame.callable);
			if (
				callable !== 0 &&
				operand < reader.header(Header.parameters) &&
				(reader.header(Header.flags) &
					(BodyFlag.parameterPatterns |
						BodyFlag.parameterDefaults |
						BodyFlag.restParameter)) ===
					0
			) {
				values.set(slot, Value.owner, callable);
				values.set(slot, Value.parameter, operand);
			}
		}
		slots.set(operand + 1, 0, slot);
		return slot;
	}

	function read(slot: number, at: number): number {
		const node = value(
			at,
			(flags(slot) & ~Flag.slot) | Flag.identifier,
			values.get(slot, Value.name) - 1,
		);
		values.set(node, Value.binding, slot);
		values.set(node, Value.path, values.get(slot, Value.path));
		follow(slot, node);
		return node;
	}

	function patternProperty(
		reader: BodyReader,
		frame: number,
		name: string | undefined,
		at: number,
	): void {
		if (namedLoader(name) === 0) return;
		const pc = reader.pc;
		reader.next();
		if (reader.op === HirOp.BindingTarget) reader.next();
		if (reader.op === HirOp.PatternElement) {
			reader.next();
			if (operation(reader) === HirOp.DefaultValue)
				reader.seek(reader.pc + reader.operand + 1);
			if (operation(reader) === HirOp.BindingName) reader.next();
			const store = operation(reader);
			if (
				store === HirOp.InitializeBinding ||
				store === HirOp.WriteBinding ||
				store === HirOp.SetBinding
			) {
				const node = value(at, Flag.slot, names.intern(name!));
				values.set(node, Value.binding, binding(reader, frame, reader.operand));
				named.push(node);
			} else recordComputed(at);
		} else recordComputed(at);
		reader.seek(pc);
	}

	function collect(written: FunctionHir, index: number): void {
		const reader = requireReader(
			written.body,
			names,
			options.requireSites?.get(written.body),
		);
		const frame = (index + 1) * Frame.width;
		if (index > 0 && index <= functions.length)
			frames.set(
				frame,
				Frame.callable,
				moduleSlot(reader.tableName(reader.header(Header.name))),
			);
		const origin = frames.get(frame, Frame.start);
		operands.end = 1;
		conditionals.end = 1;
		slots.end = 1;
		slots.reserve(reader.header(Header.locals));
		slots.data.fill(0, 1, slots.end);
		let captured = links.end;
		while (reader.next()) {
			const { op, operand } = reader;
			const at = origin + reader.position;
			switch (op) {
				case HirOp.ReadBinding:
				case HirOp.CalleeBinding:
				case HirOp.EscapedCalleeBinding:
					operands.push(read(binding(reader, frame, operand), at));
					break;
				case HirOp.Link:
					links.push(binding(reader, frame, operand));
					break;
				case HirOp.Function: {
					const node = value(at, Flag.functionValue);
					addBody(written.functions[operand]!, at, captured, node);
					captured = links.end;
					operands.push(node);
					break;
				}
				case HirOp.String:
					operands.push(value(at, Flag.literal, reader.tableName(operand)));
					break;
				case HirOp.PatternName:
				case HirOp.PatternKey:
					patternProperty(reader, frame, reader.name(operand), at);
					break;
				case HirOp.ComputedPatternKey:
					patternProperty(reader, frame, literal(operands.pop()), at);
					break;
				case HirOp.ImportMeta:
					operands.push(value(at, Flag.meta));
					break;
				case HirOp.GetNamed:
				case HirOp.PeekNamed:
				case HirOp.GetElement:
				case HirOp.ElementMethod: {
					const named = op === HirOp.GetNamed || op === HirOp.PeekNamed;
					const keyNode = named ? 0 : operands.pop();
					const key = named
						? reader.tableName(operand) + 1
						: (flags(keyNode) & Flag.literal) !== 0
							? values.get(keyNode, Value.name)
							: 0;
					const object = operands.pop();
					if (op === HirOp.PeekNamed || op === HirOp.ElementMethod) operands.push(object);
					operands.push(member(object, key, named, at));
					break;
				}
				case HirOp.Call:
				case HirOp.CallMethod:
				case HirOp.Construct:
					operands.push(callSite(op, operand, at));
					break;
				case HirOp.InitializeBinding:
				case HirOp.DeclareFunction:
				case HirOp.SetBinding:
				case HirOp.WriteBinding: {
					const input = operands.pop();
					if ((flags(input) & (Flag.require | Flag.module)) !== 0) {
						if (op === HirOp.InitializeBinding && (flags(input) & Flag.kept) !== 0)
							keptWrapper = true;
						else passedWrapper = true;
					}
					const to = binding(reader, frame, operand);
					follow(input, to);
					if (
						options.workers &&
						op === HirOp.InitializeBinding &&
						operand >= 0 &&
						reader.localKind(operand) === LocalKind.const
					)
						values.set(to, Value.constant, input);
					if (op === HirOp.SetBinding) operands.pop();
					if (op === HirOp.SetBinding || op === HirOp.WriteBinding) operands.push(input);
					break;
				}
				case HirOp.Comma: {
					const result = operands.pop();
					operands.pop();
					const name =
						(flags(result) & (Flag.identifier | Flag.named)) === 0
							? 0
							: values.get(result, Value.name);
					const node = result === 0 ? 0 : value(at, Flag.sequence, name - 1);
					follow(result, node);
					operands.push(node);
					break;
				}
				case HirOp.Add: {
					const right = operands.pop();
					const left = operands.pop();
					const path = options.workers
						? childPath(left, literal(sourceValue(right)))
						: undefined;
					const start = left === 0 ? at : position(left);
					reportWorkerPath(path, start);
					operands.push(pathValue(path, start));
					break;
				}
				case HirOp.Template:
					operands.push(options.workers ? value(at, Flag.template) : 0);
					break;
				case HirOp.TemplateText: {
					const template = operands.get(operands.end - 1);
					if ((flags(template) & Flag.template) !== 0)
						values.set(
							template,
							values.get(template, Value.argc) === 0 ? Value.name : Value.args,
							reader.tableName(operand) + 1,
						);
					break;
				}
				case HirOp.TemplateExpression:
					break;
				case HirOp.EndTemplateExpression: {
					const input = operands.pop();
					const template = operands.get(operands.end - 1);
					if ((flags(template) & Flag.template) !== 0) {
						values.set(template, Value.receiver, input);
						values.set(template, Value.argc, values.get(template, Value.argc) + 1);
					}
					break;
				}
				case HirOp.EndTemplate: {
					const template = operands.pop();
					const tail = values.get(template, Value.args);
					const path =
						values.get(template, Value.argc) === 1 &&
						(text(template) ?? "") === "" &&
						tail !== 0
							? childPath(values.get(template, Value.receiver), names.text(tail - 1))
							: undefined;
					const start = template === 0 ? at : position(template);
					reportWorkerPath(path, start);
					operands.push(pathValue(path, start));
					break;
				}
				case HirOp.And:
				case HirOp.Or:
				case HirOp.Coalesce: {
					const left = operands.pop();
					conditionals.push(left);
					break;
				}
				case HirOp.Choose:
					operands.pop();
					break;
				case HirOp.Otherwise:
					conditionals.push(operands.pop());
					break;
				case HirOp.EndLogical:
				case HirOp.EndChoose: {
					const no = operands.pop();
					const yes = conditionals.pop();
					const kept = (flags(no) | flags(yes)) & (Flag.require | Flag.module);
					const node = value(at, kept === 0 ? 0 : kept | Flag.kept);
					follow(no, node);
					follow(yes, node);
					operands.push(node);
					break;
				}
				case HirOp.ImportLiteral: {
					const loader = hostLoader(
						hostImportSlot(
							canonicalHostSpecifier(reader.name(operand)),
							NODE_HOST_NAMESPACE,
						),
					);
					if (loader === Loader.module || loader === Loader.process) {
						const node = value(at);
						values.set(
							node,
							Value.constant,
							loader === Loader.module ? Loader.importedModule : Loader.importedProcess,
						);
						dynamic.push(node);
						operands.push(node);
					} else operands.push(0);
					break;
				}
				case HirOp.Await: {
					const input = operands.pop();
					const node = input === 0 ? 0 : value(at);
					follow(input, node, Follow.await, input === 0 ? at : position(input));
					operands.push(node);
					break;
				}
				case HirOp.Return:
				case HirOp.Throw: {
					const input = operands.pop();
					if ((flags(input) & (Flag.require | Flag.module)) !== 0) passedWrapper = true;
					handOn(input, at, frames.get(frame, Frame.callable));
					break;
				}
				case HirOp.EndObjectField:
				case HirOp.EndArrayValue: {
					const input = operands.pop();
					if ((flags(input) & (Flag.require | Flag.module)) !== 0) passedWrapper = true;
					handOn(input, at);
					break;
				}
				case HirOp.FastMethodName:
				case HirOp.ArrayMethodText:
				case HirOp.Chain:
				case HirOp.ChainLink:
				case HirOp.EndChain:
				case HirOp.EndMethodChain:
					break;
				default: {
					const effect = OPERATIONS[op]!;
					operands.end = Math.max(1, operands.end - popsOf(effect, operand));
					for (let result = 0; result < effect.pushes; result++) operands.push(0);
				}
			}
		}
	}

	function member(object: number, name: number, isNamed: boolean, at: number): number {
		const key = name === 0 ? undefined : names.text(name - 1);
		const loader = namedLoader(key);
		if (
			object === 0 &&
			loader === 0 &&
			(!options.meta || key !== "resolve") &&
			!options.workers
		)
			return 0;
		const objectFlags = flags(object);
		const meta = (objectFlags & Flag.meta) !== 0;
		let traits = isNamed ? Flag.named : 0;
		if (meta && (key === "url" || key === "filename")) traits |= Flag.metaFile;
		if (key === "resolve") {
			if ((objectFlags & Flag.parameterRequire) !== 0) traits |= Flag.parameterResolve;
			if (
				(objectFlags & (Flag.require | Flag.identifier)) ===
				(Flag.require | Flag.identifier)
			)
				traits |= Flag.wrapperResolve;
			if (options.meta)
				traits |= meta
					? isNamed
						? Flag.metaResolve
						: Flag.computedMetaResolve
					: isNamed
						? Flag.possibleMetaResolve
						: 0;
		}
		const node = value(object === 0 ? at : position(object), traits, name - 1);
		values.set(node, Value.receiver, object);
		if (isNamed && meta) {
			if ((traits & Flag.metaFile) !== 0) values.set(node, Value.path, 1);
			if (key === "dirname") values.set(node, Value.path, 2);
		}
		if (loader !== 0) named.push(node);
		follow(object, node, Follow.member);
		return node;
	}

	function callSite(op: number, count: number, at: number): number {
		const construct = op === HirOp.Construct;
		if (construct) operands.pop();
		const from = Math.max(1, operands.end - count);
		const argument = count === 0 ? 0 : operands.get(from);
		const callee = from === 1 ? 0 : operands.get(from - 1);
		for (let index = from; index < operands.end; index++) {
			const input = operands.get(index);
			if ((flags(input) & (Flag.require | Flag.module)) !== 0) passedWrapper = true;
			handOn(input, at);
		}
		const calleeFlags = flags(callee);
		const worker = options.workers && workerCandidate(callee, argument, construct, count);
		const node = callee === 0 && !worker ? 0 : value(at, construct ? Flag.construct : 0);
		if (!construct && (calleeFlags & Flag.functionValue) !== 0)
			values.set(callee, Value.owner, node);
		if (node !== 0) {
			const first = args.reserve(count);
			for (let index = 0; index < count; index++)
				args.set(first + index, 0, operands.get(from + index));
			values.set(node, Value.args, first);
			values.set(node, Value.argc, count);
			values.set(node, Value.receiver, callee);
		}
		operands.end = from;
		operands.pop();
		if (op === HirOp.CallMethod) operands.pop();
		if (worker) {
			const path = callPath(node);
			if (path !== undefined) values.set(node, Value.path, rememberPath(path));
			workers.push(node);
		}
		if (construct) {
			handOn(callee, at);
			return node;
		}
		const request = literal(argument);
		if (options.commonJS) {
			if (
				(calleeFlags & (Flag.require | Flag.identifier)) ===
					(Flag.require | Flag.identifier) &&
				request === undefined &&
				(flags(argument) & Flag.identifier) !== 0
			)
				passedWrapper = true;
			if (request !== undefined) {
				const requestedAt = position(argument);
				if (
					(calleeFlags & (Flag.require | Flag.identifier)) ===
					(Flag.require | Flag.identifier)
				) {
					const aliased = aliasedRequest(options.aliases, request, "require");
					if (aliased !== request) literals.set(requestedAt, aliased);
					required.push({ text: aliased, at: requestedAt });
					const loader = hostLoader(
						hostImportSlot(canonicalHostSpecifier(aliased), NODE_HOST_NAMESPACE),
					);
					if (loader !== 0) {
						values.set(node, Value.constant, loader);
						wrapperLoads.push(node);
					}
				} else if ((calleeFlags & Flag.parameterRequire) !== 0)
					required.push({ text: request, at: requestedAt, guessed: true });
				else if ((calleeFlags & (Flag.wrapperResolve | Flag.parameterResolve)) !== 0) {
					const aliased =
						(calleeFlags & Flag.wrapperResolve) !== 0
							? aliasedRequest(options.aliases, request, "require")
							: request;
					if (aliased !== request) literals.set(requestedAt, aliased);
					resolved.set(aliased, {
						...place(requestedAt),
						names: [],
						specifier: aliased,
						resolveOnly: true,
					});
				}
			}
		}
		if (
			(calleeFlags &
				(Flag.metaResolve | Flag.computedMetaResolve | Flag.possibleMetaResolve)) !==
				0 &&
			request !== undefined
		) {
			const aliased =
				(calleeFlags & Flag.possibleMetaResolve) !== 0
					? request
					: aliasedRequest(options.aliases, request, "import");
			if (aliased !== request) literals.set(position(argument), aliased);
			if (
				(calleeFlags & Flag.computedMetaResolve) === 0 &&
				(aliased.startsWith(ALIAS_REQUEST_PREFIX) ||
					/^(?:#|@|[A-Za-z0-9_])[^\s:]*$/u.test(aliased))
			)
				metaSpecifiers.add(aliased);
		}
		if (op === HirOp.CallMethod && text(callee) === "valueOf")
			follow(values.get(callee, Value.receiver), node);
		follow(callee, node, Follow.call);
		return node;
	}

	function follow(from: number, to: number, kind: number = Follow.value, at = 0): void {
		if (from === 0 || !tracksLoaders) return;
		const use = uses.reserve(Use.width);
		uses.set(use, Use.next, values.get(from, Value.uses));
		uses.set(use, Use.target, to);
		uses.set(use, Use.kind, kind);
		uses.set(use, Use.at, at);
		values.set(from, Value.uses, use);
	}

	function handOn(node: number, at: number, callable = 0): void {
		follow(node, callable, Follow.escape, node === 0 ? at : position(node));
	}

	function recordComputed(at: number): void {
		if (computed) return;
		computed = true;
		options.computed(at);
	}

	function createdLoader(
		base: string | undefined,
		resolve = false,
		forward = -1,
	): number {
		const key = JSON.stringify([base, resolve, forward]);
		let loader = createdIds.get(key);
		if (loader === undefined) {
			loader = Loader.created + created.length;
			createdIds.set(key, loader);
			created.push({ base, resolve, forward });
		}
		return loader;
	}

	function push(node: number, loader: number): void {
		if (node === 0 || loader === 0) return;
		if (loader < Loader.created) {
			const seen = values.get(node, Value.seen);
			const bit = 1 << loader;
			if ((seen & bit) !== 0) return;
			values.set(node, Value.seen, seen | bit);
		} else {
			const pair = node * 2 ** 24 + loader;
			if (reached.has(pair)) return;
			reached.add(pair);
		}
		const pending = (flags(node) & Flag.slot) !== 0 ? queue : work;
		pending.push(node);
		pending.push(loader);
	}

	function start(node: number, loader: number, immediate = false): void {
		if (immediate) propagate(node, loader);
		else {
			push(node, loader);
			drain();
		}
	}

	function drain(): void {
		while (work.end > 1) {
			const loader = work.pop();
			const node = work.pop();
			for (
				let use = values.get(node, Value.uses);
				use !== 0;
				use = uses.get(use, Use.next)
			)
				apply(node, use, loader);
		}
	}

	function propagate(slot: number, loader: number): void {
		orderedUses.length = 0;
		for (let use = values.get(slot, Value.uses); use !== 0; use = uses.get(use, Use.next))
			orderedUses.push(use);
		orderedUses.sort(byUsePosition);
		for (const use of orderedUses) {
			apply(slot, use, loader);
			drain();
		}
	}

	function byUsePosition(left: number, right: number): number {
		return byPosition(uses.get(left, Use.target), uses.get(right, Use.target));
	}

	function apply(from: number, use: number, loader: number): void {
		const to = uses.get(use, Use.target);
		switch (uses.get(use, Use.kind)) {
			case Follow.value:
				push(to, loader);
				break;
			case Follow.member: {
				const key = text(to);
				if (
					loader === Loader.importedModule ||
					loader === Loader.importedProcess ||
					(key === undefined &&
						(loader === Loader.module ||
							loader === Loader.process ||
							loader === Loader.prototype))
				)
					recordComputed(position(from));
				push(to, propertyOf(loader, key));
				break;
			}
			case Follow.call:
				push(to, load(loader, to));
				break;
			case Follow.await:
				if (loader === Loader.importedModule || loader === Loader.importedProcess)
					push(to, loader === Loader.importedModule ? Loader.module : Loader.process);
				else if (escapes(loader)) recordComputed(uses.get(use, Use.at));
				break;
			case Follow.escape: {
				if (escapes(loader)) recordComputed(uses.get(use, Use.at));
				const route = created[loader - Loader.created];
				if (to !== 0 && route?.base !== undefined && route.forward < 0 && !route.resolve)
					push(values.get(to, Value.owner) || to, createdLoader(route.base, false, 0));
				break;
			}
		}
	}

	function arg(call: number, index: number): number {
		return index < values.get(call, Value.argc)
			? args.get(values.get(call, Value.args) + index)
			: 0;
	}

	function propertyOf(loader: number, key: string | undefined): number {
		if (loader === Loader.module && key === "createRequire") return Loader.factory;
		if (loader === Loader.module && (key === "Module" || key === "default"))
			return Loader.module;
		if (loader === Loader.module && key === "prototype") return Loader.prototype;
		if (loader === Loader.prototype && key === "constructor") return Loader.module;
		if (loader === Loader.process && key === "getBuiltinModule") return Loader.lookup;
		if (loader === Loader.global && key === "process") return Loader.process;
		const route = created[loader - Loader.created];
		return route !== undefined && route.forward < 0 && key === "resolve"
			? createdLoader(route.base, true)
			: 0;
	}

	function escapes(loader: number): boolean {
		const route = created[loader - Loader.created];
		return (
			loader !== Loader.global &&
			loader !== Loader.process &&
			(route === undefined || route.forward < 0)
		);
	}

	function place(at: number) {
		const { line, column } = locate(lines, at);
		return { line, column: column + 1 };
	}

	function load(loader: number, call: number): number {
		const route = created[loader - Loader.created];
		const argument = arg(call, Math.max(0, route?.forward ?? 0));
		const at = position(call);
		const start = position(values.get(call, Value.receiver));
		const request = literal(argument);
		if (loader === Loader.factory) {
			const base =
				request ??
				((flags(argument) & (Flag.metaFile | Flag.filename)) !== 0 ? "" : undefined);
			if (base !== undefined) createdRequires.set(at, base);
			return createdLoader(base);
		}
		if (loader === Loader.importedModule || loader === Loader.importedProcess)
			recordComputed(start);
		if (loader !== Loader.lookup && route === undefined) return 0;
		if (request === undefined) {
			if (route?.resolve !== true) recordComputed(start);
			const binding = values.get(argument, Value.binding);
			const owner = values.get(binding, Value.owner);
			if (route?.base !== undefined && !route.resolve && owner !== 0)
				push(
					owner,
					createdLoader(route.base, false, values.get(binding, Value.parameter)),
				);
			return 0;
		}
		const requestedAt = position(argument);
		const aliased =
			loader === Loader.lookup
				? request
				: aliasedRequest(options.aliases, request, "require");
		if (aliased !== request) literals.set(requestedAt, aliased);
		const specifier = canonicalHostSpecifier(aliased);
		const builtin = hostImportSlot(specifier, NODE_HOST_NAMESPACE);
		if (builtin >= 0) {
			if (loader === Loader.lookup) options.onHost(specifier);
			const value = hostLoader(builtin);
			return value === Loader.process && !followLookups ? 0 : value;
		}
		const imports = options.linkedImports;
		if (sourceNodeModule(specifier) !== undefined) {
			if (route?.resolve !== true) {
				const index = imports.findIndex(
					(entry) =>
						!entry.resolveOnly &&
						entry.phase === undefined &&
						entry.specifier === specifier,
				);
				if (index < 0)
					imports.push({
						...place(requestedAt),
						names: [],
						specifier,
						dynamic: true,
						dynamicOnly: true,
					});
				else imports[index] = { ...imports[index]!, dynamic: true };
			}
		} else if (route?.base !== undefined) {
			const key = `\0createRequire:${JSON.stringify([route.base, aliased])}`;
			const guessed = route.forward >= 0;
			const previous = createdImports.get(key);
			if (previous === undefined || (imports[previous]!.guessed && !guessed)) {
				const index = previous ?? imports.length;
				createdImports.set(key, index);
				imports[index] = {
					...place(requestedAt),
					names: [],
					specifier: key,
					require: aliased,
					createdRequireBase: route.base,
					...(guessed ? { guessed } : {}),
				};
			}
		}
		return 0;
	}

	function constantOf(node: number): number {
		const slot = values.get(node, Value.binding);
		return values.get(slot, Value.constant);
	}

	function sourceValue(node: number): number {
		let slow = node;
		let fast = node;
		while (constantOf(slow) !== 0) {
			slow = constantOf(slow);
			fast = constantOf(constantOf(fast));
			if (slow === fast) return 0;
		}
		return slow;
	}

	function pathOf(node: number): string | undefined {
		const path = values.get(sourceValue(node), Value.path);
		return path === 0 ? undefined : paths[path];
	}

	function rememberPath(path: string): number {
		if (path === ".") return 1;
		if (path === "..") return 2;
		return paths.push(path) - 1;
	}

	function pathValue(path: string | undefined, at: number): number {
		if (path === undefined) return 0;
		const node = value(at);
		values.set(node, Value.path, rememberPath(path));
		return node;
	}

	function childPath(left: number, suffix: string | undefined): string | undefined {
		if (!suffix?.startsWith("/")) return undefined;
		const base = pathOf(left);
		return base === undefined ? undefined : joinPath(base, suffix);
	}

	function calledName(node: number): string | undefined {
		return (flags(node) & (Flag.identifier | Flag.named | Flag.sequence)) !== 0
			? text(node)
			: undefined;
	}

	function workerCandidate(
		callee: number,
		argument: number,
		construct: boolean,
		count: number,
	): boolean {
		const name = calledName(callee);
		if (construct)
			return name === "Worker" || name === "URL" || hostBinding(callee) === URL;
		return (
			name === "join" ||
			name === "resolve" ||
			name === "dirname" ||
			name === "fileURLToPath" ||
			name === "pathToFileURL" ||
			(count >= 2 && (flags(argument) & (Flag.literal | Flag.identifier)) !== 0)
		);
	}

	function callPath(call: number): string | undefined {
		const callee = values.get(call, Value.receiver);
		const name = calledName(callee);
		const argument = arg(call, 0);
		const count = values.get(call, Value.argc);
		if ((flags(call) & Flag.construct) !== 0)
			return name === "URL" && count === 1 ? pathOf(argument) : undefined;
		if (name === "fileURLToPath" || name === "pathToFileURL") return pathOf(argument);
		if (name === "dirname") {
			const path = pathOf(argument);
			return path === undefined ? undefined : joinPath(path, "..");
		}
		if (name !== "join" && name !== "resolve") return undefined;
		const receiver = values.get(callee, Value.receiver);
		const implicit =
			(flags(receiver) & Flag.meta) !== 0 ||
			((flags(receiver) & Flag.identifier) !== 0 && text(receiver) === "require");
		let path = implicit ? ".." : pathOf(argument);
		if (path === undefined) return undefined;
		for (let index = implicit ? 0 : 1; index < count; index++) {
			const part = literal(sourceValue(arg(call, index)));
			if (part === undefined) return undefined;
			path = joinPath(path, part);
		}
		return path;
	}

	function reportWorkerPath(path: string | undefined, at: number): void {
		if (path !== undefined && /\.[cm]?[jt]s$/.test(path))
			workerRequests.push({ ...place(at), order: at, specifier: path, from: "module" });
	}

	function moduleBinding(node: number): ModuleBinding | undefined {
		return (flags(node) & (Flag.moduleSlot | Flag.identifier)) ===
			(Flag.moduleSlot | Flag.identifier)
			? scope.get(text(node)!)
			: undefined;
	}

	function factoryOf(node: number): WorkerRequest["factory"] {
		const target = sourceValue(node);
		const direct = moduleBinding(target);
		if (direct?.kind === "import")
			return { specifier: direct.specifier, name: direct.imported };
		if ((flags(target) & Flag.named) === 0) return undefined;
		const binding = moduleBinding(values.get(target, Value.receiver));
		return binding?.kind === "namespace"
			? { specifier: binding.specifier, name: text(target)! }
			: undefined;
	}

	function hostBinding(node: number): number {
		const direct = moduleBinding(node);
		if (direct?.kind === "host") return direct.slot;
		if ((flags(node) & Flag.named) === 0) return -1;
		const binding = moduleBinding(values.get(node, Value.receiver));
		const host = binding?.kind === "host" ? HOST_IMPORTS[binding.slot] : undefined;
		return host?.imported === NODE_HOST_NAMESPACE
			? hostImportSlot(host.specifier, text(node)!)
			: -1;
	}

	function reportWorker(call: number): void {
		const callee = values.get(call, Value.receiver);
		const construct = (flags(call) & Flag.construct) !== 0;
		const at = construct || callee === 0 ? position(call) : position(callee);
		const argument = arg(call, 0);
		const specifier = literal(sourceValue(argument));
		const name = calledName(callee);
		const slot = hostBinding(callee);
		if (construct) {
			const url =
				slot === URL ||
				(name === "URL" && (flags(callee) & Flag.moduleSlot) !== 0 && !scope.has("URL"));
			if (!url) {
				if (name === "Worker") {
					if (pathOf(argument) === ".")
						workerRequests.push({
							...place(at),
							order: at,
							specifier: ".",
							from: "module",
						});
					else if (specifier !== undefined && /^\.\.?\//.test(specifier))
						workerRequests.push({ ...place(at), order: at, specifier, from: "project" });
				}
				return;
			}
		} else {
			const path = callPath(call);
			if (path !== undefined && /\.[cm]?[jt]s$/.test(path)) {
				reportWorkerPath(path, at);
				return;
			}
		}
		if (specifier === undefined || pathOf(arg(call, 1)) !== ".") return;
		const explicit = !construct && slot === CREATE_WORKER_URL;
		const factory = construct ? undefined : factoryOf(callee);
		if (
			!explicit &&
			factory === undefined &&
			!/\.[cm]?[jt]s(?:[?#]|$)/.test(specifier) &&
			!(options.aliases && Object.hasOwn(options.aliases, specifier))
		)
			return;
		workerRequests.push({
			...place(position(argument)),
			order: at,
			specifier,
			...(explicit ? { explicit: true } : {}),
			...(factory === undefined ? {} : { factory }),
		});
	}
}

function namedLoader(name: string | undefined): number {
	return name === "createRequire"
		? Loader.factory
		: name === "getBuiltinModule"
			? Loader.lookup
			: 0;
}

function operation(reader: BodyReader): number {
	return reader.op;
}

function hostLoader(slot: number): number {
	if (slot < 0) return 0;
	if (slot === FACTORY_NAMED) return Loader.factory;
	if (slot === FACTORY_DEFAULT || slot === FACTORY_NAMESPACE || slot === FACTORY_MODULE)
		return Loader.module;
	if (slot === LOOKUP_NAMED && slot >= 0) return Loader.lookup;
	if (slot === PROCESS_DEFAULT || slot === PROCESS_NAMESPACE) return Loader.process;
	return 0;
}

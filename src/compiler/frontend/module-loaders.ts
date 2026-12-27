import type { ImportRecord, WorkerRequest } from "../analyzed-module.ts";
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
import {
	BodyFlag,
	BodyReader,
	Header,
	HirOp,
	isLexical,
	LocalKind,
	OPERATIONS,
	popsOf,
} from "./hir.ts";
import type { FunctionHir, SealedBody } from "./hir.ts";
import { requireReader } from "./module-require.ts";
import type { ModuleRequires } from "./module-require.ts";
import { DEFAULT_LOCAL } from "./module-syntax.ts";
import type { ProgramBody } from "./module-syntax.ts";
import type { NameTable } from "./names.ts";
import { Context } from "./resident.ts";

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
	/** Where a call says that it is, which is after an object it calls a method of. */
	site: 13,
	/** The variable whose declaration or assignment a function is written in. */
	taker: 14,
	width: 15,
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
	/** A variable that gets values from calls, which can be anything. */
	given: 2097152,
	arrayPattern: 4194304,
} as const;

const Use = { next: 0, target: 1, kind: 2, at: 3, width: 4 } as const;
const Follow = { value: 0, member: 1, call: 2, await: 3, escape: 4, pattern: 5 } as const;
const Frame = { start: 0, links: 1, callable: 2, isRead: 3, width: 4 } as const;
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

/** Operations that drop a value or only test it, so that no other code gets it. */
const TESTS: ReadonlySet<number> = new Set([
	HirOp.Drop,
	HirOp.Complete,
	HirOp.Not,
	HirOp.TypeOf,
	HirOp.Void,
	HirOp.DeleteValue,
	HirOp.Eq,
	HirOp.Ne,
	HirOp.StrictEq,
	HirOp.StrictNe,
	HirOp.If,
	HirOp.WhileBody,
	HirOp.EndDo,
	HirOp.ForTest,
]);

/** What the wrapper of a CommonJS file gives it that counts wherever a function names it. */
const WRAPPER = Flag.require | Flag.module | Flag.filename;

/** Names with which a function can have a loader or a request of its own. */
const SITE_NAMES: ReadonlySet<string> = new Set([
	"createRequire",
	"getBuiltinModule",
	"require",
	"Worker",
]);

/**
 * Whether a function or one in it has something that counts whatever the names around it are. That
 * is the same for each version of the module that has its body.
 */
const sites = new WeakMap<SealedBody, boolean>();

/** Properties of a `require` that lead to no loader. */
const REQUIRE_DATA: ReadonlySet<string> = new Set(["cache", "extensions", "main"]);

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
	/** How many bodies it read, counting that of the module. */
	bodies: number;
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
	root: ProgramBody,
	functions: ReadonlyArray<FunctionHir & { readonly start: number }>,
	names: NameTable,
	scope: ReadonlyMap<string, ModuleBinding>,
	lines: Int32Array,
	options: {
		readonly commonJS: boolean;
		readonly runtimeSource: boolean;
		/** Whether it's a script, which has no place whose modules a `require` could find. */
		readonly script: boolean;
		readonly possibleLoaders: boolean;
		readonly meta: boolean;
		readonly workers: boolean;
		readonly requireSites?: ModuleRequires;
		/** The names that other modules get, by where the module exports them. */
		readonly exported: ReadonlyArray<{
			readonly local: string;
			readonly read: number;
			readonly isDeclared: boolean;
		}>;
		/** The host exports that the module passes on without a variable. */
		readonly reexported: ReadonlyArray<{ readonly slot: number; readonly read: number }>;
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
	/** By a variable from around them: the functions that are read once that has a loader. */
	const waitingFor = new Map<number, Array<number>>();
	const operands = new Words();
	/** Where the source of each operand starts. */
	const starts = new Words();
	/** The patterns whose targets come next, as they come before their value. */
	const patterns = new Words();
	/** The functions that no declaration or assignment has taken yet. */
	const waiting = new Words();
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
	const resolved: Array<{ specifier: string; at: number }> = [];
	const literals = new Map<number, string>();
	const createdRequires = new Map<number, string>();
	const createdImports = new Map<string, number>();
	/** The requests that `import.meta.resolve` gets, or a `resolve` that can turn out to be it. */
	const metaRequests: Array<number> = [];
	const workerRequests: Array<WorkerRequest & { readonly order: number }> = [];
	const created: Array<{ base: string | undefined; resolve: boolean; forward: number }> =
		[];
	const createdIds = new Map<string, number>();
	const reached = new Set<number>();
	/** The variables that their own declarations export, which others have as soon as those do. */
	const exportedSlots = new Map<number, number>();
	let passedWrapper = false;
	/** Whether a `var` of the file has given `require` another value in the code read so far. */
	let isReplaced = false;
	/** Whether a function of the file is called `require`, once a request depends on it. */
	let requireIsFunction: boolean | undefined;
	let keptWrapper = false;
	let computed = false;
	let followLookups = false;
	/** Where the operand starts that was taken last. */
	let lowest = 0;
	/** What stands for the function being read, whose callers get what it hands on. */
	let enclosing = 0;
	/** Stands for what takes a function and lets no code call it by a name. */
	const nowhere = value(0);
	const repeated = new Set(root.repeatedVariables?.map(({ slot }) => slot));
	const scriptNames = options.script ? scriptVariables() : undefined;

	addBody(root, 0, 0, 0);
	for (const written of functions) addBody(written, written.start, 0, 0);
	collect(root, 0);
	const outermost = bodies.length;
	for (let index = 1; index < bodies.length; index++)
		if (index >= outermost || isNeeded(index)) collect(bodies[index]!, index);
	// What the module exports is in none of its functions.
	enclosing = 0;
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
	const resolvedFiles = new Map<string, ImportRecord>();
	for (const { specifier, at } of resolved.sort((left, right) => left.at - right.at))
		if (!files.has(specifier))
			resolvedFiles.set(specifier, {
				...place(at),
				names: [],
				specifier,
				resolveOnly: true,
			});
	for (const { local, read, isDeclared } of options.exported) {
		const isHost = scope.get(local)?.kind === "host";
		const slot = isHost ? moduleSlot(names.intern(local)) : shared.get(local);
		if (slot === undefined) continue;
		if (isDeclared) {
			exportedSlots.set(slot, read);
			continue;
		}
		const node = value(read);
		follow(slot, node);
		handOn(node);
	}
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
	for (const { slot, read } of options.reexported) {
		const loader = hostLoader(slot);
		if (loader !== 0 && escapes(loader)) recordComputed(read);
	}
	for (const node of named.sort(outsideIn)) start(node, namedLoader(text(node)));
	if (followLookups)
		for (const name of ["process", "globalThis", "global"]) {
			if (scope.has(name)) continue;
			const slot = shared.get(name);
			if (slot !== undefined)
				start(slot, name === "process" ? Loader.process : Loader.global, true);
		}
	for (const node of dynamic.sort(outsideIn)) {
		const loader = values.get(node, Value.constant);
		if (followLookups || loader !== Loader.importedProcess) start(node, loader);
	}
	for (const node of wrapperLoads.sort(outsideIn)) {
		const loader = values.get(node, Value.constant);
		if (followLookups || loader !== Loader.process) start(node, loader);
	}
	for (let next = 1; next < queue.end; next += 2)
		propagate(queue.get(next), queue.get(next + 1));
	for (const node of workers) reportWorker(node);
	const metaSpecifiers = new Set<string>();
	for (const node of metaRequests.sort(byPosition)) {
		// Only by now it's known which of them are a loader's, whose requests have aliases too.
		const specifier = literals.get(position(node)) ?? literal(node)!;
		if (
			specifier.startsWith(ALIAS_REQUEST_PREFIX) ||
			/^(?:#|@|[A-Za-z0-9_])[^\s:]*$/u.test(specifier)
		)
			metaSpecifiers.add(specifier);
	}
	return {
		createdRequires,
		literals,
		metaSpecifiers: [...metaSpecifiers],
		workerRequests: workerRequests
			.sort((left, right) => left.order - right.order)
			.map(({ order: _order, ...request }) => request),
		imports: [...files.values(), ...resolvedFiles.values()],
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

	/**
	 * Whether a function has something that counts, or a name from around it that gives it that.
	 * Without either, only a loader that gets to one of those names can make a difference in it.
	 */
	function isNeeded(index: number): boolean {
		const written = bodies[index]!;
		if (hasSite(written, names)) return true;
		const reader = new BodyReader(written.body, names);
		const frame = (index + 1) * Frame.width;
		const count = reader.header(Header.outers);
		for (let outer = 0; outer < count; outer++) {
			const slot = binding(reader, frame, ~outer);
			if (
				(flags(slot) & WRAPPER) !== 0 ||
				values.get(slot, Value.path) !== 0 ||
				pathOf(values.get(slot, Value.constant)) !== undefined
			)
				return true;
		}
		if (tracksLoaders)
			for (let outer = 0; outer < count; outer++) {
				const slot = binding(reader, frame, ~outer);
				const waiting = waitingFor.get(slot);
				if (waiting === undefined) waitingFor.set(slot, [index]);
				else waiting.push(index);
			}
		return false;
	}

	/** Reads the functions that have `slot` from around them, as a loader is about to get there. */
	function readWaiting(slot: number): void {
		const waiting = waitingFor.get(slot);
		if (waiting === undefined) return;
		waitingFor.delete(slot);
		for (const outermost of waiting) {
			const frame = (outermost + 1) * Frame.width;
			// Another of its names had a loader before.
			if (frames.get(frame, Frame.isRead) !== 0) continue;
			const inner = bodies.length;
			collect(bodies[outermost]!, outermost);
			for (let index = inner; index < bodies.length; index++)
				collect(bodies[index]!, index);
		}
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

	/** By position, with an expression ahead of the one that it starts with. */
	function outsideIn(left: number, right: number): number {
		return byPosition(left, right) || right - left;
	}

	function give(node: number, at: number): void {
		operands.push(node);
		starts.push(at);
	}

	function take(): number {
		lowest = starts.pop();
		return operands.pop();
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
			const kind = reader.localKind(operand);
			if (
				// Only a `var` of its name makes a variable of a parameter of the wrapper.
				(operand < reader.header(Header.parameters) &&
					!(root && repeated.has(operand))) ||
				// The object of the arguments is at the start of its function, unlike a `var` for it.
				(kind === LocalKind.arguments && reader.localPosition(operand) === 0) ||
				kind === LocalKind.function ||
				kind === LocalKind.blockFunction ||
				kind === LocalKind.self
			)
				traits |= Flag.given;
			if (root && options.commonJS) {
				if (operand === CommonJSParameter.require) traits |= Flag.require;
				if (operand === CommonJSParameter.module) traits |= Flag.module;
				if (operand === CommonJSParameter.__filename && !isDeclared(operand))
					traits |= Flag.filename;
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

	/** The names that a script declares itself, other than those of its functions. */
	function scriptVariables(): Set<string> {
		const found = new Set(root.shared?.variables.map((name) => names.text(name)));
		const reader = new BodyReader(root.body, names);
		for (let slot = 0; slot < reader.header(Header.locals); slot++)
			if (reader.isOwnLocal(slot) && isLexical(reader.localKind(slot)))
				found.add(reader.bindingName(slot));
		return found;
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

	/** Reads a property of the innermost pattern, whose key has no name if it's computed. */
	function patternProperty(name: number, at: number): void {
		if (!tracksLoaders) return;
		const pattern = patterns.get(patterns.end - 1);
		const node = value(at, 0, name - 1);
		if (namedLoader(text(node)) !== 0) named.push(node);
		values.set(pattern, Value.receiver, node);
		follow(pattern, node, Follow.member);
	}

	/** Whether the key at `at` is written as a number, which counts as a computed one. */
	function isNumberKey(name: string, at: number): boolean {
		return /^(?:\d|Infinity$)/.test(name) && /[\d.]/.test(options.source().charAt(at));
	}

	/** Whether the `EndLogical` of the operator at the current one is that of `&&=` and the like. */
	function isAssignment(reader: BodyReader, distance: number): boolean {
		const { pc } = reader;
		reader.seek(pc + distance);
		const isLogical = reader.op === HirOp.EndLogical && reader.operand === 1;
		reader.seek(pc);
		return isLogical;
	}

	/** Whether the assignment at the current operation is that of the head of a loop. */
	function isInHead(reader: BodyReader): boolean {
		const { pc } = reader;
		reader.seek(pc - 1);
		if (reader.op === HirOp.BindingName) reader.seek(pc - 2);
		const { op } = reader;
		reader.seek(pc);
		return op === HirOp.LoopValue;
	}

	function store(
		reader: BodyReader,
		frame: number,
		at: number,
		isParameter: boolean,
	): void {
		const { op, operand } = reader;
		const input = take();
		const from = lowest;
		if ((flags(input) & (Flag.require | Flag.module)) !== 0) {
			if (op === HirOp.InitializeBinding && (flags(input) & Flag.kept) !== 0)
				keptWrapper = true;
			else passedWrapper = true;
		}
		const to = binding(reader, frame, operand);
		if (op === HirOp.InitializeBinding && (flags(to) & Flag.require) !== 0)
			isReplaced = true;
		if (isParameter) values.set(to, Value.flags, flags(to) | Flag.given);
		if (patterns.end === 1 && !isParameter)
			takeFunctions(from, op === HirOp.DeclareFunction || isVariable(to) ? to : nowhere);
		if (op === HirOp.WriteBinding && isAssignment(reader, 1)) handOn(input);
		else if ((flags(input) & Flag.functionValue) !== 0) follow(input, to);
		else if (text(to) === DEFAULT_LOCAL) follow(input, 0, Follow.escape, from);
		else if (isVariable(to)) follow(input, to);
		else follow(input, 0, Follow.escape, at);
		if (
			options.workers &&
			op === HirOp.InitializeBinding &&
			operand >= 0 &&
			reader.localKind(operand) === LocalKind.const
		)
			values.set(to, Value.constant, input);
		// The head of a loop also counts as a read of the variable that it assigns.
		if (op === HirOp.WriteBinding && isInHead(reader)) handOn(same(to, at));
		if (op === HirOp.SetBinding) take();
		if (op === HirOp.SetBinding || op === HirOp.WriteBinding) give(same(input, at), at);
	}

	/** Whether the file declares the name of a parameter of its wrapper again. */
	function isDeclared(parameter: number): boolean {
		return repeated.has(parameter) || isFunction(parameter);
	}

	/** Whether a function of the file has the name of a parameter of its wrapper. */
	function isFunction(parameter: number): boolean {
		// The declaration can come after the uses, as it is made before all of them.
		const reader = requireReader(root.body, names, options.requireSites?.get(root.body));
		while (reader.next())
			if (reader.op === HirOp.DeclareFunction && reader.operand === parameter) return true;
		return false;
	}

	/**
	 * What a call of the wrapper's `require` asks for. Once a declaration has given that name
	 * another value it can be any function, which has to get the text as it is written.
	 */
	function wrapperRequest(request: string): string {
		const aliased = aliasedRequest(options.aliases, request, "require");
		if (aliased === request || isReplaced) return request;
		requireIsFunction ??= isFunction(CommonJSParameter.require);
		return requireIsFunction ? request : aliased;
	}

	/** Whether all values of a variable come from its declaration and assignments in the module. */
	function isVariable(slot: number): boolean {
		return (
			(flags(slot) & Flag.given) === 0 &&
			((flags(slot) & Flag.moduleSlot) === 0 ||
				(scriptNames?.has(text(slot)!) ??
					scope.get(text(slot)!)?.kind === "module-lexical"))
		);
	}

	/** The value of an expression that gives `input`, but isn't the name or literal itself. */
	function same(input: number, at: number): number {
		if (input === 0) return 0;
		const node = value(at);
		follow(input, node);
		return node;
	}

	/** Gives the functions in what `at` starts to what is declared or assigned there. */
	function takeFunctions(at: number, taker: number): void {
		while (waiting.end > 1 && position(waiting.get(waiting.end - 1)) >= at)
			values.set(waiting.pop(), Value.taker, taker);
	}

	/** What callers of `callable` use: a variable, or else the function if it's called there. */
	function calledAs(callable: number): number {
		let at = callable;
		while ((flags(at) & Flag.functionValue) !== 0) at = values.get(at, Value.taker);
		return at;
	}

	function storeMember(input: number, at: number): void {
		takeFunctions(at, nowhere);
		if ((flags(input) & (Flag.require | Flag.module)) !== 0) passedWrapper = true;
		follow(input, 0, Follow.escape, at);
		give(same(input, at), at);
	}

	function collect(written: FunctionHir, index: number): void {
		const reader = requireReader(
			written.body,
			names,
			options.requireSites?.get(written.body),
		);
		const frame = (index + 1) * Frame.width;
		frames.set(frame, Frame.isRead, 1);
		if (options.work !== undefined) options.work.bodies++;
		if (index > 0 && index <= functions.length)
			frames.set(
				frame,
				Frame.callable,
				moduleSlot(reader.tableName(reader.header(Header.name))),
			);
		const origin = frames.get(frame, Frame.start);
		enclosing = frames.get(frame, Frame.callable);
		let inParameters = false;
		waiting.end = 1;
		operands.end = 1;
		starts.end = 1;
		patterns.end = 1;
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
				case HirOp.PeekBinding:
				case HirOp.CalleeBinding:
				case HirOp.EscapedCalleeBinding:
					give(read(binding(reader, frame, operand), at), at);
					break;
				case HirOp.Link:
					links.push(binding(reader, frame, operand));
					break;
				case HirOp.Function: {
					const node = value(at, Flag.functionValue);
					addBody(written.functions[operand]!, at, captured, node);
					captured = links.end;
					waiting.push(node);
					give(node, at);
					break;
				}
				case HirOp.String:
					give(value(at, Flag.literal, reader.tableName(operand)), at);
					break;
				case HirOp.BeginParameters:
					inParameters = true;
					break;
				case HirOp.EndParameters:
					inParameters = false;
					break;
				case HirOp.Pattern: {
					const pattern = value(at);
					give(pattern, at);
					patterns.push(pattern);
					break;
				}
				case HirOp.ArrayPattern:
					values.set(patterns.get(patterns.end - 1), Value.flags, Flag.arrayPattern);
					break;
				case HirOp.PatternName:
				case HirOp.PatternKey: {
					const name = reader.tableName(operand);
					patternProperty(isNumberKey(names.text(name), at) ? 0 : name + 1, at);
					break;
				}
				case HirOp.ComputedPatternKey: {
					const key = take();
					handOn(key);
					patternProperty(
						(flags(key) & Flag.literal) !== 0 ? values.get(key, Value.name) : 0,
						options.source().lastIndexOf("[", at - 1),
					);
					break;
				}
				case HirOp.PatternElement:
					give(values.get(patterns.get(patterns.end - 1), Value.receiver), at);
					break;
				case HirOp.PatternRest:
					patternProperty(0, at);
					give(0, at);
					break;
				case HirOp.PatternSource:
					patterns.pop();
					break;
				case HirOp.EndPattern: {
					const input = take();
					const pattern = take();
					if ((flags(input) & Flag.kept) !== 0) keptWrapper = true;
					else if ((flags(input) & (Flag.require | Flag.module)) !== 0)
						passedWrapper = true;
					follow(input, pattern, Follow.pattern);
					if (patterns.end === 1 && !inParameters) takeFunctions(lowest, nowhere);
					give(same(input, lowest), lowest);
					break;
				}
				case HirOp.EndDefault:
					// Leaves the element, as a default never is the value that a name follows.
					handOut(take());
					break;
				case HirOp.ImportMeta:
					give(value(at, Flag.meta), at);
					break;
				case HirOp.NamedTarget: {
					const object = take();
					const start = Math.min(at, lowest);
					member(object, reader.tableName(operand) + 1, true, start, false);
					give(0, start);
					break;
				}
				case HirOp.GetNamed:
				case HirOp.PeekNamed:
				case HirOp.GetElement:
				case HirOp.ElementMethod:
				case HirOp.PeekElement:
				case HirOp.DeleteProperty: {
					const isNamed = op === HirOp.GetNamed || op === HirOp.PeekNamed;
					const key = isNamed ? reader.tableName(operand) + 1 : elementKey();
					const object = take();
					const start = Math.min(at, lowest);
					const node = member(object, key, isNamed, start);
					// What still needs the object or the key only stores to them or calls with them.
					if (
						op !== HirOp.GetNamed &&
						op !== HirOp.GetElement &&
						op !== HirOp.DeleteProperty
					)
						give(0, start);
					if (op === HirOp.PeekElement) give(0, at);
					give(op === HirOp.DeleteProperty ? 0 : node, start);
					break;
				}
				case HirOp.SetNamed: {
					const input = take();
					take();
					storeMember(input, Math.min(at, lowest));
					break;
				}
				case HirOp.SetElement: {
					const input = take();
					const key = elementKey();
					const object = take();
					const start = Math.min(at, lowest);
					member(object, key, false, start, false);
					storeMember(input, start);
					break;
				}
				case HirOp.AssignNamed:
				case HirOp.AssignElement:
					handOut(take());
					take();
					if (op === HirOp.AssignElement) take();
					give(0, lowest);
					break;
				case HirOp.Call:
				case HirOp.CallMethod:
				case HirOp.Construct:
				case HirOp.SpreadCall:
				case HirOp.SpreadMethod:
				case HirOp.SpreadConstruct:
					callSite(op, operand, at);
					break;
				case HirOp.InitializeBinding:
				case HirOp.DeclareFunction:
				case HirOp.SetBinding:
				case HirOp.WriteBinding:
					store(reader, frame, at, inParameters && op === HirOp.InitializeBinding);
					break;
				case HirOp.Comma: {
					const result = take();
					take();
					const start = Math.min(at, lowest);
					const traits = flags(result);
					const name =
						(traits & (Flag.identifier | Flag.named)) === 0
							? 0
							: values.get(result, Value.name);
					const kept = traits & (Flag.require | Flag.module);
					const node =
						result === 0
							? 0
							: value(
									start,
									Flag.sequence | (kept === 0 ? 0 : kept | Flag.kept),
									name - 1,
								);
					follow(result, node);
					give(node, start);
					break;
				}
				case HirOp.Add: {
					const right = take();
					const left = take();
					const start = Math.min(at, lowest);
					handOut(left);
					handOut(right);
					const path = options.workers
						? childPath(left, literal(sourceValue(right)))
						: undefined;
					reportWorkerPath(path, start);
					give(pathValue(path, start), start);
					break;
				}
				case HirOp.Template:
					give(options.workers ? value(at, Flag.template) : 0, at);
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
				case HirOp.EndTemplateExpression: {
					const input = take();
					handOut(input);
					const template = operands.get(operands.end - 1);
					if ((flags(template) & Flag.template) !== 0) {
						values.set(template, Value.receiver, input);
						values.set(template, Value.argc, values.get(template, Value.argc) + 1);
					}
					break;
				}
				case HirOp.EndTemplate: {
					const template = take();
					const tail = values.get(template, Value.args);
					const path =
						values.get(template, Value.argc) === 1 &&
						(text(template) ?? "") === "" &&
						tail !== 0
							? childPath(values.get(template, Value.receiver), names.text(tail - 1))
							: undefined;
					reportWorkerPath(path, lowest);
					give(pathValue(path, lowest), lowest);
					break;
				}
				case HirOp.And:
				case HirOp.Or:
				case HirOp.Coalesce: {
					const left = take();
					const assigns = isAssignment(reader, operand);
					if (assigns) handOut(left);
					conditionals.push(assigns || op === HirOp.And ? 0 : left);
					break;
				}
				case HirOp.Choose:
					take();
					break;
				case HirOp.Otherwise:
					conditionals.push(take());
					break;
				case HirOp.EndLogical:
				case HirOp.EndChoose: {
					const no = take();
					const yes = conditionals.pop();
					const kept = (flags(no) | flags(yes)) & (Flag.require | Flag.module);
					const node = value(at, kept === 0 ? 0 : kept | Flag.kept);
					// The result of `&&=` and the like is that of a store, which already is one.
					if (op !== HirOp.EndLogical || operand !== 1) {
						follow(no, node);
						follow(yes, node);
					}
					give(node, at);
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
						give(node, at);
					} else give(0, at);
					break;
				}
				case HirOp.Await: {
					const input = take();
					if ((flags(input) & (Flag.require | Flag.module)) !== 0) passedWrapper = true;
					const node = input === 0 ? 0 : value(at);
					follow(input, node, Follow.await, input === 0 ? at : position(input));
					give(node, at);
					break;
				}
				// These leave the value on top as it is.
				case HirOp.FastMethodName:
				case HirOp.ArrayMethodText:
				case HirOp.SpreadCallText:
				case HirOp.BindingName:
				case HirOp.DefaultValue:
				case HirOp.TemplateExpression:
				case HirOp.Using:
				case HirOp.AwaitUsing:
				case HirOp.Chain:
				case HirOp.ChainLink:
				case HirOp.EndChain:
				case HirOp.EndMethodChain:
					break;
				default: {
					const effect = OPERATIONS[op]!;
					const isTest = TESTS.has(op);
					let start = at;
					for (let count = popsOf(effect, operand); count > 0; count--) {
						const input = take();
						if (!isTest) handOut(input);
						start = Math.min(start, lowest);
					}
					for (let result = 0; result < effect.pushes; result++) give(0, start);
				}
			}
		}
		takeFunctions(0, enclosing);
	}

	/** Takes a computed key, and gives its name if it's a literal, as `Value.name` has it. */
	function elementKey(): number {
		const key = take();
		handOn(key);
		return (flags(key) & Flag.literal) !== 0 ? values.get(key, Value.name) : 0;
	}

	function member(
		object: number,
		name: number,
		isNamed: boolean,
		at: number,
		isRead = true,
	): number {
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
		const node = value(at, traits, name - 1);
		values.set(node, Value.receiver, object);
		values.set(node, Value.owner, enclosing);
		if (isNamed && meta) {
			if ((traits & Flag.metaFile) !== 0) values.set(node, Value.path, 1);
			if (key === "dirname") values.set(node, Value.path, 2);
		}
		if (loader !== 0 && isRead) named.push(node);
		follow(object, node, Follow.member);
		return node;
	}

	function callSite(op: number, count: number, at: number): void {
		const construct = op === HirOp.Construct || op === HirOp.SpreadConstruct;
		if (op === HirOp.Construct) take();
		const from = Math.max(1, operands.end - count);
		const argument = count === 0 ? 0 : operands.get(from);
		const callee = from === 1 ? 0 : operands.get(from - 1);
		for (let index = from; index < operands.end; index++) {
			handOut(operands.get(index));
		}
		const calleeFlags = flags(callee);
		const worker = options.workers && workerCandidate(callee, argument, construct, count);
		const isMethod = op === HirOp.CallMethod || op === HirOp.SpreadMethod;
		const start = Math.min(at, starts.get(Math.max(0, from - (isMethod ? 2 : 1))));
		const node =
			callee === 0 && !worker ? 0 : value(start, construct ? Flag.construct : 0);
		if (!construct && (calleeFlags & Flag.functionValue) !== 0)
			values.set(callee, Value.owner, node);
		if (node !== 0) {
			const first = args.reserve(count);
			for (let index = 0; index < count; index++)
				args.set(first + index, 0, operands.get(from + index));
			values.set(node, Value.args, first);
			values.set(node, Value.argc, count);
			values.set(node, Value.receiver, callee);
			values.set(node, Value.site, at);
		}
		operands.end = starts.end = Math.max(1, from - (isMethod ? 2 : 1));
		give(node, start);
		if (construct) {
			if (worker) addWorker(node);
			handOut(callee);
			return;
		}
		const request = literal(argument);
		if (options.commonJS) {
			if (
				(calleeFlags & (Flag.require | Flag.module)) !== 0 &&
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
					const aliased = wrapperRequest(request);
					rewrite(argument, aliased);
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
							? wrapperRequest(request)
							: request;
					rewrite(argument, aliased);
					resolved.push({ specifier: aliased, at: requestedAt });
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
			rewrite(argument, aliased);
			if ((calleeFlags & Flag.computedMetaResolve) === 0) metaRequests.push(argument);
		}
		if (isMethod && text(callee) === "valueOf")
			follow(values.get(callee, Value.receiver), node);
		follow(callee, node, Follow.call);
		// A path can come from the request of a `resolve`, which has its alias by now.
		if (worker) addWorker(node);
	}

	/** Makes the literal `request` ask for `aliased`, here and in the code. */
	function rewrite(request: number, aliased: string): void {
		if (aliased === literal(request)) return;
		literals.set(position(request), aliased);
		values.set(request, Value.name, names.intern(aliased) + 1);
	}

	function addWorker(call: number): void {
		const path = callPath(call);
		if (path !== undefined) values.set(call, Value.path, rememberPath(path));
		workers.push(call);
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

	/** Something takes `node` that isn't followed. */
	function handOn(node: number): void {
		if (node !== 0) follow(node, enclosing, Follow.escape, position(node));
	}

	/** Also counts the module's own `require` as passed on, which a key of a member isn't. */
	function handOut(node: number): void {
		if ((flags(node) & (Flag.require | Flag.module)) !== 0) passedWrapper = true;
		handOn(node);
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
		const isSlot = (flags(node) & Flag.slot) !== 0;
		const exportedAt = isSlot ? exportedSlots.get(node) : undefined;
		if (exportedAt !== undefined && escapes(loader)) recordComputed(exportedAt);
		const pending = isSlot ? queue : work;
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
		readWaiting(slot);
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
				// Only a direct call of `require.resolve` counts.
				if (created[loader - Loader.created]?.resolve !== true) push(to, loader);
				break;
			case Follow.member:
				readMember(from, to, loader);
				break;
			case Follow.pattern:
				if (isObject(loader) && (flags(to) & Flag.arrayPattern) === 0) push(to, loader);
				else if (escapes(loader)) recordComputed(position(to));
				break;
			case Follow.call:
				push(to, load(loader, to));
				break;
			case Follow.await:
				if (loader === Loader.importedModule || loader === Loader.importedProcess)
					push(to, loader === Loader.importedModule ? Loader.module : Loader.process);
				else if (escapes(loader)) recordComputed(uses.get(use, Use.at));
				break;
			case Follow.escape:
				escape(loader, to, uses.get(use, Use.at));
				break;
		}
	}

	/** Hands a loader on at `at`, which callers of `callable` can then get to. */
	function escape(loader: number, callable: number, at: number): void {
		if (!escapes(loader)) return;
		recordComputed(at);
		const route = created[loader - Loader.created];
		if (route?.base !== undefined)
			push(calledAs(callable), createdLoader(route.base, false, 0));
	}

	function readMember(from: number, to: number, loader: number): void {
		const key = text(to);
		if (isObject(loader)) {
			if (key !== undefined) push(to, propertyOf(loader, key));
			else if (loader !== Loader.global) recordComputed(position(to));
			return;
		}
		if (loader === Loader.importedModule || loader === Loader.importedProcess) {
			recordComputed(position(from));
			return;
		}
		// A call of `valueOf` gives the loader itself, and the function alone gives nothing.
		if (key === "valueOf") return;
		const route = created[loader - Loader.created];
		if (route !== undefined && key !== undefined && REQUIRE_DATA.has(key)) return;
		if (route !== undefined && key === "resolve") {
			if (route.forward < 0 && !route.resolve) push(to, createdLoader(route.base, true));
			return;
		}
		escape(loader, values.get(to, Value.owner), position(from));
	}

	function arg(call: number, index: number): number {
		return index < values.get(call, Value.argc)
			? args.get(values.get(call, Value.args) + index)
			: 0;
	}

	/** Whether a loader is only a property of it. */
	function isObject(loader: number): boolean {
		return (
			loader === Loader.module ||
			loader === Loader.prototype ||
			loader === Loader.process ||
			loader === Loader.global
		);
	}

	function propertyOf(loader: number, key: string): number {
		if (loader === Loader.module && key === "createRequire") return Loader.factory;
		if (loader === Loader.module && (key === "Module" || key === "default"))
			return Loader.module;
		if (loader === Loader.module && key === "prototype") return Loader.prototype;
		if (loader === Loader.prototype && key === "constructor") return Loader.module;
		if (loader === Loader.process && key === "getBuiltinModule") return Loader.lookup;
		if (loader === Loader.process && key === "default") return Loader.process;
		if (loader === Loader.global && key === "process") return Loader.process;
		if (loader === Loader.global && (key === "globalThis" || key === "global"))
			return Loader.global;
		return 0;
	}

	function escapes(loader: number): boolean {
		const route = created[loader - Loader.created];
		return (
			loader !== Loader.global &&
			loader !== Loader.process &&
			(route === undefined || (route.forward < 0 && !route.resolve))
		);
	}

	function place(at: number) {
		const { line, column } = locate(lines, at);
		return { line, column: column + 1 };
	}

	function load(loader: number, call: number): number {
		const route = created[loader - Loader.created];
		const argument = arg(call, Math.max(0, route?.forward ?? 0));
		const start = position(values.get(call, Value.receiver));
		const request = literal(argument);
		if (loader === Loader.factory) {
			const base = options.script
				? undefined
				: (request ??
					((flags(argument) & (Flag.metaFile | Flag.filename)) !== 0 ? "" : undefined));
			if (base !== undefined) createdRequires.set(values.get(call, Value.site), base);
			return createdLoader(base);
		}
		if (
			loader === Loader.importedModule ||
			loader === Loader.importedProcess ||
			loader === Loader.module ||
			loader === Loader.prototype
		)
			recordComputed(start);
		if (loader !== Loader.lookup && route === undefined) return 0;
		if (request === undefined) {
			if (route?.resolve !== true) recordComputed(start);
			const binding = values.get(argument, Value.binding);
			const owner = values.get(binding, Value.owner);
			if (route?.base !== undefined && !route.resolve && owner !== 0)
				push(
					// A function that is called right where it's written has that call for its owner.
					values.get(owner, Value.owner) === 0 ? calledAs(owner) : owner,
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
			const value = route?.resolve === true ? 0 : hostLoader(builtin);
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
		const at =
			construct || callee === 0 ? values.get(call, Value.site) : position(callee);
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

/** Whether `sites` has it for a function. It looks at each function in it only once. */
function hasSite(written: FunctionHir, names: NameTable): boolean {
	let has = sites.get(written.body);
	if (has === undefined) {
		const pending = [written];
		for (const { functions } of pending)
			for (const inner of functions) pending.push(inner);
		has = pending.some((inner) => hasOwnSite(inner, names));
		sites.set(written.body, has);
	}
	return has;
}

function hasOwnSite(
	{ body, context = Context.importMeta }: FunctionHir,
	names: NameTable,
): boolean {
	if ((context & Context.importMeta) !== 0) return true;
	const reader = new BodyReader(body, names);
	for (let index = 0; index < reader.header(Header.names); index++)
		if (SITE_NAMES.has(reader.name(index))) return true;
	while (reader.next()) {
		const { op, operand } = reader;
		// Whether its object is an `import.meta` that a variable has isn't known.
		if (op === HirOp.GetNamed || op === HirOp.PeekNamed) {
			if (reader.name(operand) === "resolve") return true;
		} else if (op === HirOp.ImportLiteral) {
			const module = canonicalHostSpecifier(reader.name(operand));
			if (hostLoader(hostImportSlot(module, NODE_HOST_NAMESPACE)) !== 0) return true;
		}
	}
	return false;
}

function namedLoader(name: string | undefined): number {
	return name === "createRequire"
		? Loader.factory
		: name === "getBuiltinModule"
			? Loader.lookup
			: 0;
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

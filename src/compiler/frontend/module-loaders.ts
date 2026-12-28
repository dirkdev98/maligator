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
	FieldKind,
	Header,
	HirOp,
	isLexical,
	LocalKind,
	MemberKind,
	OPERATIONS,
	operationSet,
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
	/** Gives a field its value, so no code calls it. Its owner is the function with the class. */
	field: 16384,
	possibleMetaResolve: 32768,
	named: 65536,
	template: 131072,
	construct: 262144,
	sequence: 524288,
	functionValue: 1048576,
	/** A variable that gets values from calls, which can be anything. */
	given: 2097152,
	arrayPattern: 4194304,
	/** The text of a template, which the code has in another form than a string. */
	text: 8388608,
	sum: 16777216,
	/** The object of an assignment to a property, which is its receiver. */
	target: 33554432,
	/** A property whose key is a constant that isn't written as its name or a string. */
	constantKey: 67108864,
	/** What can also have a value that nothing here stands for. */
	mixed: 134217728,
	pattern: 268435456,
} as const;

const Use = { next: 0, target: 1, kind: 2, at: 3, source: 4, width: 5 } as const;
/**
 * What becomes of a value. An argument, a result, what a property is set to and what a pattern
 * takes apart also leave the code that is followed, so each of them counts as an escape too.
 */
const Follow = {
	value: 0,
	member: 1,
	call: 2,
	await: 3,
	escape: 4,
	pattern: 5,
	argument: 6,
	result: 7,
	property: 8,
} as const;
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

/** What stands for a loader that was made, or for what gives one. */
interface Route {
	/** The file that it finds others from, "" for that of the module. */
	readonly base?: string | undefined;
	/** Whether it only finds files. */
	readonly resolve: boolean;
	/** Which argument of a function the loader in it gets, or -1 for the loader itself. */
	readonly forward: number;
	/** Whether it's the `require` that the wrapper of a CommonJS file gives it. */
	readonly wrapper?: true;
	/** Whether something else can be where it is found. */
	readonly guessed?: true;
	/** The loader that a call of it gives, or that an object has as its `key`. */
	readonly inner?: number;
	readonly key?: string;
	readonly depth?: number;
}

/** How many functions and objects can be around a loader, as each can have itself in it. */
const DEPTH = 3;

/** A request that is written as more than one text only has short ones. */
const SUM_LENGTH = 16;
/** No name or request is longer, while sums of sums double what they are made of. */
const MOST_TEXT = 1 << 20;

/** What a program has of the host without an import that leads to a loader. */
const HOST_OBJECTS: ReadonlySet<string> = new Set(["process", "globalThis", "global"]);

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

const SITES = operationSet([
	HirOp.GetNamed,
	HirOp.PeekNamed,
	HirOp.DynamicImport,
	HirOp.ImportLiteral,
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
		/** Whether an `import()` has a request that isn't written as a string. */
		readonly computedImports: boolean;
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
		/** Whether the module has the name `getBuiltinModule`, also in a string. */
		readonly spellsLookup: () => boolean;
		readonly computed: (at: number) => void;
		/** Links what the `import()` at `at` asks for, which always is `request`. */
		readonly onImport: (at: number, request: string) => void;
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
			!options.computedImports &&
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
	/** The uses of each variable by position, and the last one that was there to sort. */
	const orderedUses = new Map<number, { last: number; uses: Array<number> }>();
	const linked = new Map<string, number>();
	/** How many of the imports `linked` has. */
	let indexed = 0;
	const named: Array<number> = [];
	const dynamic: Array<number> = [];
	const wrapperLoads: Array<number> = [];
	/** The keys of the object literals around, as `Value.name` has them. */
	const keys = new Words();
	const workers: Array<number> = [];
	const paths = ["", ".", ".."];
	const files = new Map<string, ImportRecord>();
	const required: Array<{ text: string; written?: string; at: number; guessed?: true }> =
		[];
	const resolved: Array<{ specifier: string; written?: string; at: number }> = [];
	const literals = new Map<number, string>();
	const createdRequires = new Map<number, string>();
	const createdImports = new Map<string, number>();
	/** The requests that `import.meta.resolve` gets, or a `resolve` that can turn out to be it. */
	const metaRequests: Array<number> = [];
	const workerRequests: Array<WorkerRequest & { readonly order: number }> = [];
	const created: Array<Route> = [];
	const createdIds = new Map<string, number>();
	/** The values that each created loader got to. One set for all of them can get too large. */
	const reached: Array<Set<number>> = [];
	/** The parameters of each function by what its callers use, once the function is read. */
	const parameters = new Map<number, Array<number>>();
	/** Where `bodies` has the function of a value or variable, for the first `placed` of them. */
	const placeOf = new Map<number, number>();
	let placed = 0;
	/** The functions up to this one are read, once an alias can change what a call gets. */
	let checked = 1;
	/** What each value comes from, for the uses before `traced`. */
	const origins = new Map<number, Array<number>>();
	let traced = Use.width;
	/** The values that calls give, once an alias can change what one of those asks for. */
	const calls = new Set<number>();
	/** The request of each `import()` that isn't written as a string, and where the import is. */
	const computedImports: Array<number> = [];
	/** Whether a request that the `require` of the file gets can come from elsewhere in the code. */
	let hasOtherRequest = false;
	/** Properties with the name of a loader that a constant gives. */
	const namedByConstants: Array<number> = [];
	/**
	 * The uses that only add to what a program can load, each with its value and the loader there.
	 * They come last, as nothing they lead to may hide or move what the others find.
	 */
	const later = new Words();
	let isAdding = false;
	/** The variable of the `require` that a CommonJS file gets. */
	let wrapper = 0;
	/** Whether an assignment gives `import.meta.url` or a name for it in CommonJS another value. */
	let changesFile = false;
	let keptFile: boolean | undefined;
	/** The variables of the file that a function assigns, once a request depends on it. */
	let assignedNames: Set<string> | undefined;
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
	/** The computed key that was taken last. */
	let elementAt = 0;
	/** What stands for the function being read, whose callers get what it hands on. */
	let enclosing = 0;
	/** Stands for what takes a function and lets no code call it by a name. */
	const nowhere = value(0);
	/** The value that a variable has without one, which can't be called. */
	const nothing = options.possibleLoaders ? value(0) : 0;
	const repeated = new Set(root.repeatedVariables?.map(({ slot }) => slot));
	const scriptNames = options.script ? scriptVariables() : undefined;
	const siteNames = siteNamesOf(names);

	addBody(root, 0, 0, 0);
	for (const written of functions) addBody(written, written.start, 0, 0);
	collect(root, 0);
	for (let index = 1; index < bodies.length; index++)
		if (isNeeded(index)) collect(bodies[index]!, index);
	// What the module exports is in none of its functions.
	enclosing = 0;
	for (const { text, written, at, guessed } of required.sort(
		(left, right) => left.at - right.at,
	)) {
		if (
			guessed &&
			!passedWrapper &&
			!(keptWrapper && !/^(\.{0,2}\/|\.{1,2}$)/.test(text))
		)
			continue;
		recordRequired(text, written, at, guessed);
	}
	const resolvedFiles = new Map<string, ImportRecord>();
	for (const { specifier, written, at } of resolved.sort(
		(left, right) => left.at - right.at,
	))
		recordResolved(specifier, written, at);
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
	followLookups = tracksLoaders && (named.some(isLookup) || options.spellsLookup());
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
		for (const name of HOST_OBJECTS) {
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
	let next = 1;
	for (; next < queue.end; next += 2) propagate(queue.get(next), queue.get(next + 1));
	isAdding = true;
	for (const node of namedByConstants) start(node, namedLoader(text(node)));
	if (
		wrapper !== 0 &&
		(passedWrapper || keptWrapper || hasOtherRequest) &&
		!isFunction(CommonJSParameter.require)
	)
		start(wrapper, routeOf({ resolve: false, forward: -1, wrapper: true }));
	for (let at = 1; at < later.end; at += 3)
		add(later.get(at), later.get(at + 1), later.get(at + 2));
	drain();
	for (; next < queue.end; next += 2) propagate(queue.get(next), queue.get(next + 1));
	for (let index = 0; index < computedImports.length; index += 2) {
		const request = constantText(computedImports[index]!);
		// The code asks for the text as it is, so an alias of it can't be found.
		if (
			request !== undefined &&
			aliasedRequest(options.aliases, request, "import") === request
		)
			options.onImport(computedImports[index + 1]!, request);
	}
	for (const node of workers) reportWorker(node);
	const metaSpecifiers = new Set<string>();
	for (const node of metaRequests.sort(byPosition)) {
		// Only by now it's known which of them are a loader's, whose requests have aliases too.
		const specifier = literals.get(position(node)) ?? constantText(node);
		if (specifier === undefined) continue;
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
		if (hasSite(written, siteNames)) return true;
		const reader = new BodyReader(written.body, names);
		const frame = (index + 1) * Frame.width;
		const count = reader.header(Header.outers);
		for (let outer = 0; outer < count; outer++)
			if (givesSite(binding(reader, frame, ~outer))) return true;
		if (tracksLoaders)
			for (let outer = 0; outer < count; outer++) {
				const slot = binding(reader, frame, ~outer);
				const waiting = waitingFor.get(slot);
				if (waiting === undefined) waitingFor.set(slot, [index]);
				else waiting.push(index);
			}
		return false;
	}

	/** Whether what a variable always has can count in a function without a site of its own. */
	function givesSite(slot: number): boolean {
		if ((flags(slot) & WRAPPER) !== 0 || values.get(slot, Value.path) !== 0) return true;
		const constant = sourceValue(values.get(slot, Value.constant));
		return (
			constant !== 0 &&
			(values.get(constant, Value.path) !== 0 ||
				((flags(constant) | flags(values.get(constant, Value.receiver))) & Flag.meta) !==
					0 ||
				namedLoader(constantText(constant)) !== 0)
		);
	}

	/** Reads the functions that have `slot` from around them, as a loader is about to get there. */
	function readWaiting(slot: number): void {
		const waiting = waitingFor.get(slot);
		if (waiting === undefined) return;
		waitingFor.delete(slot);
		for (const outermost of waiting) readWithin(outermost);
	}

	/** Reads a function and those in it, unless that has been done. */
	function readWithin(outermost: number): void {
		if (frames.get((outermost + 1) * Frame.width, Frame.isRead) !== 0) return;
		const inner = bodies.length;
		collect(bodies[outermost]!, outermost);
		for (let index = inner; index < bodies.length; index++)
			collect(bodies[index]!, index);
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

	/** The text that a value always is, also if it isn't written as one string. */
	function constantText(node: number, parts = SUM_LENGTH): string | undefined {
		const source = sourceValue(node);
		const traits = flags(source);
		if ((traits & (Flag.literal | Flag.text)) !== 0) return text(source);
		if ((traits & Flag.sum) === 0 || parts === 0) return undefined;
		const left = constantText(values.get(source, Value.receiver), parts - 1);
		const right =
			left === undefined
				? undefined
				: constantText(values.get(source, Value.args), parts - 1);
		return right === undefined || left!.length + right.length > MOST_TEXT
			? undefined
			: left! + right;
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
				if (operand === CommonJSParameter.require) wrapper = slot;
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
				const known = parameters.get(callable);
				if (known === undefined) parameters.set(callable, [slot]);
				else known.push(slot);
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
	function patternProperty(name: number, at: number, constant = 0): void {
		const pattern = patterns.get(patterns.end - 1);
		const node = value(
			at,
			constant === 0 ? 0 : Flag.constantKey,
			(name === 0 ? constant : name) - 1,
		);
		if (namedLoader(text(node)) !== 0)
			(constant === 0 ? named : namedByConstants).push(node);
		values.set(node, Value.receiver, pattern);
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
		if (op === HirOp.InitializeBinding) {
			if ((flags(to) & Flag.require) !== 0) isReplaced = true;
			if ((flags(to) & Flag.filename) !== 0) changesFile = true;
		}
		if (isParameter) values.set(to, Value.flags, flags(to) | Flag.given);
		if (input === 0) values.set(to, Value.flags, flags(to) | Flag.mixed);
		// A class that is a declaration has its name inside, and isn't one to call.
		if (
			patterns.end === 1 &&
			!isParameter &&
			!(op === HirOp.InitializeBinding && at > from)
		)
			takeFunctions(from, op === HirOp.DeclareFunction || isVariable(to) ? to : nowhere);
		if (op === HirOp.WriteBinding && isAssignment(reader, 1)) handOn(input);
		else if ((flags(input) & Flag.functionValue) !== 0) follow(input, to);
		else if (text(to) === DEFAULT_LOCAL) follow(input, 0, Follow.escape, from);
		else if (isVariable(to)) follow(input, to);
		else follow(input, 0, Follow.escape, at);
		if (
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

	/** Whether a function of the file has the name of a parameter of its wrapper. */
	function isFunction(parameter: number): boolean {
		// The declaration can come after the uses, as it is made before all of them.
		const reader = requireReader(root.body, names, options.requireSites?.get(root.body));
		while (reader.next())
			if (reader.op === HirOp.DeclareFunction && reader.operand === parameter)
				return true;
		return false;
	}

	/** Whether an assignment can give a parameter of the wrapper another value. */
	function isAssigned(parameter: number): boolean {
		if (new BodyReader(root.body, names).isAssigned(parameter)) return true;
		if (assignedNames === undefined) {
			assignedNames = new Set();
			const pending = [...root.functions];
			for (const { body, functions } of pending) {
				const reader = new BodyReader(body, names);
				for (let outer = 0; outer < reader.header(Header.outers); outer++)
					if (reader.isAssigned(~outer)) assignedNames.add(reader.bindingName(~outer));
				for (const inner of functions) pending.push(inner);
			}
		}
		return assignedNames.has(new BodyReader(root.body, names).bindingName(parameter));
	}

	/** Whether what names the file of the module still does wherever it's read. */
	function keepsFile(): boolean {
		keptFile ??=
			!changesFile &&
			(!options.commonJS ||
				(!isAssigned(CommonJSParameter.__filename) &&
					!isFunction(CommonJSParameter.__filename)));
		return keptFile;
	}

	function recordRequired(
		request: string,
		written: string | undefined,
		at: number,
		guessed: true | undefined,
	): void {
		const key = fileKey(request, written);
		if (files.has(key) && (guessed || isAdding)) return;
		if (canonicalHostSpecifier(request) === "node:worker_threads")
			options.onHost("node:worker_threads");
		files.set(key, {
			...place(at),
			names: [],
			specifier: `\0require:${key}`,
			require: request,
			...(written === undefined ? {} : { written }),
			...(guessed ? { guessed } : {}),
		});
	}

	/** Has the `resolve` of the wrapper's `require` find the name of a file that isn't loaded. */
	function recordResolved(
		specifier: string,
		written: string | undefined,
		at: number,
	): void {
		const key = fileKey(specifier, written);
		if (files.has(key)) return;
		resolvedFiles.set(key, {
			...place(at),
			names: [],
			specifier,
			...(written === undefined ? {} : { written }),
			resolveOnly: true,
		});
	}

	function fileKey(request: string, written: string | undefined): string {
		return written === undefined ? request : `${request}\0${written}`;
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

	/** Whether it names a built-in, whose name no table can give `resolve` for the text of an alias. */
	function isBuiltinRequest(request: string): boolean {
		const specifier = canonicalHostSpecifier(request);
		return (
			hostImportSlot(specifier, NODE_HOST_NAMESPACE) >= 0 ||
			sourceNodeModule(specifier) !== undefined
		);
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
		while ((flags(at) & Flag.field) !== 0) at = values.get(at, Value.owner);
		while ((flags(at) & Flag.functionValue) !== 0) at = values.get(at, Value.taker);
		return at;
	}

	function storeMember(input: number, object: number, key: number, at: number): void {
		takeFunctions(at, nowhere);
		if ((flags(input) & (Flag.require | Flag.module)) !== 0) passedWrapper = true;
		follow(input, 0, Follow.escape, at);
		keep(input, object, key);
		const property = key === 0 ? undefined : names.text(key - 1);
		if (
			(property === undefined || property === "url" || property === "filename") &&
			(flags(sourceValue(object)) & Flag.meta) !== 0
		)
			changesFile = true;
		give(same(input, at), at);
	}

	/** Has `object` get `input` as a property, whose name is `key` as `Value.name` has it. */
	function keep(input: number, object: number, key: number): void {
		if (object !== 0 && key !== 0) follow(input, object, Follow.property, key);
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
		/** Whether a call of the function gives what it returns. */
		const isPlain =
			(reader.header(Header.flags) & (BodyFlag.async | BodyFlag.generator)) === 0;
		let inParameters = false;
		waiting.end = 1;
		operands.end = 1;
		starts.end = 1;
		patterns.end = 1;
		conditionals.end = 1;
		keys.end = 1;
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
				case HirOp.Undefined:
					give(nothing, at);
					break;
				case HirOp.TemplateString: {
					// The operation is at the text, which a quote comes before.
					const start = at - 1;
					give(value(start, Flag.text, reader.tableName(operand)), start);
					break;
				}
				case HirOp.BeginParameters:
					inParameters = true;
					break;
				case HirOp.EndParameters:
					inParameters = false;
					break;
				case HirOp.Pattern: {
					const pattern = value(at, Flag.pattern);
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
						constantKey(key),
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
					values.set(
						pattern,
						Value.flags,
						flags(pattern) | (flags(sourceValue(input)) & Flag.meta),
					);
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
					const target = object === 0 ? 0 : value(start, Flag.target);
					values.set(target, Value.receiver, object);
					give(target, start);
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
					const constant = key === 0 ? constantKey(elementAt) : 0;
					const object = take();
					const start = Math.min(at, lowest);
					const node = member(object, key, isNamed, start, true, constant);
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
					const target = take();
					storeMember(
						input,
						(flags(target) & Flag.target) === 0 ? 0 : values.get(target, Value.receiver),
						reader.tableName(operand) + 1,
						Math.min(at, lowest),
					);
					break;
				}
				case HirOp.SetElement: {
					const input = take();
					const key = elementKey();
					const object = take();
					const start = Math.min(at, lowest);
					member(object, key, false, start, false);
					storeMember(input, object, key === 0 ? constantKey(elementAt) : key, start);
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
									Flag.sequence |
										(traits & Flag.metaResolve) |
										(kept === 0 ? 0 : kept | Flag.kept),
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
					give(
						path === undefined ? sum(left, right, start) : pathValue(path, start),
						start,
					);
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
					const node = value(
						at,
						(kept === 0 ? 0 : kept | Flag.kept) |
							(no === 0 || yes === 0 ? Flag.mixed : 0),
					);
					// The result of `&&=` and the like is that of a store, which already is one.
					if (op !== HirOp.EndLogical || operand !== 1) {
						follow(no, node);
						follow(yes, node);
					}
					give(node, at);
					break;
				}
				case HirOp.ImportLiteral:
					give(importedHost(reader.name(operand), at), at);
					break;
				case HirOp.DynamicImport: {
					for (let count = operand; count > 0; count--) handOut(take());
					const request = take();
					handOut(request);
					if (request !== 0) computedImports.push(request, at);
					// One with options is of this kind too, also if its request is written out.
					const isWritten = (flags(request) & Flag.literal) !== 0;
					give(isWritten ? importedHost(text(request)!, at) : 0, Math.min(at, lowest));
					break;
				}
				case HirOp.Return: {
					const input = take();
					if ((flags(input) & (Flag.require | Flag.module)) !== 0) passedWrapper = true;
					if (isPlain) follow(input, enclosing, Follow.result, position(input));
					else handOn(input);
					break;
				}
				case HirOp.Member: {
					const input = take();
					if ((operand & 7) === MemberKind.field) {
						values.set(input, Value.flags, flags(input) | Flag.field);
						values.set(input, Value.owner, enclosing);
					}
					handOut(input);
					break;
				}
				case HirOp.Object:
					give(tracksLoaders ? value(at) : 0, at);
					break;
				case HirOp.ObjectField:
				case HirOp.EndObject:
					break;
				case HirOp.ObjectName:
					keys.push(reader.tableName(operand) + 1);
					break;
				case HirOp.ObjectKey: {
					const key = take();
					handOut(key);
					keys.push(
						(flags(key) & Flag.literal) !== 0
							? values.get(key, Value.name)
							: constantKey(key),
					);
					break;
				}
				case HirOp.EndObjectField: {
					const input = take();
					const key = operand === FieldKind.spread ? 0 : keys.pop();
					handOut(input);
					if (operand === FieldKind.data)
						keep(input, operands.get(operands.end - 1), key);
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
		elementAt = key;
		handOn(key);
		return (flags(key) & Flag.literal) !== 0 ? values.get(key, Value.name) : 0;
	}

	/** The name of a key that is written in another way but always is the same, or 0. */
	function constantKey(key: number): number {
		const source = sourceValue(key);
		return (flags(source) & (Flag.literal | Flag.text)) === 0
			? 0
			: values.get(source, Value.name);
	}

	/** The value of an addition, which can be the text of a request. */
	function sum(left: number, right: number, at: number): number {
		const traits = Flag.literal | Flag.text | Flag.sum | Flag.identifier;
		if ((flags(left) & traits) === 0 || (flags(right) & traits) === 0) return 0;
		const node = value(at, Flag.sum);
		values.set(node, Value.receiver, left);
		values.set(node, Value.args, right);
		return node;
	}

	function member(
		object: number,
		written: number,
		isNamed: boolean,
		at: number,
		isRead = true,
		constant = 0,
	): number {
		const name = written === 0 ? constant : written;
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
		let traits = isNamed ? Flag.named : written === name ? 0 : Flag.constantKey;
		if (meta && (key === "url" || key === "filename")) traits |= Flag.metaFile;
		if (key === "resolve") {
			if ((objectFlags & Flag.parameterRequire) !== 0) traits |= Flag.parameterResolve;
			if (
				(objectFlags & (Flag.require | Flag.identifier)) ===
				(Flag.require | Flag.identifier)
			) {
				traits |= Flag.wrapperResolve;
				hasOtherRequest = true;
			}
			if (options.meta)
				traits |= meta ? Flag.metaResolve : isNamed ? Flag.possibleMetaResolve : 0;
		}
		const node = value(at, traits, name - 1);
		values.set(node, Value.receiver, object);
		values.set(node, Value.owner, enclosing);
		if (isNamed && meta) {
			if ((traits & Flag.metaFile) !== 0) values.set(node, Value.path, 1);
			if (key === "dirname") values.set(node, Value.path, 2);
		}
		if (loader !== 0 && isRead) (written === 0 ? namedByConstants : named).push(node);
		follow(object, node, Follow.member);
		return node;
	}

	function callSite(op: number, count: number, at: number): void {
		const construct = op === HirOp.Construct || op === HirOp.SpreadConstruct;
		if (op === HirOp.Construct) take();
		const from = Math.max(1, operands.end - count);
		const argument = count === 0 ? 0 : operands.get(from);
		const callee = from === 1 ? 0 : operands.get(from - 1);
		const calleeFlags = flags(callee);
		const worker = options.workers && workerCandidate(callee, argument, construct, count);
		const isMethod = op === HirOp.CallMethod || op === HirOp.SpreadMethod;
		const start = Math.min(at, starts.get(Math.max(0, from - (isMethod ? 2 : 1))));
		const node =
			callee === 0 && !worker ? 0 : value(start, construct ? Flag.construct : 0);
		if (!construct && (calleeFlags & Flag.functionValue) !== 0)
			values.set(callee, Value.owner, node);
		if (node !== 0) {
			if (options.aliases !== undefined) calls.add(node);
			const first = args.reserve(count);
			for (let index = 0; index < count; index++)
				args.set(first + index, 0, operands.get(from + index));
			values.set(node, Value.args, first);
			values.set(node, Value.argc, count);
			values.set(node, Value.receiver, callee);
			values.set(node, Value.site, at);
			values.set(node, Value.owner, enclosing);
		}
		const isSpread =
			op === HirOp.SpreadCall ||
			op === HirOp.SpreadMethod ||
			op === HirOp.SpreadConstruct;
		for (let index = from; index < operands.end; index++) {
			const input = operands.get(index);
			if ((flags(input) & (Flag.require | Flag.module)) !== 0) passedWrapper = true;
			if (node === 0 || isSpread) handOn(input);
			else follow(input, node, Follow.argument, index - from);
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
			if (
				(calleeFlags & Flag.require) !== 0 &&
				(flags(argument) & (Flag.text | Flag.sum)) !== 0
			)
				hasOtherRequest = true;
			if (request !== undefined) {
				const requestedAt = position(argument);
				if (
					(calleeFlags & (Flag.require | Flag.identifier)) ===
					(Flag.require | Flag.identifier)
				) {
					const aliased = wrapperRequest(request);
					const isKept = aliased !== request && isAssigned(CommonJSParameter.require);
					if (!isKept) rewrite(argument, aliased);
					required.push({
						text: aliased,
						at: requestedAt,
						...(isKept ? { written: request } : {}),
					});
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
					const isOwn = (calleeFlags & Flag.wrapperResolve) !== 0;
					const aliased = isOwn ? wrapperRequest(request) : request;
					const isKept =
						aliased !== request &&
						!isBuiltinRequest(aliased) &&
						isAssigned(CommonJSParameter.require);
					if (!isKept) rewrite(argument, aliased);
					resolved.push({
						specifier: aliased,
						at: requestedAt,
						...(isKept ? { written: request } : {}),
					});
				}
			}
		}
		if (isMetaResolve(callee)) {
			if (request !== undefined)
				rewrite(argument, aliasedRequest(options.aliases, request, "import"));
			if (argument !== 0) metaRequests.push(argument);
		} else if ((calleeFlags & Flag.possibleMetaResolve) !== 0 && request !== undefined)
			metaRequests.push(argument);
		if (isMethod && text(callee) === "valueOf")
			follow(values.get(callee, Value.receiver), node);
		follow(callee, node, Follow.call);
		// A path can come from the request of a `resolve`, which has its alias by now.
		if (worker) addWorker(node);
	}

	/** Whether a value always is what a pattern takes from `import.meta` by one of two names. */
	function isMetaPart(node: number, name: string, other = name): boolean {
		const source = sourceValue(node);
		const key = text(source);
		return (
			(key === name || key === other) &&
			(flags(values.get(source, Value.receiver)) & (Flag.pattern | Flag.meta)) ===
				(Flag.pattern | Flag.meta)
		);
	}

	function isMetaResolve(callee: number): boolean {
		return (
			options.meta &&
			((flags(sourceValue(callee)) & Flag.metaResolve) !== 0 ||
				isMetaPart(callee, "resolve"))
		);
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
		uses.set(use, Use.source, from);
		values.set(from, Value.uses, use);
	}

	/** Something takes `node` that isn't followed. */
	function handOn(node: number): void {
		if (node !== 0) follow(node, enclosing, Follow.escape, position(node));
	}

	/** Also counts the module's own `require` as passed on, which a key of a member isn't. */
	/** What an `import()` of `request` gives, if a loader can be had from that. */
	function importedHost(request: string, at: number): number {
		const loader = hostLoader(
			hostImportSlot(canonicalHostSpecifier(request), NODE_HOST_NAMESPACE),
		);
		if (loader !== Loader.module && loader !== Loader.process) return 0;
		const node = value(at);
		values.set(
			node,
			Value.constant,
			loader === Loader.module ? Loader.importedModule : Loader.importedProcess,
		);
		dynamic.push(node);
		return node;
	}

	function handOut(node: number): void {
		if ((flags(node) & (Flag.require | Flag.module)) !== 0) passedWrapper = true;
		handOn(node);
	}

	function recordComputed(at: number): void {
		if (computed || isAdding) return;
		computed = true;
		options.computed(at);
	}

	function createdLoader(
		base: string | undefined,
		resolve = false,
		forward = -1,
	): number {
		return routeOf({ base, resolve, forward });
	}

	function routeOf(route: Route): number {
		const { base, resolve, forward, wrapper, guessed, inner, key } = route;
		const id = JSON.stringify([base, resolve, forward, wrapper, guessed, inner, key]);
		let loader = createdIds.get(id);
		if (loader === undefined) {
			loader = Loader.created + created.length;
			createdIds.set(id, loader);
			created.push(route);
		}
		return loader;
	}

	/** A loader where something else can be too, so that what it asks for may not be there. */
	function guessedOf(loader: number): number {
		const route = created[loader - Loader.created];
		return route === undefined || route.inner !== undefined || route.guessed
			? loader
			: routeOf({ ...route, guessed: true });
	}

	/** What gives a loader when it's called, or when its property `key` is read. */
	function around(loader: number, key?: string): number {
		const depth = (created[loader - Loader.created]?.depth ?? 0) + 1;
		if (depth > DEPTH) return 0;
		return routeOf({
			resolve: false,
			forward: -1,
			inner: guessedOf(loader),
			...(key === undefined ? {} : { key }),
			depth,
		});
	}

	function push(node: number, loader: number): void {
		if (node === 0 || loader === 0) return;
		if (loader < Loader.created) {
			const seen = values.get(node, Value.seen);
			const bit = 1 << loader;
			if ((seen & bit) !== 0) return;
			values.set(node, Value.seen, seen | bit);
		} else {
			const seen = (reached[loader - Loader.created] ??= new Set());
			if (seen.has(node)) return;
			seen.add(node);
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
		const last = values.get(slot, Value.uses);
		let ordered = orderedUses.get(slot);
		if (ordered?.last !== last) {
			ordered = { last, uses: [] };
			for (let use = last; use !== 0; use = uses.get(use, Use.next))
				ordered.uses.push(use);
			ordered.uses.sort(byUsePosition);
			orderedUses.set(slot, ordered);
		}
		for (const use of ordered.uses) {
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
				if (created[loader - Loader.created]?.resolve !== true) push(to, loader);
				else addLater(from, use, loader);
				break;
			case Follow.member:
				if ((flags(to) & Flag.constantKey) === 0) readMember(from, to, loader, text(to));
				else {
					readMember(from, to, loader, undefined);
					addLater(from, use, loader);
				}
				break;
			case Follow.pattern:
				if ((flags(to) & Flag.arrayPattern) !== 0) {
					if (escapes(loader)) recordComputed(position(to));
				} else if (isObject(loader)) push(to, loader);
				else {
					if (escapes(loader)) recordComputed(position(to));
					addLater(from, use, loader);
				}
				break;
			case Follow.call:
				push(to, load(loader, to));
				if (literal(requestOf(loader, to)) === undefined) addLater(from, use, loader);
				break;
			case Follow.argument:
				escape(loader, values.get(to, Value.owner), position(from));
				addLater(from, use, loader);
				break;
			case Follow.result:
				escape(loader, to, uses.get(use, Use.at));
				addLater(from, use, loader);
				break;
			case Follow.property:
				addLater(from, use, loader);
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

	/** Adds what `use` leads to once all else is found. */
	function addLater(from: number, use: number, loader: number): void {
		if (isAdding) add(from, use, loader);
		else {
			later.push(from);
			later.push(use);
			later.push(loader);
		}
	}

	function add(from: number, use: number, loader: number): void {
		const to = uses.get(use, Use.target);
		switch (uses.get(use, Use.kind)) {
			case Follow.value:
			case Follow.pattern:
				push(to, loader);
				break;
			case Follow.member:
				readMember(from, to, loader, text(to));
				break;
			case Follow.call: {
				const request = constantText(requestOf(loader, to));
				if (request !== undefined) push(to, loadRequest(loader, to, request, false));
				break;
			}
			case Follow.argument: {
				if (loader < Loader.created && isObject(loader)) break;
				const argument = uses.get(use, Use.at);
				for (const callable of functionsOf(values.get(to, Value.receiver))) {
					readCallable(callable);
					for (const slot of parameters.get(callable) ?? [])
						if (values.get(slot, Value.parameter) === argument)
							push(slot, guessedOf(loader));
				}
				break;
			}
			case Follow.result: {
				// A function that is called right where it's written has that call for its owner.
				const call = values.get(to, Value.owner);
				if ((flags(to) & Flag.functionValue) !== 0 && call !== 0)
					push(call, guessedOf(loader));
				else push(calledAs(to), around(loader));
				break;
			}
			case Follow.property: {
				const object = values.get(to, Value.binding);
				push(
					object === 0 ? to : object,
					around(loader, names.text(uses.get(use, Use.at) - 1)),
				);
				break;
			}
		}
	}

	/** Where each value that `node` can have comes from, with those between them. */
	function sourcesOf(node: number): Array<number> {
		for (; traced < uses.end; traced += Use.width) {
			const kind = uses.get(traced, Use.kind);
			if (
				kind !== Follow.value &&
				kind !== Follow.await &&
				kind !== Follow.pattern &&
				kind !== Follow.member
			)
				continue;
			const target = uses.get(traced, Use.target);
			const known = origins.get(target);
			const source = uses.get(traced, Use.source);
			if (known === undefined) origins.set(target, [source]);
			else known.push(source);
		}
		const found = [node];
		const seen = new Set(found);
		for (const target of found)
			for (const source of origins.get(target) ?? [])
				if (!seen.has(source)) {
					seen.add(source);
					found.push(source);
				}
		return found;
	}

	/** What the functions of the module that `callee` can be are called by. */
	function functionsOf(callee: number): Array<number> {
		let sources = sourcesOf(callee);
		// Any function with one of the variables can give it another value.
		while (sources.some((node) => waitingFor.has(node))) {
			for (const node of sources) readWaiting(node);
			sources = sourcesOf(callee);
		}
		return sources.filter(
			(node) =>
				(flags(node) & Flag.functionValue) !== 0 || placeOfCallable(node) !== undefined,
		);
	}

	/** Where `bodies` has the function that `callable` stands for. */
	function placeOfCallable(callable: number): number | undefined {
		if (placed === 0)
			for (const [index, { body }] of functions.entries()) {
				const reader = new BodyReader(body, names);
				placeOf.set(moduleSlot(reader.tableName(reader.header(Header.name))), index + 1);
			}
		for (
			placed = Math.max(placed, functions.length + 1);
			placed < bodies.length;
			placed++
		)
			placeOf.set(frames.get((placed + 1) * Frame.width, Frame.callable), placed);
		return placeOf.get(callable);
	}

	function readCallable(callable: number): void {
		const index = placeOfCallable(callable);
		if (index !== undefined) readWithin(index);
	}

	/** Whether nothing but a loader can be what `callee` is, so that a call of it asks for a file. */
	function isLoader(callee: number, visiting = new Set<number>()): boolean {
		// What only depends on itself gets no value at all.
		if (visiting.has(callee)) return true;
		visiting.add(callee);
		for (const node of sourcesOf(callee)) {
			const traits = flags(node);
			if (node === nothing) continue;
			if ((traits & (Flag.given | Flag.mixed | Flag.functionValue)) !== 0) return false;
			if ((traits & Flag.moduleSlot) !== 0 && (traits & Flag.slot) !== 0) {
				const name = text(node)!;
				const binding = scope.get(name);
				if (binding === undefined ? HOST_OBJECTS.has(name) : binding.kind === "host")
					continue;
				if (binding?.kind !== "module-lexical") return false;
			}
			if (origins.has(node)) continue;
			// What isn't a variable or a property has to be a call that gives a loader.
			const called = values.get(node, Value.receiver);
			if (values.get(node, Value.constant) !== 0 && (traits & Flag.slot) === 0) continue;
			if (called === 0 || !calls.has(node) || !isLoader(called, visiting)) return false;
		}
		return true;
	}

	/** Hands a loader on at `at`, which callers of `callable` can then get to. */
	function escape(loader: number, callable: number, at: number): void {
		if (isAdding || !escapes(loader)) return;
		recordComputed(at);
		const route = created[loader - Loader.created];
		if (route?.base !== undefined)
			push(calledAs(callable), createdLoader(route.base, false, 0));
	}

	function readMember(
		from: number,
		to: number,
		loader: number,
		key: string | undefined,
	): void {
		const route = created[loader - Loader.created];
		if (route?.inner !== undefined) {
			if (route.key === key && key !== undefined) push(to, route.inner);
			return;
		}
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
		if (route !== undefined && key !== undefined && REQUIRE_DATA.has(key)) return;
		if (route !== undefined && key === "resolve") {
			if (route.forward < 0 && !route.resolve)
				push(to, routeOf({ ...route, resolve: true }));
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
			(route === undefined ||
				(route.forward < 0 &&
					!route.resolve &&
					!route.wrapper &&
					route.inner === undefined))
		);
	}

	function place(at: number) {
		const { line, column } = locate(lines, at);
		return { line, column: column + 1 };
	}

	/** The argument of a call that says what the loader called has to find. */
	function requestOf(loader: number, call: number): number {
		return arg(call, Math.max(0, created[loader - Loader.created]?.forward ?? 0));
	}

	function load(loader: number, call: number): number {
		const route = created[loader - Loader.created];
		if (route?.inner !== undefined) return route.key === undefined ? route.inner : 0;
		const argument = requestOf(loader, call);
		const start = position(values.get(call, Value.receiver));
		if (loader === Loader.factory) {
			const base = options.script ? undefined : baseOf(argument);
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
		const request = literal(argument);
		if (request !== undefined) return loadRequest(loader, call, request, true);
		if (route?.resolve !== true && !route?.wrapper) recordComputed(start);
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

	/** Where a loader made with `argument` finds files, if that is known. */
	function baseOf(argument: number): string | undefined {
		const text = constantText(argument);
		if (text !== undefined) return /^(?:\/|file:)/.test(text) ? text : undefined;
		const source = sourceValue(argument);
		const path = isFileURL(source)
			? joinPath("..", constantText(arg(source, 0))!)
			: (flags(source) & (Flag.metaFile | Flag.filename)) !== 0 ||
				  isMetaPart(source, "url", "filename")
				? "."
				: pathOf(source);
		if (path === undefined || !keepsFile()) return undefined;
		if (path === ".") return "";
		// A path keeps no slash at its end, with which it would be that of a directory.
		return /[^./]\.\w+$/.test(path) ? path : undefined;
	}

	/** Whether `node` makes a URL from one next to that of the module. */
	function isFileURL(node: number): boolean {
		const callee = values.get(node, Value.receiver);
		return (
			(flags(node) & Flag.construct) !== 0 &&
			isURL(callee) &&
			pathOf(arg(node, 1)) === "." &&
			/^\.{1,2}\/[\w@./-]*\w$/.test(constantText(arg(node, 0)) ?? "")
		);
	}

	/**
	 * Finds what a call asks a loader for with `request`. The code gets the text of an alias in
	 * place of a string if the call can only be that of a loader. Another function has to get what
	 * the program has, and then the loader finds the module by that too.
	 */
	function loadRequest(
		loader: number,
		call: number,
		request: string,
		isString: boolean,
	): number {
		const route = created[loader - Loader.created];
		const argument = requestOf(loader, call);
		const callee = values.get(call, Value.receiver);
		const requestedAt = position(argument);
		if (route?.wrapper)
			return loadWithWrapper(route, callee, request, isString, requestedAt);
		const aliased =
			loader === Loader.lookup
				? request
				: aliasedRequest(options.aliases, request, "require");
		const specifier = canonicalHostSpecifier(aliased);
		const builtin = hostImportSlot(specifier, NODE_HOST_NAMESPACE);
		let written: string | undefined;
		if (aliased !== request) {
			if (isString && isLoaderCall(route!, callee, builtin >= 0))
				literals.set(requestedAt, aliased);
			else written = request;
		}
		if (builtin >= 0) {
			if (loader === Loader.lookup || written !== undefined) options.onHost(specifier);
			if (written !== undefined) recordFile(route!, aliased, written, requestedAt);
			const value = route?.resolve === true ? 0 : hostLoader(builtin);
			return value === Loader.process && !followLookups ? 0 : value;
		}
		const imports = options.linkedImports;
		if (sourceNodeModule(specifier) !== undefined) {
			if (route?.resolve !== true) {
				const index = linkedAt(specifier);
				if (index === undefined)
					imports.push({
						...place(requestedAt),
						names: [],
						specifier,
						dynamic: true,
						dynamicOnly: true,
					});
				else imports[index] = { ...imports[index]!, dynamic: true };
			}
			if (written !== undefined) recordFile(route!, aliased, written, requestedAt);
		} else if (route !== undefined) recordFile(route, aliased, written, requestedAt);
		return 0;
	}

	/** Whether a call may get the text of an alias, as it is one of a loader. */
	function isLoaderCall(route: Route, callee: number, isBuiltin: boolean): boolean {
		// Reading them all first, as each function can give a variable another value.
		for (; checked < bodies.length; checked++) readWithin(checked);
		if (isLoader(callee)) return true;
		// Nothing can tell such a loader what the written text stands for.
		return (
			(route.base === undefined || (route.resolve && isBuiltin)) &&
			functionsOf(callee).length === 0
		);
	}

	/** Has a loader with a known place find a file, or with `resolve` only its name. */
	function recordFile(
		{ base, resolve, forward, guessed: isGuessed }: Route,
		request: string,
		written: string | undefined,
		at: number,
	): void {
		if (base === undefined) return;
		const imports = options.linkedImports;
		const parts = written === undefined ? [base, request] : [base, request, written];
		const key = `\0createRequire:${JSON.stringify(parts)}`;
		const guessed = forward >= 0 || isGuessed === true;
		const previous = createdImports.get(key);
		const known = previous === undefined ? undefined : imports[previous]!;
		if (known !== undefined) {
			if (known.resolveOnly ? resolve : resolve || guessed || !known.guessed) return;
		}
		const index = previous ?? imports.length;
		createdImports.set(key, index);
		imports[index] = {
			...place(at),
			names: [],
			specifier: key,
			require: request,
			createdRequireBase: base,
			...(written === undefined ? {} : { written }),
			...(resolve ? { resolveOnly: true } : guessed ? { guessed } : {}),
		};
	}

	/** Has the `require` of a CommonJS file find what a call by another name asks it for. */
	function loadWithWrapper(
		{ resolve, guessed }: Route,
		callee: number,
		request: string,
		isString: boolean,
		at: number,
	): number {
		// The calls by its own name were there from the start.
		const own = Flag.require | Flag.identifier;
		if (
			isString &&
			((flags(callee) & own) === own || (flags(callee) & Flag.wrapperResolve) !== 0)
		)
			return 0;
		const aliased = aliasedRequest(options.aliases, request, "require");
		if (resolve) {
			const written = aliased === request ? undefined : request;
			if (
				!resolvedFiles.has(fileKey(aliased, written)) &&
				(written === undefined || !isBuiltinRequest(aliased))
			)
				recordResolved(aliased, written, at);
			return 0;
		}
		recordRequired(aliased, aliased === request ? undefined : request, at, guessed);
		return hostLoader(
			hostImportSlot(canonicalHostSpecifier(aliased), NODE_HOST_NAMESPACE),
		);
	}

	/** Where `linkedImports` has the module that `specifier` gives in no phase of its own. */
	function linkedAt(specifier: string): number | undefined {
		for (; indexed < options.linkedImports.length; indexed++) {
			const entry = options.linkedImports[indexed]!;
			if (!entry.resolveOnly && entry.phase === undefined && !linked.has(entry.specifier))
				linked.set(entry.specifier, indexed);
		}
		return linked.get(specifier);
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

	function isURL(callee: number): boolean {
		return (
			hostBinding(callee) === URL ||
			(calledName(callee) === "URL" &&
				(flags(callee) & Flag.moduleSlot) !== 0 &&
				!scope.has("URL"))
		);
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
			if (!isURL(callee)) {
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

/** The numbers that a file has for `SITE_NAMES`, and that of `resolve`, or -1 without it. */
interface SiteNames {
	readonly table: NameTable;
	readonly numbers: ReadonlyArray<number>;
	readonly resolve: number;
}

function siteNamesOf(table: NameTable): SiteNames {
	return {
		table,
		numbers: [...SITE_NAMES]
			.filter((name) => table.has(name))
			.map((name) => table.intern(name)),
		resolve: table.has("resolve") ? table.intern("resolve") : -1,
	};
}

/** Whether `sites` has it for a function. It looks at each function in it only once. */
function hasSite(written: FunctionHir, siteNames: SiteNames): boolean {
	const known = sites.get(written.body);
	if (known !== undefined) return known;
	const pending = [written];
	for (const { functions } of pending)
		for (const inner of functions) if (!sites.has(inner.body)) pending.push(inner);
	// From the last on, as each function comes after the one that has it.
	for (let index = pending.length - 1; index >= 0; index--) {
		const outer = pending[index]!;
		sites.set(
			outer.body,
			outer.functions.some((inner) => sites.get(inner.body)) ||
				hasOwnSite(outer, siteNames),
		);
	}
	return sites.get(written.body)!;
}

function hasOwnSite(
	{ body, context = Context.importMeta }: FunctionHir,
	{ table, numbers, resolve }: SiteNames,
): boolean {
	if ((context & Context.importMeta) !== 0) return true;
	const reader = new BodyReader(body, table);
	let resolves = false;
	for (let index = 0; index < reader.header(Header.names); index++) {
		const name = reader.tableName(index);
		if (numbers.includes(name)) return true;
		if (name === resolve) resolves = true;
	}
	while (reader.nextOf(SITES)) {
		const { op, operand } = reader;
		// Whether its object is an `import.meta` that a variable has isn't known.
		if (op === HirOp.GetNamed || op === HirOp.PeekNamed) {
			if (resolves && reader.tableName(operand) === resolve) return true;
		} else if (op === HirOp.DynamicImport) return true;
		else {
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

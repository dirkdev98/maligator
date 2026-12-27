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
import { BodyReader, HirOp, LocalKind, OPERATIONS, popsOf } from "./hir.ts";
import type { FunctionHir } from "./hir.ts";
import type { NameTable } from "./names.ts";

interface Literal {
	readonly text: string;
	readonly at: number;
}

interface Value {
	readonly literal?: Literal;
	readonly meta?: boolean;
	readonly metaFile?: boolean;
	readonly filename?: boolean;
	readonly flow?: Flow;
	readonly metaResolve?: "actual" | "possible";
	readonly path?: string;
	readonly name?: string;
	readonly at?: number;
	readonly binding?: ModuleBinding;
	readonly factory?: WorkerRequest["factory"];
}

type Loader =
	| "factory"
	| "module"
	| "lookup"
	| "process"
	| "global"
	| "wrapper"
	| "wrapperResolve"
	| { readonly require: string | undefined; readonly resolve?: boolean };

interface Flow {
	readonly values: Set<string>;
	readonly into: Array<(value: Loader) => void>;
	constant?: Value;
}

interface Frame {
	readonly written: FunctionHir;
	readonly origin: number;
	readonly outer: ReadonlyArray<Value> | undefined;
	readonly root: boolean;
	readonly evaluates: boolean;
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
const FACTORY_NAMESPACE = hostImportSlot("node:module", NODE_HOST_NAMESPACE);
const LOOKUP_NAMED = hostImportSlot("node:process", "getBuiltinModule");
const EMPTY: Value = {};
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
		readonly aliases: RequestAliases | undefined;
		readonly computed: (at: number) => void;
		readonly onHost: (specifier: string) => void;
	},
): LoaderFacts {
	if (
		options.runtimeSource ||
		(!options.commonJS &&
			!options.possibleLoaders &&
			!options.meta &&
			!options.workers &&
			![...scope.values()].some(
				(binding) => binding.kind === "host" && hostLoader(binding.slot) !== undefined,
			))
	)
		return NO_LOADERS;
	const files = new Map<string, ImportRecord>();
	const resolved = new Map<string, ImportRecord>();
	const imports = new Map<string, ImportRecord>();
	const literals = new Map<number, string>();
	const createdRequires = new Map<number, string>();
	const metaSpecifiers = new Set<string>();
	const workerRequests: Array<WorkerRequest & { readonly order: number }> = [];
	const workerSites: Array<{ readonly callee: Value; readonly args: ReadonlyArray<Value>; readonly at: number; readonly construct: boolean }> = [];
	const shared = new Map<string, Value>();
	const pending: Array<readonly [Flow, Loader]> = [];
	const frames: Array<Frame> = [
		{ written: root, origin: 0, outer: undefined, root: true, evaluates: options.workers },
	];
	for (const written of functions)
		frames.push({ written, origin: written.start, outer: undefined, root: false, evaluates: false });
	for (let next = 0; next < frames.length; next++) collect(frames[next]!);
	for (let next = 0; next < pending.length; next++) {
		const [slot, value] = pending[next]!;
		for (const use of slot.into) use(value);
	}
	for (const { callee, args, at, construct } of workerSites) reportWorker(callee, args, at, construct);
	return {
		createdRequires,
		literals,
		metaSpecifiers: [...metaSpecifiers],
		workerRequests: workerRequests.sort((left, right) => left.order - right.order).map(({ order: _order, ...request }) => request),
		imports: [
			...files.values(),
			...[...resolved.values()].filter(({ specifier }) => !files.has(specifier)),
			...imports.values(),
		],
	};

	function collect({ written, origin, outer, root, evaluates }: Frame): void {
		const reader = new BodyReader(written.body, names);
		const stack: Array<Value> = [];
		const slots = new Map<number, Value>();
		const links: Array<Value> = [];
		const conditional: Array<Value | undefined> = [];
		const branch = () => stack.pop() ?? EMPTY;
		const binding = (slot: number): Value => {
			if (slot < 0) return outer?.[~slot] ?? moduleValue(reader.bindingName(slot));
			let known = slots.get(slot);
			if (!known) {
				if (root && !options.commonJS && reader.localScope(slot) === 0)
					known = moduleValue(reader.bindingName(slot));
				else {
					const flow = createFlow();
					known = {
						flow,
						name: reader.bindingName(slot),
						...(root && options.commonJS && slot === CommonJSParameter.__filename
							? { filename: true, path: "." }
							: root && options.commonJS && slot === CommonJSParameter.__dirname ? { path: ".." }
							: {}),
					};
					if (root && options.commonJS && slot === CommonJSParameter.require)
						give(flow, "wrapper");
				}
				slots.set(slot, known);
			}
			return known;
		};
		while (reader.next()) {
			const { op, operand } = reader;
			const at = origin + reader.position;
			switch (op) {
				case HirOp.ReadBinding:
				case HirOp.CalleeBinding:
					stack.push(evaluates ? { ...binding(operand), at } : binding(operand));
					break;
				case HirOp.Link:
					links.push(binding(operand));
					break;
				case HirOp.Function:
					frames.push({
						written: written.functions[operand]!,
						origin: at,
						outer: links.splice(0),
						root: false,
						evaluates,
					});
					stack.push(EMPTY);
					break;
				case HirOp.String:
					stack.push({ literal: { text: reader.name(operand), at } });
					break;
				case HirOp.ImportMeta:
					stack.push({ meta: true });
					break;
				case HirOp.GetNamed:
				case HirOp.PeekNamed:
				case HirOp.GetElement:
				case HirOp.ElementMethod: {
					const named = op === HirOp.GetNamed || op === HirOp.PeekNamed;
					const key = named ? reader.name(operand) : branch().literal?.text;
					const object = branch();
					if (op === HirOp.PeekNamed || op === HirOp.ElementMethod) stack.push(object);
					const flow = object.flow || key === "createRequire" || key === "getBuiltinModule" ? createFlow() : undefined;
					if (flow) {
						if (key === "createRequire") give(flow, "factory");
						else if (key === "getBuiltinModule") give(flow, "lookup");
						else observe(object, (loader) => {
							const value = propertyOf(loader, key);
							if (value !== undefined) give(flow, value);
						});
					}
					const metaFile = object.meta && (key === "url" || key === "filename");
					const host = object.binding?.kind === "host" ? HOST_IMPORTS[object.binding.slot] : undefined;
					const binding = key !== undefined && host?.imported === NODE_HOST_NAMESPACE
						? { kind: "host" as const, slot: hostImportSlot(host.specifier, key) } : undefined;
					stack.push({
						flow, name: key, at, metaFile, binding,
						path: metaFile ? "." : object.meta && key === "dirname" ? ".." : undefined,
						metaResolve: options.meta && named && key === "resolve" ? (object.meta ? "actual" : "possible") : undefined,
						factory: named && key !== undefined && object.binding?.kind === "namespace"
							? { specifier: object.binding.specifier, name: key } : undefined,
					});
					break;
				}
				case HirOp.Call:
				case HirOp.CallMethod:
				case HirOp.Construct: {
					const construct = op === HirOp.Construct;
					if (construct) branch();
					const first = stack.length - operand;
					const argument = stack[first] ?? EMPTY;
					const args = evaluates ? stack.slice(Math.max(0, first)) : undefined;
					stack.length = Math.max(0, first);
					const callee = branch();
					if (op === HirOp.CallMethod) branch();
					if (args !== undefined)
						workerSites.push({ callee, args, at, construct });
					const path = args === undefined ? undefined : callPath(callee, args, construct);
					if (construct) {
						stack.push(path === undefined ? EMPTY : { at, path });
						break;
					}
					if (callee.metaResolve !== undefined && argument.literal !== undefined) {
						const { text, at } = argument.literal;
						const request =
							callee.metaResolve === "actual"
								? aliasedRequest(options.aliases, text, "import")
								: text;
						if (request !== text) literals.set(at, request);
						if (
							request.startsWith(ALIAS_REQUEST_PREFIX) ||
							/^(?:#|@|[A-Za-z0-9_])[^\s:]*$/u.test(request)
						)
							metaSpecifiers.add(request);
					}
					if (callee.flow === undefined) {
						stack.push(path === undefined ? EMPTY : { at, path });
						break;
					}
					const output = createFlow();
					observe(callee, (loader) => {
						const result = call(loader, argument, at);
						if (result !== undefined) give(output, result);
					});
					stack.push({ flow: output, at, path });
					break;
				}
				case HirOp.InitializeBinding:
				case HirOp.DeclareFunction:
				case HirOp.SetBinding:
				case HirOp.WriteBinding: {
					const value = branch();
					const to = binding(operand).flow;
					if (to) {
						observe(value, (loader) => give(to, loader));
						if (evaluates && op === HirOp.InitializeBinding && operand >= 0 && reader.localKind(operand) === LocalKind.const)
							to.constant = value;
					}
					if (op === HirOp.SetBinding) branch();
					if (op === HirOp.SetBinding || op === HirOp.WriteBinding) stack.push(value);
					break;
				}
				case HirOp.Comma: {
					const result = branch();
					branch();
					stack.push(result);
					break;
				}
				case HirOp.Add: {
					const right = sourceValue(branch()).literal?.text;
					const base = sourceValue(branch()).path;
					const path = base !== undefined && right?.startsWith("/") ? joinPath(base, right) : undefined;
					if (evaluates && path !== undefined && /\.[cm]?[jt]s$/.test(path))
						workerRequests.push({ ...place(at), order: at, specifier: path, from: "module" });
					stack.push(path === undefined ? EMPTY : { at, path });
					break;
				}
				case HirOp.And:
				case HirOp.Or:
				case HirOp.Coalesce:
					conditional.push(branch());
					break;
				case HirOp.Choose:
					branch();
					break;
				case HirOp.Otherwise:
					conditional.push(branch());
					break;
				case HirOp.EndLogical:
				case HirOp.EndChoose: {
					const no = branch();
					const yes = conditional.pop() ?? EMPTY;
					const flow = createFlow();
					observe(no, (loader) => give(flow, loader));
					observe(yes, (loader) => give(flow, loader));
					stack.push({ flow });
					break;
				}
				case HirOp.ImportLiteral: {
					const specifier = canonicalHostSpecifier(reader.name(operand));
					const loader = hostLoader(hostImportSlot(specifier, NODE_HOST_NAMESPACE));
					const flow = createFlow();
					if (loader !== undefined) give(flow, loader);
					stack.push({ flow });
					break;
				}
				case HirOp.Await:
					break;
				default: {
					const effect = OPERATIONS[op]!;
					stack.length = Math.max(0, stack.length - popsOf(effect, operand));
					for (let result = 0; result < effect.pushes; result++) stack.push(EMPTY);
				}
			}
		}
	}

	function createFlow(): Flow {
		return { values: new Set(), into: [] };
	}

	function observe(value: Value, use: (value: Loader) => void): void {
		value.flow?.into.push(use);
	}

	function give(flow: Flow, loader: Loader): void {
		const key = typeof loader === "string" ? loader : `\0${JSON.stringify(loader)}`;
		if (flow.values.has(key)) return;
		flow.values.add(key);
		pending.push([flow, loader]);
	}

	function moduleValue(name: string): Value {
		let value = shared.get(name);
		if (value === undefined) {
			const flow = createFlow();
			const binding = scope.get(name);
			const loader =
				binding?.kind === "host"
					? hostLoader(binding.slot)
					: binding === undefined && name === "process"
						? "process"
						: binding === undefined && (name === "globalThis" || name === "global")
							? "global"
							: undefined;
			if (loader !== undefined) give(flow, loader);
			value = {
				flow, name, binding,
				factory: binding?.kind === "import" ? { specifier: binding.specifier, name: binding.imported } : undefined,
			};
			shared.set(name, value);
		}
		return value;
	}

	function sourceValue(value: Value): Value {
		let current = value;
		if (current.flow?.constant === undefined) return current;
		const seen = new Set<Flow>();
		while (current.flow?.constant !== undefined) {
			if (seen.has(current.flow)) return EMPTY;
			seen.add(current.flow);
			current = current.flow.constant;
		}
		return current;
	}

	function place(at: number) {
		const { line, column } = locate(lines, at);
		return { line, column: column + 1 };
	}

	function callPath(callee: Value, args: ReadonlyArray<Value>, construct: boolean): string | undefined {
		const argument = sourceValue(args[0] ?? EMPTY);
		const name = sourceValue(callee).name;
		if (construct) return name === "URL" && args.length === 1 ? argument.path : undefined;
		if (name === "fileURLToPath" || name === "pathToFileURL") return argument.path;
		if (name === "dirname") return argument.path === undefined ? undefined : joinPath(argument.path, "..");
		if (name !== "join" && name !== "resolve") return undefined;
		const implicit = callee.metaResolve === "actual";
		const base = implicit ? ".." : argument.path;
		if (base === undefined) return undefined;
		const parts = [base];
		for (const value of args.slice(implicit ? 0 : 1)) {
			const part = sourceValue(value).literal?.text;
			if (part === undefined) return undefined;
			parts.push(part);
		}
		return joinPath(...parts);
	}

	function reportWorker(callee: Value, args: ReadonlyArray<Value>, at: number, construct: boolean): void {
		const target = sourceValue(callee);
		const argument = args[0] ?? EMPTY;
		const first = sourceValue(argument);
		const specifier = first.literal?.text;
		if (construct && target.name === "Worker") {
			if (first.path === ".") workerRequests.push({ ...place(at), order: at, specifier: ".", from: "module" });
			else if (specifier !== undefined && /^\.\.?\//.test(specifier))
				workerRequests.push({ ...place(at), order: at, specifier, from: "project" });
			return;
		}
		const host = target.binding?.kind === "host" ? HOST_IMPORTS[target.binding.slot] : undefined;
		const url = target.name === "URL" && target.binding === undefined && shared.get("URL")?.flow === target.flow ||
			host?.specifier === "node:url" && host.imported === "URL";
		const explicit = host?.specifier === INTERNAL_WORKERS_MODULE && host.imported === "createWorkerUrl";
		const factory = construct ? undefined : target.factory;
		if (construct && !url) return;
		const file = callPath(callee, args, construct);
		if (!construct && file !== undefined && /\.[cm]?[jt]s$/.test(file)) {
			workerRequests.push({ ...place(at), order: at, specifier: file, from: "module" });
			return;
		}
		if (specifier === undefined || sourceValue(args[1] ?? EMPTY).path !== ".") return;
		if (!explicit && !factory && !/\.[cm]?[jt]s(?:[?#]|$)/.test(specifier) &&
			!(options.aliases && Object.hasOwn(options.aliases, specifier))) return;
		workerRequests.push({
			...place(argument.at ?? first.literal?.at ?? at), order: at, specifier,
			...(explicit ? { explicit: true } : {}), ...(factory === undefined ? {} : { factory }),
		});
	}

	function call(loader: Loader, value: Value, at: number): Loader | undefined {
		if (loader === "factory") {
			const base =
				value.literal?.text ?? (value.metaFile || value.filename ? "" : undefined);
			if (base !== undefined) createdRequires.set(at, base);
			return { require: base };
		}
		if (loader === "module" || loader === "global" || loader === "process")
			return undefined;
		const literal = value.literal;
		if (literal === undefined) {
			if (loader !== "wrapperResolve") options.computed(at);
			return undefined;
		}
		const { text, at: requestedAt } = literal;
		const request =
			loader === "lookup" ? text : aliasedRequest(options.aliases, text, "require");
		if (text !== request) literals.set(requestedAt, request);
		const specifier = canonicalHostSpecifier(request);
		const place = locate(lines, requestedAt);
		const position = { line: place.line, column: place.column + 1, names: [] };
		const builtin = hostImportSlot(specifier, NODE_HOST_NAMESPACE);
		if (loader === "wrapperResolve") {
			resolved.set(request, { ...position, specifier: request, resolveOnly: true });
			return undefined;
		}
		if (loader === "wrapper") {
			if (specifier === "node:worker_threads") options.onHost(specifier);
			files.set(request, {
				...position,
				specifier: `\0require:${request}`,
				require: request,
			});
			return hostLoader(builtin);
		}
		if (builtin >= 0) {
			if (loader === "lookup") options.onHost(specifier);
			return hostLoader(builtin);
		}
		if (sourceNodeModule(specifier) !== undefined) {
			if (typeof loader === "string" || !loader.resolve)
				imports.set(specifier, {
					...position,
					specifier,
					dynamic: true,
					dynamicOnly: true,
					namespace: true,
				});
		} else if (typeof loader !== "string" && loader.require !== undefined) {
			const key = `\0createRequire:${JSON.stringify([loader.require, request])}`;
			if (!imports.has(key))
				imports.set(key, {
					...position,
					specifier: key,
					require: request,
					createdRequireBase: loader.require,
				});
		}
		return undefined;
	}
}

function hostLoader(slot: number): Loader | undefined {
	if (slot < 0) return undefined;
	if (slot === FACTORY_NAMED) return "factory";
	if (slot === FACTORY_DEFAULT || slot === FACTORY_NAMESPACE) return "module";
	if (slot === LOOKUP_NAMED && slot >= 0) return "lookup";
	return undefined;
}

function propertyOf(value: Loader, key: string | undefined): Loader | undefined {
	if (value === "module" && key === "createRequire") return "factory";
	if (value === "process" && key === "getBuiltinModule") return "lookup";
	if (value === "global" && key === "process") return "process";
	if (value === "wrapper" && key === "resolve") return "wrapperResolve";
	if (typeof value !== "string" && key === "resolve")
		return { require: value.require, resolve: true };
	return undefined;
}

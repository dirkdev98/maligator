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
import {
	BodyFlag,
	BodyReader,
	Header,
	HirOp,
	LocalKind,
	OPERATIONS,
	popsOf,
} from "./hir.ts";
import type { FunctionHir } from "./hir.ts";
import type { ModuleRequires } from "./module-require.ts";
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
	readonly metaResolve?: "actual" | "computed" | "possible";
	readonly path?: string;
	readonly name?: string;
	readonly at?: number;
	readonly binding?: ModuleBinding;
	readonly factory?: WorkerRequest["factory"];
	readonly wrapper?: "module" | "require";
	readonly kept?: true;
	readonly parameterRequire?: true;
	readonly parameterResolve?: true;
	readonly returnsReceiver?: Value;
	readonly parameter?: { readonly owner: Flow; readonly index: number };
	readonly wrapperResolve?: true;
	readonly identifier?: true;
	readonly template?: { head: string; tail: string; value: Value; count: number };
}

type Loader =
	| "factory"
	| "module"
	| "prototype"
	| "lookup"
	| "process"
	| "global"
	| "importedModule"
	| "importedProcess"
	| "wrapper"
	| "wrapperResolve"
	| {
			readonly require: string | undefined;
			readonly resolve?: boolean;
			readonly forward?: number;
	  };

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
	readonly callable?: Flow;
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
		readonly requireSites?: ModuleRequires;
		readonly aliases: RequestAliases | undefined;
		readonly computed: (at: number) => void;
		readonly onHost: (specifier: string) => void;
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
	const files = new Map<string, ImportRecord>();
	const required: Array<{
		readonly text: string;
		readonly at: number;
		readonly guessed?: true;
	}> = [];
	let passedWrapper = false;
	let keptWrapper = false;
	const resolved = new Map<string, ImportRecord>();
	const imports = new Map<string, ImportRecord>();
	const literals = new Map<number, string>();
	const createdRequires = new Map<number, string>();
	const metaSpecifiers = new Set<string>();
	const workerRequests: Array<WorkerRequest & { readonly order: number }> = [];
	const workerSites: Array<{
		readonly callee: Value;
		readonly args: ReadonlyArray<Value>;
		readonly at: number;
		readonly construct: boolean;
	}> = [];
	const shared = new Map<string, Value>();
	const pending: Array<readonly [Flow, Loader]> = [];
	const frames: Array<Frame> = [
		{
			written: root,
			origin: 0,
			outer: undefined,
			root: true,
			evaluates: options.workers,
		},
	];
	for (const written of functions) {
		const reader = new BodyReader(written.body, names);
		const name = reader.name(reader.header(Header.name));
		frames.push({
			written,
			origin: written.start,
			outer: undefined,
			root: false,
			evaluates: options.workers,
			callable: moduleValue(name).flow,
		});
	}
	for (let next = 0; next < frames.length; next++) collect(frames[next]!);
	for (let next = 0; next < pending.length; next++) {
		const [slot, value] = pending[next]!;
		for (const use of slot.into) use(value);
	}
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
	for (const { callee, args, at, construct } of workerSites)
		reportWorker(callee, args, at, construct);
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
			...imports.values(),
		],
	};

	function collect({ written, origin, outer, root, evaluates, callable }: Frame): void {
		const reader = new BodyReader(written.body, names);
		const simpleParameters =
			(reader.header(Header.flags) &
				(BodyFlag.parameterPatterns |
					BodyFlag.parameterDefaults |
					BodyFlag.restParameter)) ===
			0;
		const requires = options.requireSites?.get(written.body);
		const stack: Array<Value> = [];
		const slots = new Map<number, Value>();
		const links: Array<Value> = [];
		const conditional: Array<Value | undefined> = [];
		const branch = () => stack.pop() ?? EMPTY;
		const binding = (slot: number): Value => {
			if (slot < 0) return outer?.[~slot] ?? moduleValue(reader.bindingName(slot));
			let known = slots.get(slot);
			if (!known) {
				if (root && !options.commonJS && reader.isOwnLocal(slot))
					known = moduleValue(reader.bindingName(slot));
				else {
					const flow = createFlow();
					const name = reader.bindingName(slot);
					const wrapper =
						root && options.commonJS
							? slot === CommonJSParameter.require
								? "require"
								: slot === CommonJSParameter.module
									? "module"
									: undefined
							: undefined;
					known = {
						flow,
						name,
						wrapper,
						parameter:
							callable !== undefined &&
							simpleParameters &&
							slot < reader.header(Header.parameters)
								? { owner: callable, index: slot }
								: undefined,
						parameterRequire:
							!root &&
							options.commonJS &&
							slot < reader.header(Header.parameters) &&
							name === "require"
								? true
								: undefined,
						...(root && options.commonJS && slot === CommonJSParameter.__filename
							? { filename: true, path: "." }
							: root && options.commonJS && slot === CommonJSParameter.__dirname
								? { path: ".." }
								: {}),
					};
					if (wrapper === "require") give(flow, "wrapper");
				}
				slots.set(slot, known);
			}
			return known;
		};
		const patternProperty = (name: string | undefined, at: number) => {
			const loader =
				name === "createRequire"
					? "factory"
					: name === "getBuiltinModule"
						? "lookup"
						: undefined;
			if (loader === undefined) return;
			const { pc } = reader;
			reader.next();
			if (opAt(reader) === HirOp.BindingTarget) reader.next();
			if (opAt(reader) === HirOp.PatternElement) {
				reader.next();
				if (opAt(reader) === HirOp.DefaultValue)
					reader.seek(reader.pc + reader.operand + 1);
				if (opAt(reader) === HirOp.BindingName) reader.next();
				const store = opAt(reader);
				if (
					store === HirOp.InitializeBinding ||
					store === HirOp.WriteBinding ||
					store === HirOp.SetBinding
				) {
					const flow = binding(reader.operand).flow;
					if (flow !== undefined) give(flow, loader);
				} else options.computed(at);
			} else options.computed(at);
			reader.seek(pc);
		};
		while (reader.next()) {
			const { op, operand } = reader;
			const at = origin + reader.position;
			switch (op) {
				case HirOp.ReadBinding:
				case HirOp.CalleeBinding:
				case HirOp.EscapedCalleeBinding:
					stack.push({ ...binding(operand), at, identifier: true });
					break;
				case HirOp.Link:
					links.push(binding(operand));
					break;
				case HirOp.Function: {
					const flow = createFlow();
					frames.push({
						written: written.functions[operand]!,
						origin: at,
						outer: links.splice(0),
						root: false,
						evaluates,
						callable: flow,
					});
					stack.push({ flow, at });
					break;
				}
				case HirOp.String:
					stack.push({ literal: { text: reader.name(operand), at } });
					break;
				case HirOp.PatternName:
				case HirOp.PatternKey:
					patternProperty(reader.name(operand), at);
					break;
				case HirOp.ComputedPatternKey:
					patternProperty(branch().literal?.text, at);
					break;
				case HirOp.ImportMeta:
					stack.push({ meta: true, at });
					break;
				case HirOp.GetNamed:
				case HirOp.PeekNamed:
				case HirOp.GetElement:
				case HirOp.ElementMethod: {
					const named = op === HirOp.GetNamed || op === HirOp.PeekNamed;
					const key = named ? reader.name(operand) : branch().literal?.text;
					const object = branch();
					if (op === HirOp.PeekNamed || op === HirOp.ElementMethod) stack.push(object);
					const projected = requires?.get(reader.pc);
					if (projected !== undefined) {
						if (projected.require !== undefined) stack.push(binding(projected.require));
						else {
							const flow = createFlow();
							give(flow, "wrapper");
							stack.push({ flow, name: "require", at, wrapper: "require" });
						}
						break;
					}
					const flow =
						object.flow || key === "createRequire" || key === "getBuiltinModule"
							? createFlow()
							: undefined;
					if (flow) {
						if (key === "createRequire") give(flow, "factory");
						else if (key === "getBuiltinModule") give(flow, "lookup");
						observe(object, (loader) => {
							if (
								loader === "importedModule" ||
								loader === "importedProcess" ||
								(key === undefined &&
									(loader === "module" || loader === "process" || loader === "prototype"))
							)
								options.computed(object.at ?? at);
							const value = propertyOf(loader, key);
							if (value !== undefined) give(flow, value);
						});
					}
					const metaFile = object.meta && (key === "url" || key === "filename");
					const host =
						object.binding?.kind === "host"
							? HOST_IMPORTS[object.binding.slot]
							: undefined;
					const hostBinding =
						key !== undefined && host?.imported === NODE_HOST_NAMESPACE
							? { kind: "host" as const, slot: hostImportSlot(host.specifier, key) }
							: undefined;
					stack.push({
						flow,
						name: key,
						at: object.at ?? at,
						metaFile,
						binding: hostBinding,
						returnsReceiver: key === "valueOf" ? object : undefined,
						parameterResolve:
							key === "resolve" && object.parameterRequire ? true : undefined,
						wrapperResolve:
							key === "resolve" && object.identifier && object.name === "require"
								? true
								: undefined,
						path: metaFile ? "." : object.meta && key === "dirname" ? ".." : undefined,
						metaResolve:
							options.meta && key === "resolve"
								? object.meta
									? named
										? "actual"
										: "computed"
									: named
										? "possible"
										: undefined
								: undefined,
						factory:
							named && key !== undefined && object.binding?.kind === "namespace"
								? { specifier: object.binding.specifier, name: key }
								: undefined,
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
					const args =
						evaluates || stack[first - 1]?.flow !== undefined
							? stack.slice(Math.max(0, first))
							: undefined;
					for (let index = Math.max(0, first); index < stack.length; index++) {
						const value = stack[index]!;
						if (value.wrapper !== undefined) passedWrapper = true;
						handOn(value, value.at ?? at);
					}
					stack.length = Math.max(0, first);
					const callee = branch();
					if (op === HirOp.CallMethod) branch();
					if (options.commonJS) {
						if (
							callee.wrapper !== undefined &&
							argument.name !== undefined &&
							argument.literal === undefined
						)
							passedWrapper = true;
						if (argument.literal !== undefined) {
							if (callee.parameterRequire)
								required.push({ ...argument.literal, guessed: true });
							else if (callee.parameterResolve)
								resolved.set(argument.literal.text, {
									...place(argument.literal.at),
									names: [],
									specifier: argument.literal.text,
									resolveOnly: true,
								});
						}
					}
					if (evaluates && args !== undefined)
						workerSites.push({
							callee,
							args,
							at: construct ? at : (callee.at ?? at),
							construct,
						});
					const path =
						evaluates && args !== undefined
							? callPath(callee, args, construct)
							: undefined;
					if (construct) {
						handOn(callee, callee.at ?? at);
						stack.push(path === undefined ? EMPTY : { at, path });
						break;
					}
					if (callee.metaResolve !== undefined && argument.literal !== undefined) {
						const { text, at } = argument.literal;
						const request =
							callee.metaResolve === "possible"
								? text
								: aliasedRequest(options.aliases, text, "import");
						if (request !== text) literals.set(at, request);
						if (
							callee.metaResolve !== "computed" &&
							(request.startsWith(ALIAS_REQUEST_PREFIX) ||
								/^(?:#|@|[A-Za-z0-9_])[^\s:]*$/u.test(request))
						)
							metaSpecifiers.add(request);
					}
					if (callee.flow === undefined) {
						stack.push(path === undefined ? EMPTY : { at, path });
						break;
					}
					const output = createFlow();
					if (op === HirOp.CallMethod && callee.returnsReceiver !== undefined)
						observe(callee.returnsReceiver, (loader) => give(output, loader));
					observe(callee, (loader) => {
						const forwarded = typeof loader === "string" ? undefined : loader.forward;
						const result = call(
							loader,
							forwarded === undefined ? argument : (args?.[forwarded] ?? EMPTY),
							at,
							callee,
						);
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
					if (value.wrapper !== undefined) {
						if (op === HirOp.InitializeBinding && value.kept) keptWrapper = true;
						else passedWrapper = true;
					}
					const to = binding(operand).flow;
					if (to) {
						observe(value, (loader) => give(to, loader));
						if (
							evaluates &&
							op === HirOp.InitializeBinding &&
							operand >= 0 &&
							reader.localKind(operand) === LocalKind.const
						)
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
					const left = branch();
					const base = sourceValue(left).path;
					const path =
						base !== undefined && right?.startsWith("/")
							? joinPath(base, right)
							: undefined;
					const start = left.at ?? at;
					if (evaluates) reportWorkerPath(path, start);
					stack.push(path === undefined ? EMPTY : { at: start, path });
					break;
				}
				case HirOp.Template:
					stack.push(
						evaluates
							? { at, template: { head: "", tail: "", value: EMPTY, count: 0 } }
							: EMPTY,
					);
					break;
				case HirOp.TemplateText: {
					const template = stack.at(-1)?.template;
					if (template !== undefined) {
						const text = reader.name(operand);
						if (template.count === 0) template.head = text;
						else template.tail = text;
					}
					break;
				}
				case HirOp.TemplateExpression:
					break;
				case HirOp.EndTemplateExpression: {
					const value = branch();
					const template = stack.at(-1)?.template;
					if (template !== undefined) {
						template.value = value;
						template.count++;
					}
					break;
				}
				case HirOp.EndTemplate: {
					const { at: start = at, template } = branch();
					const base =
						template?.count === 1 && template.head === "" && template.tail.startsWith("/")
							? sourceValue(template.value).path
							: undefined;
					const path =
						base !== undefined && template !== undefined
							? joinPath(base, template.tail)
							: undefined;
					reportWorkerPath(path, start);
					stack.push(path === undefined ? EMPTY : { at: start, path });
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
					const wrapper = no.wrapper ?? yes.wrapper;
					stack.push({ flow, wrapper, kept: wrapper === undefined ? undefined : true });
					break;
				}
				case HirOp.ImportLiteral: {
					const specifier = canonicalHostSpecifier(reader.name(operand));
					const loader = hostLoader(hostImportSlot(specifier, NODE_HOST_NAMESPACE));
					const flow = createFlow();
					if (loader === "module" || loader === "process")
						give(flow, loader === "module" ? "importedModule" : "importedProcess");
					stack.push({ flow, at });
					break;
				}
				case HirOp.Await: {
					const value = branch();
					const flow = createFlow();
					observe(value, (loader) => {
						if (loader === "importedModule" || loader === "importedProcess")
							give(flow, loader === "importedModule" ? "module" : "process");
						else if (escapes(loader)) options.computed(value.at ?? at);
					});
					stack.push({ flow, at });
					break;
				}
				case HirOp.Return:
				case HirOp.Throw: {
					const value = branch();
					if (value.wrapper !== undefined) passedWrapper = true;
					handOn(value, value.at ?? at);
					break;
				}
				case HirOp.Chain:
				case HirOp.ChainLink:
				case HirOp.EndChain:
				case HirOp.EndMethodChain:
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

	function handOn(value: Value, at: number): void {
		if (value.flow !== undefined)
			observe(value, (loader) => {
				if (escapes(loader)) options.computed(at);
			});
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
				flow,
				name,
				binding,
				factory:
					binding?.kind === "import"
						? { specifier: binding.specifier, name: binding.imported }
						: undefined,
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

	function callPath(
		callee: Value,
		args: ReadonlyArray<Value>,
		construct: boolean,
	): string | undefined {
		const argument = sourceValue(args[0] ?? EMPTY);
		const name = callee.name;
		if (construct) return name === "URL" && args.length === 1 ? argument.path : undefined;
		if (name === "fileURLToPath" || name === "pathToFileURL") return argument.path;
		if (name === "dirname")
			return argument.path === undefined ? undefined : joinPath(argument.path, "..");
		if (name !== "join" && name !== "resolve") return undefined;
		const implicit = callee.metaResolve === "actual" || callee.wrapperResolve === true;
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

	function reportWorkerPath(path: string | undefined, at: number): void {
		if (path !== undefined && /\.[cm]?[jt]s$/.test(path))
			workerRequests.push({ ...place(at), order: at, specifier: path, from: "module" });
	}

	function reportWorker(
		callee: Value,
		args: ReadonlyArray<Value>,
		at: number,
		construct: boolean,
	): void {
		const target = sourceValue(callee);
		const argument = args[0] ?? EMPTY;
		const first = sourceValue(argument);
		const specifier = first.literal?.text;
		if (construct && callee.name === "Worker") {
			if (first.path === ".")
				workerRequests.push({ ...place(at), order: at, specifier: ".", from: "module" });
			else if (specifier !== undefined && /^\.\.?\//.test(specifier))
				workerRequests.push({ ...place(at), order: at, specifier, from: "project" });
			return;
		}
		const host =
			callee.binding?.kind === "host" ? HOST_IMPORTS[callee.binding.slot] : undefined;
		const url =
			(callee.name === "URL" &&
				callee.binding === undefined &&
				shared.get("URL")?.flow === callee.flow) ||
			(host?.specifier === "node:url" && host.imported === "URL");
		const explicit =
			host?.specifier === INTERNAL_WORKERS_MODULE && host.imported === "createWorkerUrl";
		const factory = construct ? undefined : target.factory;
		if (construct && !url) return;
		const file = callPath(callee, args, construct);
		if (!construct && file !== undefined && /\.[cm]?[jt]s$/.test(file)) {
			workerRequests.push({ ...place(at), order: at, specifier: file, from: "module" });
			return;
		}
		if (specifier === undefined || sourceValue(args[1] ?? EMPTY).path !== ".") return;
		if (
			!explicit &&
			!factory &&
			!/\.[cm]?[jt]s(?:[?#]|$)/.test(specifier) &&
			!(options.aliases && Object.hasOwn(options.aliases, specifier))
		)
			return;
		workerRequests.push({
			...place(argument.at ?? first.literal?.at ?? at),
			order: at,
			specifier,
			...(explicit ? { explicit: true } : {}),
			...(factory === undefined ? {} : { factory }),
		});
	}

	function call(
		loader: Loader,
		value: Value,
		at: number,
		callee: Value,
	): Loader | undefined {
		if (loader === "factory") {
			const base =
				value.literal?.text ?? (value.metaFile || value.filename ? "" : undefined);
			if (base !== undefined) createdRequires.set(at, base);
			return { require: base };
		}
		if (loader === "importedModule" || loader === "importedProcess") {
			options.computed(at);
			return undefined;
		}
		if (loader === "wrapper" && callee.wrapper !== "require") return undefined;
		if (loader === "wrapperResolve" && !callee.wrapperResolve) return undefined;
		if (
			loader === "module" ||
			loader === "prototype" ||
			loader === "global" ||
			loader === "process"
		)
			return undefined;
		const literal = value.literal;
		if (literal === undefined) {
			if (
				loader !== "wrapper" &&
				loader !== "wrapperResolve" &&
				(typeof loader === "string" || !loader.resolve)
			)
				options.computed(at);
			if (
				typeof loader !== "string" &&
				loader.require !== undefined &&
				!loader.resolve &&
				value.parameter
			)
				give(value.parameter.owner, {
					require: loader.require,
					forward: value.parameter.index,
				});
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
			required.push({ text: request, at: requestedAt });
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
			const guessed = loader.forward !== undefined;
			const previous = imports.get(key);
			if (previous === undefined || (previous.guessed && !guessed))
				imports.set(key, {
					...position,
					specifier: key,
					require: request,
					createdRequireBase: loader.require,
					...(guessed ? { guessed } : {}),
				});
		}
		return undefined;
	}
}

function hostLoader(slot: number): Loader | undefined {
	if (slot < 0) return undefined;
	if (slot === FACTORY_NAMED) return "factory";
	if (slot === FACTORY_DEFAULT || slot === FACTORY_NAMESPACE || slot === FACTORY_MODULE)
		return "module";
	if (slot === LOOKUP_NAMED && slot >= 0) return "lookup";
	if (slot === PROCESS_DEFAULT || slot === PROCESS_NAMESPACE) return "process";
	return undefined;
}

function propertyOf(value: Loader, key: string | undefined): Loader | undefined {
	if (value === "module" && key === "createRequire") return "factory";
	if (value === "module" && (key === "Module" || key === "default")) return "module";
	if (value === "module" && key === "prototype") return "prototype";
	if (value === "prototype" && key === "constructor") return "module";
	if (value === "process" && key === "getBuiltinModule") return "lookup";
	if (value === "global" && key === "process") return "process";
	if (value === "wrapper" && key === "resolve") return "wrapperResolve";
	if (typeof value !== "string" && value.forward === undefined && key === "resolve")
		return { require: value.require, resolve: true };
	return undefined;
}

function escapes(loader: Loader): boolean {
	if (typeof loader !== "string") return loader.forward === undefined;
	return (
		loader !== "global" &&
		loader !== "process" &&
		loader !== "wrapper" &&
		loader !== "wrapperResolve"
	);
}

function opAt(reader: BodyReader): number {
	return reader.op;
}

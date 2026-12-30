import type { ImportRecord, ModuleShape } from "../analyzed-module.ts";
import type { ModuleBinding } from "../module-names.ts";
import { isPlatformSourceModule } from "../node-host.ts";
import { BodyReader, HirOp, OperandKind, OPERATIONS, operationSet } from "./hir.ts";
import type { FunctionHir, SealedBody } from "./hir.ts";
import type { NameTable } from "./names.ts";
import { Consumers } from "./outer-uses.ts";

type Members = Map<string, Set<string>>;

const USES_BINDING = operationSet(
	OPERATIONS.flatMap((operation, op) =>
		operation?.operand === OperandKind.binding ? [op] : [],
	).concat(HirOp.Function),
);

/** Consumes a static property read or plain method call of an eager namespace. */
export function namespaceMember(
	reader: BodyReader,
	consumers?: Consumers,
): { readonly name: string; readonly at: number; readonly method: boolean } | undefined {
	const { pc } = reader;
	if (!reader.next()) {
		reader.seek(pc);
		return undefined;
	}
	const chain = reader.op === HirOp.Chain;
	if (chain) reader.next();
	let name: string | undefined;
	const computed = reader.op === HirOp.String;
	if (computed) {
		name = reader.name(reader.operand);
		reader.next();
	} else if (reader.op === HirOp.GetNamed || reader.op === HirOp.PeekNamed) {
		name = reader.name(reader.operand);
	}
	const { op, position: at } = reader;
	if (name !== undefined) {
		if (op === (computed ? HirOp.GetElement : HirOp.GetNamed)) {
			if (!chain || (reader.next() && reader.op === HirOp.EndChain))
				return { name, at, method: false };
		} else if (
			!chain &&
			consumers !== undefined &&
			op === (computed ? HirOp.ElementMethod : HirOp.PeekNamed) &&
			isNamespaceMethodCall(reader, consumers)
		)
			return { name, at, method: true };
	}
	reader.seek(pc);
	return undefined;
}

function isNamespaceMethodCall(reader: BodyReader, consumers: Consumers): boolean {
	const { pc } = reader;
	const count = consumers.seek(reader);
	const isCall = reader.op === HirOp.CallMethod && reader.operand === count;
	reader.seek(pc);
	return isCall;
}

/** Collects namespace-member requests by declaration before the graph places any code. */
export function bindNamespaceMembers(
	program: FunctionHir,
	functions: ReadonlyArray<FunctionHir>,
	names: NameTable,
	scope: ReadonlyMap<string, ModuleBinding>,
	imports: Array<ImportRecord>,
	exported: ReadonlyMap<string, string>,
	exports: ModuleShape["exports"],
): ReadonlyMap<SealedBody, Members> | undefined {
	const bindings = new Map<string, string>();
	for (const [name, binding] of scope)
		if (
			binding.kind === "namespace" &&
			!binding.deferred &&
			!isPlatformSourceModule(binding.specifier)
		)
			bindings.set(name, binding.specifier);
	if (bindings.size === 0) return undefined;
	const requests: Members = new Map();
	const methods: Members = new Map();
	const specifiers = new Set(bindings.values());
	const whole = new Set<string>();
	for (const { interface: entry } of exports)
		if (entry.kind === "namespace") whole.add(entry.specifier);
	for (const local of exported.values()) {
		const specifier = bindings.get(local);
		if (specifier !== undefined) whole.add(specifier);
	}
	const declarations = new Map<SealedBody, Members>();
	for (const root of [program, ...functions]) {
		const members: Members = new Map();
		const pending: Array<{
			readonly written: FunctionHir;
			readonly outer?: ReadonlyArray<string | undefined>;
		}> = [{ written: root }];
		for (const { written, outer } of pending) {
			const reader = new BodyReader(written.body, names);
			let links: Array<string | undefined> = [];
			let consumers: Consumers | undefined;
			while (reader.nextOf(USES_BINDING)) {
				const { op, operand } = reader;
				if (op === HirOp.Function) {
					if (links.some((specifier) => specifier !== undefined))
						pending.push({ written: written.functions[operand]!, outer: links });
					links = [];
					continue;
				}
				const specifier =
					operand < 0 && outer !== undefined
						? outer[~operand]
						: operand < 0 || (written === program && reader.isOwnLocal(operand))
							? bindings.get(reader.bindingName(operand))
							: undefined;
				if (op === HirOp.Link) links.push(specifier);
				else if (specifier !== undefined) {
					const member =
						op === HirOp.ReadBinding
							? namespaceMember(reader, (consumers ??= new Consumers()))
							: undefined;
					if (member === undefined) whole.add(specifier);
					else {
						addMember(members, specifier, member.name);
						addMember(requests, specifier, member.name);
						if (member.method) addMember(methods, specifier, member.name);
					}
				}
			}
		}
		if (members.size > 0) declarations.set(root.body, members);
	}
	for (const [index, record] of imports.entries()) {
		const { specifier, namespace, ...rest } = record;
		if (!namespace || !specifiers.has(specifier) || record.phase || record.dynamic)
			continue;
		const members = requests.get(specifier);
		const calls = methods.get(specifier);
		imports[index] = {
			specifier,
			...rest,
			...(whole.has(specifier) ? { namespace } : {}),
			...(members === undefined ? {} : { members: [...members] }),
			...(calls === undefined ? {} : { methods: [...calls] }),
		};
	}
	return declarations;
}

function addMember(members: Members, specifier: string, name: string): void {
	let added = members.get(specifier);
	if (added === undefined) members.set(specifier, (added = new Set()));
	added.add(name);
}

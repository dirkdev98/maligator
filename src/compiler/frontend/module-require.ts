import type { FrontendProfile } from "../frontend-profile.ts";
import { CommonJSParameter } from "../graph.ts";
import {
	BodyReader,
	Header,
	HirOp,
	OperandKind,
	OPERATIONS,
	Outer,
	OUTER_LENGTH,
	OuterFlag,
	withOperations,
} from "./hir.ts";
import type { ChangedOperation, FunctionHir, SealedBody } from "./hir.ts";
import { moduleOpAt, ModuleOperands } from "./module-operands.ts";
import type { NameTable } from "./names.ts";
import { seekConsumer } from "./outer-uses.ts";
import { spellsModuleRequire } from "./scanner.ts";

export interface ModuleRequireSite {
	readonly receiver: number;
	readonly key?: number;
	readonly require: number;
}

export type ModuleRequires = ReadonlyMap<
	SealedBody,
	ReadonlyMap<number, ModuleRequireSite>
>;

const WRAPPER_MODULE = 1;
const WRAPPER_REQUIRE = 2;

interface RequireMember {
	readonly pc: number;
	readonly receiver: number;
	readonly slot: number;
	readonly alternate?: number;
	readonly key?: number;
	readonly writes: boolean;
}

interface RequireChild {
	readonly index: number;
	readonly links: ReadonlyArray<number>;
}

interface RequireFacts {
	readonly children: ReadonlyArray<RequireChild>;
	readonly members: ReadonlyArray<RequireMember>;
	readonly rebindings: ReadonlyArray<number>;
}

const requireFacts = new WeakMap<SealedBody, RequireFacts>();

/** Projection is module-wide: a write anywhere can change which function a read observes. */
export function moduleRequires(
	source: string,
	wrapper: FunctionHir,
	names: NameTable,
	spelled: boolean,
	frontend: FrontendProfile | undefined,
): ModuleRequires | undefined {
	if (!spelled) {
		frontend?.screen("module-require-screen", source);
		if (!spellsModuleRequire(source)) return undefined;
	}
	const sites = new Map<SealedBody, Map<number, ModuleRequireSite>>();
	const pending: Array<{
		readonly written: FunctionHir;
		readonly outer?: ReadonlyArray<number>;
	}> = [{ written: wrapper }];
	for (const { written, outer } of pending) {
		const reader = new BodyReader(written.body, names);
		const root = written === wrapper;
		if (outer !== undefined)
			for (let slot = 0; slot < reader.header(Header.outers); slot++) {
				if (!outer[slot]) continue;
				if (reader.isAssigned(~slot)) return undefined;
			}
		if (
			root &&
			(reader.isAssigned(CommonJSParameter.module) ||
				reader.isAssigned(CommonJSParameter.require))
		)
			return undefined;
		const resolves = (slot: number) => {
			if (slot < 0) return outer?.[~slot] ?? 0;
			if (!root) return 0;
			if (slot === CommonJSParameter.module) return WRAPPER_MODULE;
			return slot === CommonJSParameter.require ? WRAPPER_REQUIRE : 0;
		};
		let facts = requireFacts.get(written.body);
		if (facts === undefined) {
			facts = scanRequireFacts(reader, names, written.body);
			requireFacts.set(written.body, facts);
		}
		if (facts.rebindings.some((slot) => resolves(slot) !== 0)) return undefined;
		for (const { pc, receiver, slot, key, writes, alternate } of facts.members) {
			if (resolves(slot) !== WRAPPER_MODULE) continue;
			if (writes) return undefined;
			if (alternate === undefined || resolves(alternate) !== WRAPPER_REQUIRE) continue;
			let bodySites = sites.get(written.body);
			if (bodySites === undefined)
				sites.set(written.body, (bodySites = new Map<number, ModuleRequireSite>()));
			bodySites.set(pc, { receiver, key, require: alternate });
		}
		for (const { index, links } of facts.children)
			pending.push({
				written: written.functions[index]!,
				outer: links.map(resolves),
			});
	}
	return sites.size === 0 ? undefined : sites;
}

/** Receiver slots are resolved again when this body is used in a different module revision. */
function scanRequireFacts(
	reader: BodyReader,
	names: NameTable,
	body: SealedBody,
): RequireFacts {
	const children: Array<RequireChild> = [];
	const members: Array<RequireMember> = [];
	const rebindings: Array<number> = [];
	const producers = new ModuleOperands();
	const peek = new BodyReader(body, names);
	let links: Array<number> = [];
	while (reader.next()) {
		const { op, operand, pc } = reader;
		producers.enter(reader);
		switch (op) {
			case HirOp.Link:
				links.push(operand);
				break;
			case HirOp.Function:
				children.push({ index: operand, links });
				links = [];
				break;
			case HirOp.DeleteBinding:
			case HirOp.RepeatParameter:
			case HirOp.InitializeBinding:
			case HirOp.DeclareFunction:
				if (
					operand < 0 ||
					operand === CommonJSParameter.module ||
					operand === CommonJSParameter.require
				)
					rebindings.push(operand);
				break;
			case HirOp.GetNamed:
			case HirOp.PeekNamed:
			case HirOp.GetElement:
			case HirOp.ElementMethod:
			case HirOp.NamedTarget:
			case HirOp.SetNamed:
			case HirOp.UpdateNamed:
			case HirOp.AssignNamed:
			case HirOp.SetElement:
			case HirOp.UpdateElement:
			case HirOp.AssignElement:
			case HirOp.DeleteProperty: {
				const named =
					op === HirOp.GetNamed ||
					op === HirOp.PeekNamed ||
					op === HirOp.NamedTarget ||
					op === HirOp.SetNamed ||
					op === HirOp.UpdateNamed ||
					op === HirOp.AssignNamed;
				const receiver = producers.input(0);
				if (receiver < 0 || moduleOpAt(peek, receiver) !== HirOp.ReadBinding) break;
				const slot = peek.operand;
				if (slot >= 0 && slot !== CommonJSParameter.module) break;
				const key = named ? undefined : producers.input(1);
				if (key === undefined) {
					if (reader.name(operand) !== "require") break;
				} else if (
					key < 0 ||
					moduleOpAt(peek, key) !== HirOp.String ||
					peek.name(peek.operand) !== "require"
				)
					break;
				const writes =
					op !== HirOp.GetNamed &&
					op !== HirOp.PeekNamed &&
					op !== HirOp.GetElement &&
					op !== HirOp.ElementMethod;
				const alternate =
					receiver > 0 && moduleOpAt(peek, receiver - 1) === HirOp.RequireName
						? peek.operand
						: undefined;
				members.push({ pc, receiver, slot, key, writes, alternate });
				break;
			}
		}
		producers.leave(reader);
	}
	return { children, members, rebindings };
}

const projections = new WeakMap<ReadonlyMap<number, ModuleRequireSite>, SealedBody>();
const WRAPPER_NAMES: ReadonlySet<string> = new Set(["module", "require"]);

/** Projects only reads whose two names resolve to the original, unwritten wrapper parameters. */
export function requireReader(
	body: SealedBody,
	names: NameTable,
	sites: ReadonlyMap<number, ModuleRequireSite> | undefined,
): BodyReader {
	if (sites === undefined) return new BodyReader(body, names);
	let projection = projections.get(sites);
	if (projection === undefined) {
		projection = projectReads(body, new BodyReader(body, names), sites);
		projections.set(sites, projection);
	}
	return new BodyReader(projection, names);
}

/**
 * The wrapper of a CommonJS module with each access of `sites` as a read of `require`. That can
 * be the first use of that name in a function, and the last one of `module`, so the functions
 * around it say anew which of the two they use. A function without any stays the same.
 */
export function projectRequires(
	wrapper: FunctionHir,
	names: NameTable,
	sites: ModuleRequires,
): FunctionHir {
	const done = new Map<FunctionHir, FunctionHir>();
	const pending = [wrapper];
	for (let at = pending.at(-1); at !== undefined; at = pending.at(-1)) {
		const { length } = pending;
		for (const each of at.functions) if (!done.has(each)) pending.push(each);
		if (pending.length > length) continue;
		pending.pop();
		done.set(at, projectFunction(at, names, sites.get(at.body), done));
	}
	return done.get(wrapper)!;
}

/** Does so for a function given what became of those in it. */
function projectFunction(
	written: FunctionHir,
	names: NameTable,
	sites: ReadonlyMap<number, ModuleRequireSite> | undefined,
	done: ReadonlyMap<FunctionHir, FunctionHir>,
): FunctionHir {
	if (sites === undefined && written.functions.every((each) => done.get(each) === each))
		return written;
	const functions = written.functions.map((each) => done.get(each)!);
	const { body } = requireReader(written.body, names, sites);
	return { ...written, body: withUses(body, functions, names), functions };
}

/** A copy of `body` that says for `module` and `require` whether it still has a use of them. */
function withUses(
	body: SealedBody,
	functions: ReadonlyArray<FunctionHir>,
	names: NameTable,
): SealedBody {
	const reader = new BodyReader(body, names);
	const used = new Set<number>();
	let links: Array<number> = [];
	while (reader.next()) {
		const { op, operand } = reader;
		if (op === HirOp.Link) links.push(operand);
		else if (op === HirOp.Function) {
			const child = new BodyReader(functions[operand]!.body, names);
			for (const [slot, link] of links.entries())
				if ((child.outerFlags(slot) & OuterFlag.used) !== 0) used.add(link);
			links = [];
		} else if (op !== HirOp.RequireName && takesBinding(op)) used.add(operand);
	}
	const changed = Int32Array.from(body);
	for (let slot = 0; slot < reader.header(Header.outers); slot++) {
		if (!WRAPPER_NAMES.has(reader.bindingName(~slot))) continue;
		const at = reader.outers + OUTER_LENGTH * slot + Outer.name;
		changed[at] = used.has(~slot)
			? changed[at]! | OuterFlag.used
			: changed[at]! & ~OuterFlag.used;
	}
	return changed;
}

function takesBinding(op: number): boolean {
	return OPERATIONS[op]!.operand === OperandKind.binding;
}

/** The body with its indices kept, as the closure plan and other facts of the body name those. */
function projectReads(
	body: SealedBody,
	reader: BodyReader,
	sites: ReadonlyMap<number, ModuleRequireSite>,
): SealedBody {
	const operations = new Map<number, ChangedOperation>();
	const starts = new Map<number, number>();
	const found = reader.header(Header.entry);
	let entry = found;
	for (const [member, { receiver, key, require }] of sites) {
		reader.seek(receiver - 1);
		const start = reader.position;
		const memberOp = moduleOpAt(reader, member);
		// Only an arrow function has its entry at an access, where that makes its value.
		starts.set(reader.position, start);
		if (found > start && found <= reader.position) entry = start;
		const method = memberOp === HirOp.PeekNamed || memberOp === HirOp.ElementMethod;
		const memberChain =
			moduleOpAt(reader, receiver + 1) === HirOp.Chain ? receiver + 1 : undefined;
		let direct = false;
		let optionalCall: number | undefined;
		if (method) {
			const afterMember = moduleOpAt(reader, member + 1);
			if (afterMember === HirOp.Chain || afterMember === HirOp.ChainLink)
				optionalCall = reader.pc;
			if (afterMember === HirOp.TaggedMethod) {
				const end = reader.pc + reader.operand;
				edit(reader.pc, HirOp.TaggedTemplate, reader.operand, start);
				edit(end, HirOp.EndTaggedTemplate);
			} else {
				if (optionalCall === undefined && afterMember !== HirOp.EndMethodChain)
					reader.seek(member);
				const count = seekConsumer(reader);
				if (reader.op === HirOp.CallMethod && reader.operand === count) {
					edit(reader.pc, HirOp.Call, reader.operand, start);
					direct = optionalCall === undefined;
				} else if (reader.op === HirOp.SpreadMethod) {
					edit(reader.pc, HirOp.SpreadCall, reader.operand, start);
					direct = optionalCall === undefined;
				}
			}
		}
		if (memberChain !== undefined) {
			reader.seek(memberChain);
			const end = memberChain + reader.operand;
			let firstLink: number | undefined;
			for (let pc = member + 1; pc < end; pc++) {
				const op = moduleOpAt(reader, pc);
				if (op === HirOp.Chain) pc += reader.operand;
				else if (op === HirOp.ChainLink) {
					firstLink = pc;
					break;
				}
			}
			if (firstLink === undefined) edit(end, HirOp.RequireName);
			else {
				reader.seek(firstLink);
				edit(
					firstLink,
					HirOp.Chain,
					end - firstLink,
					firstLink === optionalCall ? start : reader.position,
				);
			}
			edit(memberChain, HirOp.RequireName);
		} else if (optionalCall !== undefined) {
			reader.seek(optionalCall);
			edit(optionalCall, reader.op, reader.operand, start);
		}
		edit(receiver - 1, direct ? HirOp.CalleeBinding : HirOp.ReadBinding, require, start);
		edit(receiver, HirOp.RequireName);
		if (key !== undefined) edit(key, HirOp.RequireName);
		edit(member, HirOp.RequireName);
	}
	// What changes `target[module.require]` is at that key, so where the name of it starts.
	for (reader.seek(-1); reader.next();) {
		const start = starts.get(reader.position);
		if (start !== undefined && !operations.has(reader.pc))
			edit(reader.pc, reader.op, reader.operand, start);
	}
	return withOperations(body, entry, operations);

	function edit(pc: number, op: number, operand = 0, position?: number): void {
		const restore = reader.pc;
		reader.seek(pc);
		operations.set(pc, { op, operand, position: position ?? reader.position });
		reader.seek(restore);
	}
}

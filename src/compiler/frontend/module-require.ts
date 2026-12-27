import { CommonJSParameter } from "../graph.ts";
import { BodyReader, Header, HirOp } from "./hir.ts";
import type { FunctionHir, SealedBody } from "./hir.ts";
import { moduleOpAt, ModuleOperands } from "./module-operands.ts";
import type { NameTable } from "./names.ts";

export interface ModuleRequireSite {
	readonly receiver: number;
	readonly key?: number;
	/** The wrapper binding may need a new capture if this body only mentions `module`. */
	readonly require?: number;
}

export type ModuleRequires = ReadonlyMap<
	SealedBody,
	ReadonlyMap<number, ModuleRequireSite>
>;

const MODULE_REQUIRE = /\bmodule\s*(?:\?\.\s*\[?|[.[])\s*["']?require\b/;
const WRAPPER_MODULE = 1;
const WRAPPER_REQUIRE = 2;

interface RequireMember {
	readonly pc: number;
	readonly receiver: number;
	readonly slot: number;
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
	readonly localRequire: boolean;
	readonly otherLocalRequire: boolean;
}

const requireFacts = new WeakMap<SealedBody, RequireFacts>();

/** Projection is module-wide: a write anywhere can change which function a read observes. */
export function moduleRequires(
	source: string,
	wrapper: FunctionHir,
	names: NameTable,
	shadowedAt?: (body: SealedBody, pc: number) => boolean,
): ModuleRequires | undefined {
	if (!MODULE_REQUIRE.test(source)) return undefined;
	const sites = new Map<SealedBody, Map<number, ModuleRequireSite>>();
	const pending: Array<{
		readonly written: FunctionHir;
		readonly outer?: ReadonlyArray<number>;
		readonly hidesRequire?: boolean;
	}> = [{ written: wrapper }];
	for (const { written, outer, hidesRequire } of pending) {
		const reader = new BodyReader(written.body, names);
		const root = written === wrapper;
		let require: number | undefined = root ? CommonJSParameter.require : undefined;
		if (outer !== undefined)
			for (let slot = 0; slot < reader.header(Header.outers); slot++) {
				if (!outer[slot]) continue;
				if (reader.isAssigned(~slot)) return undefined;
				if (outer[slot] === WRAPPER_REQUIRE) require = ~slot;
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
		const localRequire = root ? facts.otherLocalRequire : facts.localRequire;
		for (const { pc, receiver, slot, key, writes } of facts.members) {
			if (resolves(slot) !== WRAPPER_MODULE) continue;
			if (writes) return undefined;
			if (shadowedAt?.(written.body, pc) ?? (localRequire || hidesRequire)) continue;
			let bodySites = sites.get(written.body);
			if (bodySites === undefined) sites.set(written.body, (bodySites = new Map()));
			bodySites.set(
				pc,
				key === undefined ? { receiver, require } : { receiver, key, require },
			);
		}
		for (const { index, links } of facts.children)
			pending.push({
				written: written.functions[index]!,
				outer: links.map(resolves),
				hidesRequire: hidesRequire || localRequire,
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
	let localRequire = false;
	let otherLocalRequire = false;
	for (let slot = 0; slot < reader.header(Header.locals); slot++) {
		if (reader.bindingName(slot) !== "require") continue;
		localRequire = true;
		otherLocalRequire ||= slot !== CommonJSParameter.require;
	}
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
				members.push({ pc, receiver, slot, key, writes });
				break;
			}
		}
		producers.leave(reader);
	}
	return { children, members, rebindings, localRequire, otherLocalRequire };
}

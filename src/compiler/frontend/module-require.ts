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
		readonly wrapperRequire?: number;
		readonly hidesRequire?: boolean;
	}> = [{ written: wrapper, wrapperRequire: CommonJSParameter.require }];
	for (const { written, outer, wrapperRequire, hidesRequire } of pending) {
		const reader = new BodyReader(written.body, names);
		const producers = new ModuleOperands();
		const peek = new BodyReader(written.body, names);
		const links: Array<number> = [];
		const root = written === wrapper;
		let require = wrapperRequire;
		let localRequire = false;
		for (let slot = 0; slot < reader.header(Header.outers); slot++) {
			if (!outer?.[slot]) continue;
			if (reader.isAssigned(~slot)) return undefined;
			if (outer[slot] === WRAPPER_REQUIRE) require = ~slot;
		}
		if (root) {
			if (
				reader.isAssigned(CommonJSParameter.module) ||
				reader.isAssigned(CommonJSParameter.require)
			)
				return undefined;
		}
		for (let slot = 0; slot < reader.header(Header.locals); slot++) {
			if (root && slot === CommonJSParameter.require) continue;
			if (reader.bindingName(slot) === "require") localRequire = true;
		}
		const resolves = (slot: number) => {
			if (slot < 0) return outer?.[~slot] ?? 0;
			if (!root) return 0;
			if (slot === CommonJSParameter.module) return WRAPPER_MODULE;
			return slot === CommonJSParameter.require ? WRAPPER_REQUIRE : 0;
		};
		while (reader.next()) {
			const { op, operand, pc } = reader;
			producers.enter(reader);
			switch (op) {
				case HirOp.Link:
					links.push(resolves(operand));
					break;
				case HirOp.Function:
					pending.push({
						written: written.functions[operand]!,
						outer: links.splice(0),
						hidesRequire: hidesRequire || localRequire,
					});
					break;
				case HirOp.DeleteBinding:
				case HirOp.RepeatParameter:
				case HirOp.InitializeBinding:
				case HirOp.DeclareFunction:
					if (resolves(operand) !== 0) return undefined;
					break;
				case HirOp.GetNamed:
				case HirOp.PeekNamed:
				case HirOp.GetElement:
				case HirOp.ElementMethod:
				case HirOp.NamedTarget:
				case HirOp.SetNamed:
				case HirOp.UpdateNamed:
				case HirOp.AssignNamed:
				case HirOp.PeekElement:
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
					if (receiver < 0) break;
					if (
						moduleOpAt(peek, receiver) !== HirOp.ReadBinding ||
						resolves(peek.operand) !== WRAPPER_MODULE
					)
						break;
					const key = named ? -1 : producers.input(1);
					if (named ? reader.name(operand) !== "require" : key < 0) break;
					if (!named) {
						if (
							moduleOpAt(peek, key) !== HirOp.String ||
							peek.name(peek.operand) !== "require"
						)
							break;
					}
					switch (op) {
						case HirOp.GetNamed:
						case HirOp.PeekNamed:
						case HirOp.GetElement:
						case HirOp.ElementMethod: {
							if (shadowedAt?.(written.body, pc) ?? (localRequire || hidesRequire)) break;
							let bodySites = sites.get(written.body);
							if (bodySites === undefined) {
								bodySites = new Map();
								sites.set(written.body, bodySites);
							}
							bodySites.set(
								pc,
								named ? { receiver, require } : { receiver, key, require },
							);
							break;
						}
						case HirOp.PeekElement:
							break;
						default:
							return undefined;
					}
					break;
				}
			}
			producers.leave(reader);
		}
	}
	return sites.size === 0 ? undefined : sites;
}

import { CommonJSParameter } from "../graph.ts";
import { BodyReader, HirOp, OperandKind, OPERATIONS } from "./hir.ts";
import type { FunctionHir } from "./hir.ts";
import { moduleRequires } from "./module-require.ts";
import type { NameTable } from "./names.ts";

/** What an outer slot of a function in the wrapper stands for: its `require`, or anything else. */
type Links = ReadonlyArray<boolean>;

/** Calls `visit` with each function in `root`, that one first, and where it starts in the source. */
function eachFunction(
	root: FunctionHir,
	names: NameTable,
	visit: (written: FunctionHir, start: number, links: Links, reader: BodyReader) => void,
): void {
	const pending = [{ written: root, start: 0, links: [] as Links }];
	for (const { written, start, links } of pending) {
		const reader = new BodyReader(written.body, names);
		visit(written, start, links, reader);
		reader.seek(-1);
		let linked: Array<boolean> = [];
		while (reader.next()) {
			const { op, operand, position } = reader;
			if (op === HirOp.Link)
				linked.push(
					operand < 0
						? links[~operand] === true
						: written === root && operand === CommonJSParameter.require,
				);
			else if (OPERATIONS[op]!.operand === OperandKind.function) {
				pending.push({
					written: written.functions[operand]!,
					start: start + position,
					links: linked,
				});
				linked = [];
			}
		}
	}
}

/**
 * Reads of `module.require` by the offset of their `module`, with where a parse has the use of
 * `require` that it makes of each. It starts earlier if the `module` is in parentheses.
 */
export type RequireReads = Map<number, number>;

/**
 * The reads of `module.require` in a CommonJS module that give the `require` of the wrapper, unless
 * something may hide that name there. Undefined without any.
 */
export function wrapperRequires(
	text: string,
	wrapper: FunctionHir,
	names: NameTable,
): RequireReads | undefined {
	const sites = moduleRequires(text, wrapper, names, () => false);
	if (sites === undefined) return undefined;
	const reads: RequireReads = new Map();
	eachFunction(wrapper, names, ({ body }, start, _, reader) => {
		for (const { receiver } of sites.get(body)?.values() ?? []) {
			reader.seek(receiver);
			reads.set(start + reader.position, start + reader.position);
		}
	});
	return reads.size > 0 ? reads : undefined;
}

/** Those of `reads` that are uses of the wrapper's own `require` once they are parsed as such. */
export function visibleRequires(
	reads: RequireReads,
	wrapper: FunctionHir,
	names: NameTable,
): RequireReads {
	const uses = new Map(Array.from(reads, ([receiver, use]) => [use, receiver]));
	const visible: RequireReads = new Map();
	eachFunction(wrapper, names, (written, start, links, reader) => {
		while (reader.next()) {
			const { op, operand } = reader;
			if (OPERATIONS[op]!.operand !== OperandKind.binding) continue;
			const receiver = uses.get(start + reader.position);
			if (receiver === undefined) continue;
			const isVisible =
				operand < 0
					? links[~operand] === true
					: written === wrapper && operand === CommonJSParameter.require;
			if (isVisible) visible.set(receiver, receiver);
		}
	});
	return visible;
}

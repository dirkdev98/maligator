import { FamilyAnalysis } from "./analysis.ts";
import { familyIr, isConstant, Op, READ_CONTEXT } from "./ir.ts";
import type { FamilyIr } from "./ir.ts";
import { runtime } from "./runtime-operations.ts";
import type { ContextWrite } from "./value-answers.ts";

const APPEND = runtime("appendOwnedText");
const SEAL = runtime("readSealedContext");

interface Body {
	readonly name: string;
	readonly ir: FamilyIr;
}

interface OwnedTextCell {
	readonly owner: Body;
	readonly ambiguousWrite: boolean;
	readonly stores: ReadonlyArray<readonly [Body, ContextWrite]>;
}

export interface OwnedTextEdits {
	readonly appends: ReadonlyArray<number>;
	readonly seals: ReadonlyArray<number>;
}

interface ContextRead {
	readonly body: Body;
	readonly site: number;
	readonly ambiguous: boolean;
}

/** Nothing consumes the loaded prefix or the sum except this update to the same slot. */
function appendRead(body: Body, store: ContextWrite): number {
	const { ir } = body;
	const add = store.value;
	if (ir.op[add] !== Op.Add) return -1;
	const read = ir.a[add]!;
	if (
		ir.op[read] !== Op.Runtime ||
		ir.a[read] !== READ_CONTEXT ||
		ir.b[add] === read ||
		ir.operands[ir.b[read]!] !== store.object
	)
		return -1;
	const { users, userStart } = FamilyAnalysis.answer(ir, "optimize", "uses");
	if (
		userStart[read + 1]! - userStart[read]! !== 1 ||
		users[userStart[read]!] !== add ||
		userStart[add + 1]! - userStart[add]! !== 1 ||
		users[userStart[add]!] !== store.site
	)
		return -1;
	// Until the update is stored, the read must keep the original prefix. A
	// constant between the operations can neither observe nor change the slot.
	for (let site = read + 1; site < store.site; site++) {
		if (site !== add && !isConstant(ir.op[site]!)) return -1;
	}
	return read;
}

function returnsText({ body, site }: ContextRead): boolean {
	const { ir } = body;
	const { users, userStart } = FamilyAnalysis.answer(ir, "optimize", "uses");
	return (
		userStart[site + 1]! - userStart[site]! === 1 &&
		ir.op[users[userStart[site]!]!] === Op.Return
	);
}

export function assignOwnedText(
	reads: ReadonlyMap<Body, ReadonlyMap<number, ReadonlyArray<OwnedTextCell>>>,
): ReadonlyMap<string, OwnedTextEdits> {
	const byCell = new Map<OwnedTextCell, Array<ContextRead>>();
	for (const [body, sites] of reads)
		for (const [site, cells] of sites)
			for (const cell of cells) {
				let uses = byCell.get(cell);
				if (uses === undefined) byCell.set(cell, (uses = []));
				uses.push({ body, site, ambiguous: cells.length !== 1 });
			}

	const edits = new Map<string, { appends: Array<number>; seals: Array<number> }>();
	const editing = (body: Body) => {
		let edit = edits.get(body.name);
		if (edit === undefined) edits.set(body.name, (edit = { appends: [], seals: [] }));
		return edit;
	};
	for (const [cell, uses] of byCell) {
		if (cell.ambiguousWrite || uses.some(({ ambiguous }) => ambiguous)) continue;
		const appends = new Map<Body, Map<number, number>>();
		let initialText = false;
		let eligible = true;
		for (const [body, write] of cell.stores) {
			const op = body.ir.op[write.value];
			if (op === Op.String) {
				initialText = true;
				continue;
			}
			if (op === Op.Undefined) continue;
			const read = appendRead(body, write);
			if (
				read < 0 ||
				!uses.some(({ body: reader, site }) => reader === body && site === read)
			) {
				eligible = false;
				break;
			}
			let pending = appends.get(body);
			if (pending === undefined) appends.set(body, (pending = new Map<number, number>()));
			pending.set(read, write.value);
		}
		if (!eligible || !initialText || appends.size === 0) continue;
		const outputs = uses.filter(({ body, site }) => !appends.get(body)?.has(site));
		// Sealing invalidates spare capacity. A binding that can be observed
		// repeatedly needs the ordinary persistent prefix representation.
		if (
			outputs.length !== 1 ||
			outputs[0]!.body !== cell.owner ||
			!returnsText(outputs[0]!)
		)
			continue;
		for (const { body, site } of uses) {
			const add = appends.get(body)?.get(site);
			if (add === undefined) editing(body).seals.push(site);
			else editing(body).appends.push(add);
		}
	}
	return edits;
}

/** Applies exactly the access changes recorded against the declaration's operation numbers. */
export function applyOwnedText(
	ir: FamilyIr,
	edits: OwnedTextEdits,
): FamilyIr | undefined {
	const op = ir.op.slice();
	const a = ir.a.slice();
	const b = ir.b.slice();
	const c = ir.c.slice();
	const operands = new Int32Array(ir.operands.length + edits.appends.length * 2);
	operands.set(ir.operands);
	let next = ir.operands.length;
	const contextKinds = new Map(ir.contextKinds);
	for (const site of edits.seals) {
		if (ir.op[site] !== Op.Runtime || ir.a[site] !== READ_CONTEXT) return undefined;
		a[site] = SEAL;
		contextKinds.delete(site);
	}
	for (const site of edits.appends) {
		if (ir.op[site] !== Op.Add) return undefined;
		op[site] = Op.Runtime;
		a[site] = APPEND;
		b[site] = next;
		c[site] = 2;
		operands[next++] = ir.a[site]!;
		operands[next++] = ir.b[site]!;
	}
	return familyIr(
		{ ...ir, contextKinds: contextKinds.size ? contextKinds : undefined },
		{ ...ir, op, a, b, c, operands },
	);
}

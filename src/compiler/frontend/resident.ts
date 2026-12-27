import type { ModuleTarget } from "../module-names.ts";
import type { PrivateNames } from "./classes-private.ts";
import {
	BodyFlag,
	BodyReader,
	Header,
	HirOp,
	LocalKind,
	MemberKind,
	OperandKind,
	OPERATIONS,
	popsOf,
} from "./hir.ts";
import type { FunctionHir } from "./hir.ts";
import type { DynamicImport, EmbedCallSpan } from "./module-syntax.ts";
import type { ParsedProgram, ParseOptions, TemplateSite } from "./parser.ts";
import type { TypeEdits } from "./type-syntax.ts";
import type { BodyWriter } from "./writer.ts";

/** An accepted version of a module, which the next one can take functions from. */
export interface ResidentModule {
	readonly text: string;
	readonly options: ParseOptions;
	readonly parsed: ParsedProgram;
}

/**
 * The bits of `FunctionHir.context`. The first are what a parse takes from the code around a
 * function, so that only the same code in the same surroundings gives the same HIR. After them
 * comes what it says of its own code for that around it. The rest is how deeply it was nested.
 */
export const Context = {
	strict: 1,
	/** An arrow function where `await` or `yield` is no name, so its parameters can't have it. */
	await: 2,
	yield: 4,
	/** After an import of the module for assets, whose calls the parser takes down. */
	embeds: 8,
	/** Where an object or an `eval` can add names, so that uses have operations for that. */
	dynamic: 16,
	/**
	 * An arrow function that has its `this`, `super` and `new.target` from the initializer of a
	 * field or a static block, or else from a member of a class or a derived constructor.
	 */
	initializer: 32,
	member: 64,
	derived: 128,
	/** Its body is in braces, so nothing that follows can become a part of it. */
	braces: 1 << 8,
	/** An arrow function that has `this`, or a declaration of `arguments`. */
	receiver: 1 << 9,
	arguments: 1 << 10,
	/** It or a function in it has `import.meta`, or a call that may be of a loader. */
	importMeta: 1 << 11,
	loader: 1 << 12,
	/** It or a function in it has a private name, which a class around it may have to declare. */
	privateNames: 1 << 13,
} as const;
const SURROUNDINGS = Context.braces - 1;
/** What goes for the code around a function if it does for the function. */
export const WITHIN = Context.importMeta | Context.loader | Context.privateNames;
export const DEPTH_SHIFT = 14;

/** The flags of a body that something in front of its first token decides. */
const ROLE_FLAGS =
	BodyFlag.arrow |
	BodyFlag.method |
	BodyFlag.async |
	BodyFlag.generator |
	BodyFlag.derivedConstructor;

/**
 * What a function is to the code around it. Two of one name are the same only in one role, so an
 * arrow function that was taken over still has the `new.target` and `super` of a function.
 */
export const Role = {
	declaration: 0,
	arrow: 1,
	/** Of an object. */
	method: 2,
	named: 3,
	constructor: 4,
	/** Any other method of a class. */
	member: 5,
	field: 6,
} as const;
export type Role = (typeof Role)[keyof typeof Role];

/** A function of the version before. */
export interface ResidentFunction {
	readonly written: FunctionHir;
	/** Its offset in that version. */
	readonly start: number;
	/** The function that it is in, and which operation makes it there. */
	readonly parent: ResidentFunction | undefined;
	readonly madeAt: number;
	readonly key: number;
	/** Whether the new version has a function for it already. */
	isTaken: boolean;
	children: Children | undefined;
}

interface Children {
	readonly byStart: ReadonlyMap<number, ResidentFunction>;
	/** By name and role, without those that have both in common. */
	readonly byKey: ReadonlyMap<number, ResidentFunction | undefined>;
}

/** The lists of a parse that functions add to, and that no body has. */
export interface ModuleSites {
	readonly templates: ReadonlyArray<TemplateSite>;
	readonly dynamicImports: ReadonlyArray<DynamicImport>;
	readonly importMeta: number | undefined;
	readonly embedCalls: ReadonlyArray<readonly [number, EmbedCallSpan]>;
}

/**
 * Finds the functions of a module in the version before it, for one parse. A function that nothing
 * changed is taken over with its HIR, without a look at its tokens.
 *
 * A function is the one of before if it is in the same function and the text on one side of it is
 * all the same, or else if it is the only one there with its name and role. Between two edits an
 * anonymous function has neither, and is parsed again.
 */
export class ResidentBodies {
	/**
	 * What the parse did: for how many functions it found the one of before, and how many it took
	 * over, with how much source. Those in a function that it took over don't count.
	 */
	readonly counts = { checked: 0, functions: 0, codeUnits: 0 };
	readonly #taken: Array<ResidentFunction> = [];
	readonly #typeEdits: RowsByStart;
	readonly #templates: RowsByStart;
	readonly #dynamicImports: RowsByStart;
	readonly #embedCalls: ReadonlyArray<readonly [number, EmbedCallSpan]>;
	readonly #embedCallsByStart: RowsByStart;
	readonly root: ResidentFunction | undefined;
	readonly #before: ResidentModule;
	readonly #text: string;
	/** Where the versions start to differ. */
	readonly #changed: number;
	/** From where on they are the same again, in the version before. */
	readonly #tail: number;
	/** How much further on that is in the new version. */
	readonly #shift: number;

	constructor(before: ResidentModule, text: string, options: ParseOptions) {
		const { program, names, templateSites = [], typeEdits } = before.parsed;
		const { dynamicImports = [], embedCalls = NO_CALLS } = program;
		const calls = (this.#embedCalls = [...embedCalls]);
		const { ranges } = typeEdits?.columns ?? NO_EDITS;
		this.#typeEdits = new RowsByStart(ranges.length / 2, (edit) => ranges[2 * edit]!);
		this.#templates = new RowsByStart(
			templateSites.length,
			(site) => templateSites[site]!.quasi,
		);
		this.#dynamicImports = new RowsByStart(
			dynamicImports.length,
			(site) => dynamicImports[site]!.start,
		);
		this.#embedCallsByStart = new RowsByStart(
			calls.length,
			(call) => calls[call]![1].start,
		);
		this.#before = before;
		this.#text = text;
		this.#shift = text.length - before.text.length;
		this.#changed = commonStart(before.text, text);
		this.#tail =
			before.text.length -
			commonEnd(
				before.text,
				text,
				Math.min(before.text.length, text.length) - this.#changed,
			);
		this.root =
			names === options.names && isSameGrammar(before.options, options)
				? {
						written: program,
						start: 0,
						parent: undefined,
						madeAt: -1,
						key: 0,
						isTaken: true,
						children: undefined,
					}
				: undefined;
	}

	/** The function of before, in `parent`, that the one at `start` still is. */
	find(
		parent: ResidentFunction | undefined,
		name: number,
		role: Role,
		start: number,
	): ResidentFunction | undefined {
		if (parent === undefined) return undefined;
		const { byStart, byKey } = (parent.children ??= this.#childrenOf(parent));
		const key = keyOf(name, role);
		const isBefore = start < this.#changed;
		const isPlaced = isBefore || start - this.#shift >= this.#tail;
		let found: ResidentFunction | undefined;
		if (isPlaced) found = byStart.get(isBefore ? start : start - this.#shift);
		else {
			found = byKey.get(key);
			// Outside of the edits it has a place of its own, which isn't this one.
			if (found && (found.start < this.#changed || found.start >= this.#tail))
				return undefined;
		}
		if (found === undefined || found.isTaken || found.key !== key) return undefined;
		found.isTaken = true;
		this.counts.checked++;
		return found;
	}

	/**
	 * Whether the function at `start` has the HIR of `found`, which it is. `context` has its
	 * surroundings and depth, and `kind` the `BodyFlag` bits for what is in front of it.
	 */
	isSame(found: ResidentFunction, start: number, context: number, kind: number): boolean {
		const { body, context: before = 0 } = found.written;
		const { text } = this.#before;
		const end = found.start + body[Header.length]!;
		return (
			(before & Context.braces) !== 0 &&
			((before ^ context) & SURROUNDINGS) === 0 &&
			// It may have as many levels in it as fitted at its depth of before.
			before >> DEPTH_SHIFT >= context >> DEPTH_SHIFT &&
			(body[Header.flags]! & ROLE_FLAGS) === kind &&
			(end <= this.#changed ||
				found.start >= this.#tail ||
				this.#text.startsWith(text.slice(found.start, end), start))
		);
	}

	/** Counts `found` as taken over. Returns the starts of the lines in it, from `start` on. */
	take(found: ResidentFunction, start: number): Array<number> {
		const { written, start: from } = found;
		this.#taken.push(found);
		const length = written.body[Header.length]!;
		this.counts.functions++;
		this.counts.codeUnits += length;
		const { lineStarts } = this.#before.parsed.program;
		const lines: Array<number> = [];
		for (
			let line = firstAfter(lineStarts, from);
			line < lineStarts.length && lineStarts[line]! < from + length;
			line++
		)
			lines.push(lineStarts[line]! - from + start);
		return lines;
	}

	/** What `found` adds to the lists of the module when it is at `start`. */
	sites(
		{ written, start: from }: ResidentFunction,
		start: number,
	): ModuleSites | undefined {
		const { program, templateSites = [], names } = this.#before.parsed;
		const hasMeta = (written.context! & Context.importMeta) !== 0;
		const { dynamicImports = [] } = program;
		const to = from + written.body[Header.length]!;
		// Its tag can be the function itself, which then has the same position.
		const templates = this.#templates.within(from, to);
		const imports = this.#dynamicImports.within(from, to);
		const calls = this.#embedCallsByStart.within(from, to);
		if (
			!hasMeta &&
			templates.length === 0 &&
			imports.length === 0 &&
			calls.length === 0
		)
			return undefined;
		const shift = start - from;
		return {
			templates: templates.map((site) => {
				const { position, quasi } = templateSites[site]!;
				return { position: position + shift, quasi: quasi + shift };
			}),
			dynamicImports: imports.map((index) => {
				const site = dynamicImports[index]!;
				return {
					...site,
					start: site.start + shift,
					sourceStart: site.sourceStart + shift,
				};
			}),
			importMeta: hasMeta ? start + firstImportMeta(written, names) : undefined,
			embedCalls: calls
				.map((call) => this.#embedCalls[call]!)
				.filter(([, span]) => span.end <= to)
				.map(([position, span]) => [
					position + shift,
					{ ...span, start: span.start + shift, end: span.end + shift },
				]),
		};
	}

	/** Adds the type syntax of `found` to `edits`, for when that is at `start`. */
	retype(
		{ written, start: from }: ResidentFunction,
		start: number,
		edits: TypeEdits,
	): void {
		const { typeEdits } = this.#before.parsed;
		if (typeEdits === undefined || typeEdits.length === 0) return;
		const { ranges, replacements } = typeEdits.columns;
		const to = from + written.body[Header.length]!;
		const shift = start - from;
		for (const edit of this.#typeEdits.within(from, to)) {
			const editStart = ranges[2 * edit]!;
			const editEnd = ranges[2 * edit + 1]!;
			// One that only adds something at its start is of the code around it.
			if (editEnd <= to && (editStart > from || editEnd > editStart))
				edits.add(editStart + shift, editEnd + shift, replacements[edit]);
		}
	}

	/**
	 * Has `privateNames` know the names that `written` and the functions in it use, as the parse
	 * of its tokens at `start` would. A class around it may not declare one of them any longer.
	 */
	usePrivateNames(
		written: FunctionHir,
		start: number,
		privateNames: PrivateNames,
		writer: BodyWriter,
	): void {
		if ((written.context! & Context.privateNames) === 0) return;
		const reader = new BodyReader(written.body, this.#before.parsed.names);
		const tests = privateTests(reader);
		reader.seek(-1);
		const declared: Array<Set<number>> = [];
		while (reader.next()) {
			const { op, operand, pc } = reader;
			const position = start + reader.position;
			if (OPERATIONS[op]!.operand === OperandKind.function)
				this.usePrivateNames(written.functions[operand]!, position, privateNames, writer);
			else if (op === HirOp.Class) {
				privateNames.open();
				declared.push(new Set());
			} else if (op === HirOp.ClassBody) privateNames.startElements();
			else if (op === HirOp.EndClass) {
				privateNames.close(writer);
				declared.pop();
			} else if (op === HirOp.PrivateMember) {
				const name = reader.tableName(operand);
				const names = declared.at(-1)!;
				// The second one of a getter and a setter adds nothing.
				if (names.size !== names.add(name).size)
					privateNames.declare(name, MemberKind.field, false, position, position);
			} else if (op === HirOp.PrivateKey) {
				privateNames.use(reader.tableName(operand), position, tests.has(pc));
				if (isCalled(reader)) privateNames.called();
				reader.seek(pc);
			}
		}
	}

	/**
	 * The function of before if the new one, which was parsed, turned out to be the same. Without
	 * braces around its body only that tells.
	 */
	settle({ written: before }: ResidentFunction, after: FunctionHir): FunctionHir {
		const isSame =
			((before.context! ^ after.context!) & ((1 << DEPTH_SHIFT) - 1)) === 0 &&
			before.context! >= after.context! &&
			before.body.length === after.body.length &&
			before.functions.every((child, index) => child === after.functions[index]) &&
			before.body.every((word, index) => word === after.body[index]);
		return isSame ? before : after;
	}

	/**
	 * How many of the functions that `after` took over have a name whose meaning is another one
	 * now. It looks at the operations of all that was parsed, so only a trace asks for it.
	 */
	rebound(after: ParsedProgram): number {
		const taken = new Map(this.#taken.map((found) => [found.written.body, found]));
		let count = 0;
		const root: Placed = { written: after.program, parent: undefined, madeAt: -1 };
		const pending: Array<Placed> = [root];
		const add = (written: FunctionHir, parent: Placed, madeAt: number) =>
			pending.push({ written, parent, madeAt });
		for (const declaration of after.functions) add(declaration, root, -1);
		for (const place of pending) {
			const before = taken.get(place.written.body);
			const reader = new BodyReader(place.written.body, after.names);
			if (before !== undefined) {
				let isSame = true;
				for (let slot = 0; slot < reader.header(Header.outers) && isSame; slot++)
					isSame =
						meaningOf(before, slot, after.names) === meaningOf(place, slot, after.names);
				if (!isSame) count++;
			} else if (place.written.functions.length > 0)
				while (reader.next())
					if (OPERATIONS[reader.op]!.operand === OperandKind.function)
						add(place.written.functions[reader.operand]!, place, reader.pc);
		}
		return count;
	}

	#childrenOf(parent: ResidentFunction): Children {
		const { written, start } = parent;
		const { parsed, text } = this.#before;
		const byStart = new Map<number, ResidentFunction>();
		const byKey = new Map<number, ResidentFunction | undefined>();
		const end = written === parsed.program ? text.length : start + written.body[Header.length]!;
		const add = (child: FunctionHir, at: number, madeAt: number, member?: Role) => {
			// Going on after one that ends too late would skip code that isn't in it.
			if (at < start || at + child.body[Header.length]! > end)
				throw new Error("a function of the version before is outside of the one around it");
			const reader = new BodyReader(child.body, parsed.names);
			const name = reader.tableName(reader.header(Header.name));
			const key = keyOf(name, member ?? roleOf(reader));
			const place = {
				written: child,
				start: at,
				parent,
				madeAt,
				key,
				isTaken: false,
				children: undefined,
			};
			byStart.set(at, place);
			byKey.set(key, byKey.has(key) ? undefined : place);
		};
		if (written.functions.length > 0) {
			const reader = new BodyReader(written.body, parsed.names);
			while (reader.next()) {
				if (OPERATIONS[reader.op]!.operand !== OperandKind.function) continue;
				const { operand, position, pc } = reader;
				const member =
					reader.next() && reader.op === HirOp.Member
						? MEMBER_ROLES[reader.operand & 7]
						: undefined;
				reader.seek(pc);
				add(written.functions[operand]!, start + position, pc, member);
			}
		}
		if (written === parsed.program)
			for (const declaration of parsed.functions) add(declaration, declaration.start, -1);
		return { byStart, byKey };
	}
}

const NO_CALLS: ReadonlyMap<number, EmbedCallSpan> = new Map();
const NO_EDITS: Pick<TypeEdits["columns"], "ranges"> = { ranges: [] };

/** Finds the rows of a list that start in a function, without a look at those of the others. */
class RowsByStart {
	readonly #startOf: (row: number) => number;
	#rows: Int32Array | undefined;
	readonly #length: number;

	constructor(length: number, startOf: (row: number) => number) {
		this.#length = length;
		this.#startOf = startOf;
	}

	/** In the order of the list: of two at one place, that in which a parse found them counts. */
	within(from: number, to: number): Array<number> {
		if (this.#length === 0) return [];
		const startOf = this.#startOf;
		const rows = (this.#rows ??= Int32Array.from(
			{ length: this.#length },
			(_, row) => row,
		).sort((left, right) => startOf(left) - startOf(right)));
		let first = 0;
		for (let end = rows.length; first < end;) {
			const middle = (first + end) >> 1;
			if (startOf(rows[middle]!) < from) first = middle + 1;
			else end = middle;
		}
		let end = first;
		while (end < rows.length && startOf(rows[end]!) < to) end++;
		return [...rows.subarray(first, end)].sort((left, right) => left - right);
	}
}

/** A function in the one that has it, with the operation that makes it there. */
interface Placed {
	readonly written: FunctionHir;
	readonly parent: Placed | undefined;
	/** Or -1 for a declaration of the module, which none makes. */
	readonly madeAt: number;
}

/**
 * Which declaration an outer slot of a function is about: how many functions out, and which one
 * there of those with its name. Two versions can be compared by that, unlike by their slots.
 */
function meaningOf(place: Placed, slot: number, names: ParsedProgram["names"]): string {
	const inner = new BodyReader(place.written.body, names);
	const name = inner.tableName(inner.outerName(slot));
	let outer = slot;
	let at = place;
	for (let level = 1; at.parent !== undefined; level++) {
		const reader = new BodyReader(at.parent.written.body, names);
		let operand = -1;
		if (at.madeAt < 0) {
			for (let local = 0; local < reader.header(Header.locals); local++)
				if (
					reader.isOwnLocal(local) &&
					reader.tableName(reader.localName(local)) === name
				)
					operand = local;
			if (operand < 0) return "global";
		} else {
			// The `Link`s of its outer names come right before it, in their order.
			reader.seek(at.madeAt - at.written.body[Header.outers]! + outer);
			operand = reader.operand;
		}
		if (operand >= 0) {
			let rank = 0;
			for (let local = 0; local < operand; local++)
				if (reader.localName(local) === reader.localName(operand)) rank++;
			return `${level} ${rank} ${reader.localKind(operand)}`;
		}
		outer = ~operand;
		at = at.parent;
	}
	return "global";
}

function keyOf(name: number, role: Role): number {
	return 8 * name + role;
}

/** By `MemberKind`. */
const MEMBER_ROLES: ReadonlyArray<Role> = Object.values(MemberKind).map((kind) =>
	kind === MemberKind.constructor
		? Role.constructor
		: kind === MemberKind.field
			? Role.field
			: Role.member,
);

/** Of a function that is no member of a class, which only the operation after it tells. */

function roleOf(reader: BodyReader): Role {
	const flags = reader.header(Header.flags);
	if (flags & BodyFlag.arrow) return Role.arrow;
	if (flags & BodyFlag.method) return Role.method;
	const last = reader.header(Header.locals) - 1;
	return last >= 0 && reader.localKind(last) === LocalKind.self
		? Role.named
		: Role.declaration;
}

/** Whether the same text is the same program with both. */
function isSameGrammar(before: ParseOptions, after: ParseOptions): boolean {
	return (
		before.goal === after.goal &&
		before.dialect === after.dialect &&
		(before.strict ?? false) === (after.strict ?? false) &&
		(before.commonJS ?? false) === (after.commonJS ?? false) &&
		(before.runtimeImports ?? false) === (after.runtimeImports ?? false) &&
		(before.directEval ?? false) === (after.directEval ?? false) &&
		// Code of `eval` also depends on the place that calls it. It has no next version.
		before.eval === undefined &&
		after.eval === undefined &&
		isSameData(before.aliases, after.aliases)
	);
}

/** How much of the start of two texts is the same. The host compares whole ranges at once. */
function commonStart(before: string, after: string): number {
	let same = 0;
	let end = Math.min(before.length, after.length);
	while (same < end) {
		const middle = (same + end + 1) >> 1;
		if (before.slice(same, middle) === after.slice(same, middle)) same = middle;
		else end = middle - 1;
	}
	return same;
}

/** How much of the end of two texts is the same, up to `limit`. */
function commonEnd(before: string, after: string, limit: number): number {
	let same = 0;
	let end = limit;
	while (same < end) {
		const middle = (same + end + 1) >> 1;
		const isSame =
			before.slice(before.length - middle, before.length - same) ===
			after.slice(after.length - middle, after.length - same);
		if (isSame) same = middle;
		else end = middle - 1;
	}
	return same;
}

/** The first of `sorted` after `offset`. */
function firstAfter(sorted: Int32Array, offset: number): number {
	let low = 0;
	let high = sorted.length;
	while (low < high) {
		const middle = (low + high) >> 1;
		if (sorted[middle]! <= offset) low = middle + 1;
		else high = middle;
	}
	return low;
}

/** The indexes of the `PrivateKey`s that an `in` looks for. */
function privateTests(reader: BodyReader): ReadonlySet<number> {
	const tests = new Set<number>();
	/** By height of the stack: the last key there. */
	const keys: Array<number> = [];
	let height = 0;
	while (reader.next()) {
		const operation = OPERATIONS[reader.op]!;
		height -= popsOf(operation, reader.operand);
		if (reader.op === HirOp.PrivateKey) keys[height] = reader.pc;
		else if (reader.op === HirOp.HasPrivate) tests.add(keys[height]!);
		height += operation.pushes;
	}
	return tests;
}

/** Whether what has the key at the current operation is only called right there. */
function isCalled(reader: BodyReader): boolean {
	const next = () => (reader.next() ? reader.op : undefined);
	if (next() !== HirOp.ElementMethod) return false;
	const after = next();
	// A method that is called with `?.` counts as read.
	return after !== HirOp.TaggedMethod && after !== HirOp.EndMethodChain;
}

/** Where `import.meta` comes first in a function that has it, from the start of that. */
function firstImportMeta(root: FunctionHir, names: ParsedProgram["names"]): number {
	let first = Infinity;
	const pending = [{ written: root, start: 0 }];
	for (const { written, start } of pending) {
		const reader = new BodyReader(written.body, names);
		while (reader.next())
			if (reader.op === HirOp.ImportMeta)
				first = Math.min(first, start + reader.position);
			else if (OPERATIONS[reader.op]!.operand === OperandKind.function) {
				const child = written.functions[reader.operand]!;
				if (child.context! & Context.importMeta)
					pending.push({ written: child, start: start + reader.position });
			}
	}
	return first;
}

/** Whether two versions of a function have the same operations, also in the functions in it. */
export function isSameFunction(before: FunctionHir, after: FunctionHir): boolean {
	return before.body === after.body && before.functions === after.functions;
}

/**
 * How much memory a version holds on to: its text, bodies, names and what it knows of places in
 * the text. The bodies of a restored version are views of one buffer, which any of them keeps
 * whole.
 */
export function residentBytes({ text, parsed }: ResidentModule): number {
	const { names, typeEdits, statementBoundaries, lockedWriteSites } = parsed;
	let bytes = 2 * text.length + names.bytes + 24 * (typeEdits?.length ?? 0);
	for (const rowsOf of [statementBoundaries, lockedWriteSites])
		for (const rows of rowsOf?.values() ?? [])
			for (const row of rows) bytes += 8 * row.length;
	const buffers = new Set<ArrayBufferLike>([parsed.program.lineStarts.buffer]);
	const pending: Array<FunctionHir> = [parsed.program, ...parsed.functions];
	for (const { body, functions } of pending) {
		buffers.add(body.buffer);
		for (const inner of functions) pending.push(inner);
	}
	for (const { byteLength } of buffers) bytes += byteLength;
	return bytes;
}

/** A function that is lowered on its own, and what the names from outside it stand for by slot. */
export interface ResidentUnit {
	readonly written: FunctionHir;
	readonly answers: ReadonlyArray<ModuleTarget>;
}

export interface Rebinding {
	/** Whether the unit has other operations. */
	readonly changed: boolean;
	/** The outer slots that have another answer, unless the unit changed and has other slots. */
	readonly slots: ReadonlyArray<number>;
}

/**
 * What is different of a unit since `before`, or undefined if its record can stay. It asks once
 * per name, however often the unit uses that.
 */
export function rebind(
	before: ResidentUnit | undefined,
	{ written, answers }: ResidentUnit,
): Rebinding | undefined {
	if (before === undefined || !isSameFunction(before.written, written))
		return { changed: true, slots: [] };
	// Its record names all that is around it, which no slot stands for.
	if (written.body[Header.flags]! & BodyFlag.containsDirectEval)
		return { changed: true, slots: [] };
	const slots: Array<number> = [];
	for (const [slot, answer] of answers.entries())
		if (!isSameData(before.answers[slot], answer)) slots.push(slot);
	return slots.length > 0 ? { changed: false, slots } : undefined;
}

/** Whether two values are equal that are made of plain objects and primitives. */
function isSameData(before: unknown, after: unknown): boolean {
	if (Object.is(before, after)) return true;
	if (typeof before !== "object" || typeof after !== "object") return false;
	if (before === null || after === null) return false;
	const had = Object.entries(before);
	const has = new Map(Object.entries(after));
	return (
		had.length === has.size &&
		had.every(([key, value]) => has.has(key) && isSameData(value, has.get(key)))
	);
}

import { ORDINARY_SHAPED_FIELDS } from "./abi.ts";
import type { FamilyAnalysis } from "./analysis.ts";
import { Root, SEVERAL, stepOf } from "./calls.ts";
import type { Found, Origin } from "./calls.ts";
import type { CopyableBody } from "./copies.ts";
import type { PrivateEntry } from "./entries.ts";
import { keepsAll, keptNames, orderFields } from "./field-order.ts";
import type { AddedNames, Maker } from "./field-order.ts";
import { definedFieldName, namesKey } from "./fields.ts";
import { COMMONJS_WRAPPER } from "./graph.ts";
import {
	CLOSED,
	closingText,
	countOf,
	fieldTypes,
	FamilyFlag,
	FREE,
	freeText,
	isClosedLayout,
	isConstant,
	isKeptLayout,
	KEPT,
	lacksFamilyFlag,
	layoutId,
	layoutNames,
	layoutText,
	Op,
	PRIVATE_FIELD,
	isConstantPrivateName,
} from "./ir.ts";
import type { FamilyIr, FieldType } from "./ir.ts";
import { Effect, runtime, runtimeEffects } from "./runtime-operations.ts";
import { FIRST_ARGUMENT, isOnInstance, nameAfterInstance } from "./sites.ts";
import { placeOf, ViewPlace } from "./views.ts";

/**
 * Where an object most likely has its fields. An ordinary object keeps the first field that it
 * gets in its first slot, the next one in the second and so on, unless what makes it keeps slots
 * for names from the start. So code that expects a layout knows the offsets of its fields, and
 * one look at the object tells it for all of them.
 *
 * A module describes the objects it makes, by the names that a literal or a constructor adds
 * one after another, and the values it reads fields of. Objects of different makers that come to
 * the same reads get one order of slots, as far as those makers can keep slots for it.
 *
 * Joining the two is a guess, since an object can come from anywhere, get its fields in another
 * way, or lose one: generated code checks each object. The runtime gives the number that this
 * checks to every object that has these fields in these slots, whoever made it.
 */

/** Names by slot, all of plain data. */
export type Layout = ReadonlyArray<string>;

type Callees = ReadonlyArray<Origin>;

/** A name, or the functions that get the object as their `this` and may add more. */
type Added = string | Callees;

/** A value that a family reads or writes fields of. */
export interface LayoutUse {
	/** `THIS`, or where the value comes from by `placeOf`. */
	readonly place?: string;
	readonly names: ReadonlyArray<string>;
	/** What it most likely is. */
	readonly object?: ReadonlyArray<Origin>;
}

/** The part of a family. */
export interface FamilyLayouts {
	readonly literals?: ReadonlyArray<
		readonly [literal: Origin, names: Layout, at: number, isTable: boolean]
	>;
	/** The names that a literal adds to a copy of another object. */
	readonly copies?: ReadonlyArray<Layout>;
	/** What each call of it adds to its `this`. */
	readonly adds?: ReadonlyArray<Added>;
	/** It is a constructor, so that `adds` starts with nothing or with what the parent adds. */
	readonly constructs?: true;
	readonly uses?: ReadonlyArray<LayoutUse>;
}

/** An object that a family most likely gets. */
export interface ExpectedLayout {
	readonly place?: string;
	/** By `layoutText`, up to the last field that the family uses, or empty for any order. */
	readonly layout: string;
}

/**
 * The slots that the objects of one maker keep for names from the start, by `layoutText`. The
 * maker is the operation of a literal, or `INSTANCE` for what the family constructs.
 */
export type Placement = readonly [maker: number, names: string];

/** The maker that is a constructor. */
export const INSTANCE = -1;

/** Per entry of `literals`: the names that `placements` give the objects of its literal. */
export function keptByLiterals(
	{ op, a }: { readonly op: ArrayLike<number>; readonly a: ArrayLike<number> },
	placements: ReadonlyArray<Placement> | undefined,
): ReadonlyMap<number, string> | undefined {
	const kept = new Map<number, string>();
	for (const [maker, names] of placements ?? [])
		if (maker !== INSTANCE) {
			// The names would go to the objects of any other literal without a sign of it.
			if (op[maker] !== Op.Object) throw new Error(`v${maker} makes no ${names}`);
			kept.set(a[maker]!, names);
		}
	return kept.size === 0 ? undefined : kept;
}

/** The `placements` of a function in a body of it that can lack some of the paths. */
export function placementsIn(
	{ leaves, makers = [] }: Pick<CopyableBody, "leaves" | "makers">,
	placements: ReadonlyArray<Placement> | undefined,
): ReadonlyArray<Placement> | undefined {
	if (leaves !== true || placements === undefined) return placements;
	const found = placements.flatMap(([maker, names]): ReadonlyArray<Placement> =>
		maker === INSTANCE
			? [[maker, names]]
			: makers.flatMap(([at, original]): ReadonlyArray<Placement> =>
					original === maker ? [[at, names]] : [],
				),
	);
	return found.length === 0 ? undefined : found;
}

/** The `placements` of a body in `ir`, which has its operations in other places. */
export function movedPlacements(
	{ op, a, length, kept }: FamilyIr,
	placements: ReadonlyArray<Placement> | undefined,
): ReadonlyArray<Placement> | undefined {
	if (placements === undefined) return undefined;
	const moved = placements.filter(([maker]) => maker === INSTANCE);
	if (kept !== undefined)
		for (let index = 0; index < length; index++) {
			const names = op[index] === Op.Object ? kept.get(a[index]!) : undefined;
			if (names !== undefined) moved.push([index, names]);
		}
	return moved;
}

/** The names that the objects of a constructor keep slots for. */
export function keptByInstances(
	placements: ReadonlyArray<Placement> | undefined,
): string | undefined {
	return placements?.find(([maker]) => maker === INSTANCE)?.[1];
}

export const THIS = "t";

/** The `place` of a layout that a value has for the field that it was read from. */
const FROM_FIELD = CLOSED;

/** Methods that can put any property on the object that they get. */
const ADDS_ANYTHING: ReadonlySet<string> = new Set([
	"assign",
	"defineProperties",
	"defineProperty",
]);

/** Methods that take the fields of what they get out of any layout, which has plain data. */
const LOCKS: ReadonlySet<string> = new Set(["freeze", "seal"]);

/**
 * The entry of `adds` for a call of one of those. In a literal it stands for what is no plain
 * data under a name, so that the literal can't choose the slots of the others either.
 */
const LOCKED = "\r";

/** The entry of `adds` for what the parent of a class adds. */
const PARENT = "\n";

/**
 * Comes in the names of an object where their order stops being known. The object has the
 * names after it as well, but only one that keeps slots for them has them in a known place.
 */
const LOOSE = "";

/** Comes before the names that not every such object gets, or not as plain data. */
const MAYBE = "\t";

const Runtime = {
	assignLiteral: runtime("assignLiteral"),
	cloneObject: runtime("cloneObject"),
	definePrivate: runtime("definePrivate"),
	defineField: runtime("defineField"),
	literalDefine: runtime("literalDefine"),
	requireThis: runtime("requireThis"),
	sloppyThis: runtime("sloppyThis"),
	superConstruct: runtime("superConstruct"),
	superConstructIterable: runtime("superConstructIterable"),
	superConstructSpread: runtime("superConstructSpread"),
} as const;

const CONSTRUCTS_PARENT: ReadonlySet<number> = new Set([
	Runtime.superConstruct,
	Runtime.superConstructIterable,
	Runtime.superConstructSpread,
]);

/** More than an object keeps in its own cell in practice, and few enough to go through often. */
const MOST_FIELDS = 128;

/** The layouts with one name that a guess by names looks into. */
const MOST_PLACES = 64;

const HASH = 0x23;
const COMMA = 0x2c;
const DIGITS = 0x30;

/**
 * Whether a property of this name is one that the runtime can look up in a layout. An index
 * has no place in the shape of an object, and `__proto__` can be the prototype. What starts as
 * `PRIVATE_FIELD` does is left out, but for a private field with a constant name.
 */
function isField(name: string): boolean {
	if (name.length === 0 || name.length > 255 || name === "__proto__") return false;
	const first = name.charCodeAt(0);
	if (first === HASH || (first >= DIGITS && first < DIGITS + 10)) return false;
	for (let at = isConstantPrivateName(name) ? 1 : 0; at < name.length; at++) {
		const code = name.charCodeAt(at);
		if (code < 0x20 || code > 0x7e || code === COMMA) return false;
	}
	return true;
}

/**
 * Whether a value can be an object that has its fields in its own cell. A function never does,
 * and neither does what holds the globals.
 */
export function mayHaveLayout(ir: FamilyIr, value: number): boolean {
	const op = ir.op[value]!;
	if (op === Op.GetNamed) return ir.names[ir.b[value]!] !== "constructor";
	return !isConstant(op) && op !== Op.Global && op !== Op.Closure;
}

/** What a value is to `describeLayouts`. */
const UNSEEN = 0;
const NO_OBJECT = 1;
const LITERAL = 2;
const RECEIVER = 3;
const SEVERAL_NAMES = 4;

/** Describes one family. `originOf` tells where a value comes from. */
export function describeLayouts(
	analysis: Pick<FamilyAnalysis, "ir" | "blockOf" | "predecessors">,
	originOf: (value: number) => Found,
	literalOf: (literal: number) => Origin,
): FamilyLayouts | undefined {
	const { ir } = analysis;
	const { op, a, b, c, operands } = ir;
	// Without a literal, a receiver, or two named accesses there is no layout to describe.
	if (
		lacksFamilyFlag(ir, FamilyFlag.objects) &&
		lacksFamilyFlag(ir, FamilyFlag.allocations) &&
		lacksFamilyFlag(ir, FamilyFlag.constructions) &&
		countOf(ir, FamilyFlag.namedReads) + countOf(ir, FamilyFlag.namedWrites) < 2 &&
		!op.includes(Op.This)
	)
		return ir.classConstructor === undefined ? undefined : { constructs: true };
	const literals = new Map<number, Set<string>>();
	/** Per value, its part in this: one of the numbers below, or ~name for the only one read. */
	const parts = new Int32Array(ir.length);
	/** The names of the values that have several. No layout is worth a look for one. */
	const uses = new Map<number, Set<string>>();
	/** The first value that comes from each field, which is most likely what the others are. */
	const fromFields = new Map<number, number>();
	const ownNames = new Set<string>();
	/** Literals whose names most likely end up in another object. */
	const merged = new Set<number>();
	const returns: Array<number> = [];
	let hasThis = false;
	const addToLiteral = (literal: number, index: number, name: string) => {
		const names = literals.get(literal)!;
		const { blockOf } = analysis;
		if (blockOf[literal] !== blockOf[index]) names.add(MAYBE);
		addField(names, name);
	};
	const stringOf = (value: number) =>
		op[value] === Op.String ? ir.names[a[value]!]! : LOOSE;
	/** Notes the literals that a call most likely copies or locks. */
	const passes = (call: number) => {
		const method = op[call] === Op.CallMethod ? a[call]! : -1;
		const name = op[method] === Op.GetNamed ? ir.names[b[method]!]! : "";
		const fillsFirst = ADDS_ANYTHING.has(name);
		// `assign({}, one, { name: value })`, and what tools leave of a spread.
		let fills = LOCKS.has(name);
		const end = b[call]! + c[call]!;
		for (let at = b[call]! + FIRST_ARGUMENT.get(op[call]!)!; at < end; at++) {
			const value = operands[at]!;
			if (op[value] !== Op.Object) fills ||= fillsFirst;
			else if (fills) merged.add(value);
			else fills = fillsFirst || ir.literals[a[value]!]!.length === 0;
		}
	};
	const runsOnce = ir.kind === "module" || ir.name === COMMONJS_WRAPPER;
	for (let index = 0; index < ir.length; index++) {
		switch (op[index]) {
			case Op.Call:
			case Op.CallValue:
			case Op.CallMethod:
			case Op.GuardedCallValue:
			case Op.GuardedCallMethod:
				if (literals.size > 0) passes(index);
				break;
			case Op.Object:
				literals.set(index, literalNames(ir, index));
				parts[index] = LITERAL;
				break;
			case Op.This:
				hasThis = true;
				break;
			case Op.Return:
				returns.push(index);
				break;
			case Op.GetNamed:
			case Op.SetNamed:
			case Op.SetNamedSloppy: {
				let value = a[index]!;
				const name = b[index]!;
				if (op[value] === Op.GetNamed) {
					const first = fromFields.get(b[value]!);
					if (first === undefined) fromFields.set(b[value]!, value);
					else value = first;
				}
				const part = parts[value]!;
				if (part === UNSEEN)
					parts[value] = !mayHaveLayout(ir, value)
						? NO_OBJECT
						: isOnInstance(ir, value)
							? RECEIVER
							: ~name;
				else if (part === SEVERAL_NAMES) uses.get(value)!.add(ir.names[name]!);
				else if (part === LITERAL) {
					if (op[index] !== Op.GetNamed) addToLiteral(value, index, ir.names[name]!);
				} else if (part < 0 && part !== ~name) {
					uses.set(value, new Set([ir.names[~part]!, ir.names[name]!]));
					parts[value] = SEVERAL_NAMES;
				}
				if (parts[value] === RECEIVER) ownNames.add(ir.names[name]!);
				break;
			}
			case Op.Runtime: {
				hasThis ||= CONSTRUCTS_PARENT.has(a[index]!);
				const first = b[index]!;
				if (a[index] === Runtime.cloneObject) {
					const names = new Set([LOOSE]);
					for (let at = 2; at < c[index]!; at += 2)
						addField(names, stringOf(operands[first + at]!));
					literals.set(index, names);
					parts[index] = LITERAL;
				} else if (a[index] === Runtime.assignLiteral) {
					const target = operands[first + 1]!;
					if (literals.has(target)) addToLiteral(target, index, LOOSE);
					const prefix = ir.constants[a[operands[first]!]!]!;
					for (let source = 2; source <= prefix; source++) {
						const value = operands[first + source]!;
						if (op[value] === Op.Object) merged.add(value);
					}
				} else if (
					c[index]! > 0 &&
					literals.has(operands[first]!) &&
					(runtimeEffects(a[index]!) & Effect.writes) !== 0
				) {
					// What isn't part of the literal itself has a key or a value of another kind.
					addToLiteral(operands[first]!, index, LOOSE);
					if (a[index] === Runtime.literalDefine)
						addField(literals.get(operands[first]!)!, stringOf(operands[first + 1]!));
				}
			}
		}
	}
	const self = stepOf(Root.function + ir.name, "new");
	const receiver = hasThis ? (functionsOf(thisOrigin(ir, originOf)) ?? []) : [];
	// A function of another's prototype can be called with `new` as well, but isn't.
	const isMethod = receiver.some(
		(origin) => origin !== self && origin.endsWith(stepOf("", "new")),
	);
	let adds: ReadonlyArray<Added> = [];
	if (hasThis && returns.length > 0) {
		const { blockOf } = analysis;
		adds = addsOf(
			analysis,
			originOf,
			returns.map((index) => blockOf[index]!),
			ir.constructible && !isMethod ? self : undefined,
		);
	}
	const constructs =
		ir.classConstructor !== undefined ||
		(ir.constructible &&
			!isMethod &&
			// A method can add a field too, but most do so on some ways through them.
			((adds.length > 0 && adds[0] !== LOOSE) || receiver.includes(self)));
	const described: Array<LayoutUse> = [];
	// A constructor finds its object without most of the fields that it is to have.
	if (!constructs && ownNames.size > (receiver.length > 0 ? 0 : 1))
		uses.set(-1, ownNames);
	for (const [value, used] of uses) {
		const names = [...used].filter(isField);
		const object = value < 0 ? receiver : (functionsOf(originOf(value)) ?? []);
		// The caller of a method may know what it passes, which leaves no look to pay for.
		if (names.length < (value < 0 && object.length > 0 ? 1 : 2)) continue;
		const place = value < 0 ? THIS : placeOf(ir, value);
		described.push({
			...(place === undefined ? {} : { place }),
			names,
			...(object.length === 0 ? {} : { object }),
		});
	}
	const made: Array<readonly [Origin, Layout, number, boolean]> = [];
	const copies: Array<Layout> = [];
	for (const [literal, names] of literals)
		if (names.size === 0) continue;
		else if (merged.has(literal)) copies.push([LOOSE, ...names]);
		else if (op[literal] === Op.Object)
			made.push([
				literalOf(literal),
				[...names],
				literal,
				runsOnce && holdsConstants(ir, literal),
			]);
		else copies.push([...names]);
	const count = made.length + copies.length + adds.length + described.length;
	if (count === 0 && !constructs) return undefined;
	return {
		...(made.length === 0 ? {} : { literals: made }),
		...(copies.length === 0 ? {} : { copies }),
		...(adds.length === 0 ? {} : { adds }),
		...(constructs ? { constructs } : {}),
		...(described.length === 0 ? {} : { uses: described }),
	};
}

const isAdded = (name: string) =>
	name === PARENT || name === LOCKED || name.startsWith(PRIVATE_FIELD) || isField(name);

/** What a part of a function put on `this`, whatever the way through it. */
interface Adding {
	readonly names: ReadonlyArray<Added>;
	/** How many of `names` come first, in this order. */
	readonly ordered: number;
	/** Whether each way did the same, so that what comes next has a known place. */
	readonly open: boolean;
}

/**
 * What every call that returns has put on its `this`, up to where that depends on the way.
 * `instance` is what that is when the function is a constructor, which can also be stored
 * on an object as if it were a method of that.
 */
function addsOf(
	{ ir, predecessors: edges }: Pick<FamilyAnalysis, "ir" | "predecessors">,
	originOf: (value: number) => Found,
	returns: ReadonlyArray<number>,
	instance: Origin | undefined,
): ReadonlyArray<Added> {
	const { op, a, b, c, operands, blockStart } = ir;
	/** What one operation may add. */
	const addedBy = (index: number): Added | undefined => {
		const name = nameAfterInstance(ir, index);
		if (name >= 0) return ir.names[name]!;
		switch (op[index]) {
			case Op.SetNamed:
			case Op.SetNamedSloppy:
				return isOnInstance(ir, a[index]!) && !isConstantPrivateName(ir.names[b[index]!]!)
					? ir.names[b[index]!]!
					: undefined;
			case Op.CallMethod: {
				const method = a[index]!;
				if (op[method] !== Op.GetNamed) return undefined;
				const name = ir.names[b[method]!]!;
				const passed = c[index]! > 1 && isOnInstance(ir, operands[b[index]! + 1]!);
				if (passed && ADDS_ANYTHING.has(name)) return LOOSE;
				if (passed && LOCKS.has(name)) return LOCKED;
				if (isOnInstance(ir, operands[b[index]!]!))
					return instance === undefined
						? functionsOf(originOf(method))
						: [stepOf(instance, `.${name}`)];
				// `Parent.call(this)`
				return passed && (name === "call" || name === "apply")
					? functionsOf(originOf(operands[b[index]!]!))
					: undefined;
			}
			case Op.Runtime:
				if (CONSTRUCTS_PARENT.has(a[index]!)) return PARENT;
				if (a[index] === Runtime.assignLiteral)
					return isOnInstance(ir, operands[b[index]! + 1]!) ? LOOSE : undefined;
				if (a[index] !== Runtime.defineField && a[index] !== Runtime.definePrivate)
					return undefined;
				if (!isOnInstance(ir, operands[b[index]!]!)) return undefined;
				return a[index] === Runtime.defineField
					? (definedFieldName(ir, index) ?? LOOSE)
					: `${PRIVATE_FIELD}${ir.name}@${index}`;
			default:
				return undefined;
		}
	};
	const every: Array<Added> = [];
	const ends: Array<Adding | undefined> = [];
	for (let block = 0; block < ir.blocks; block++) {
		let before: Adding | undefined = block === 0 ? NOTHING : undefined;
		const last = edges.predecessorStart[block + 1]!;
		for (let at = edges.predecessorStart[block]!; at < last; at++) {
			// The way back of a loop only adds what a turn did.
			const end = ends[edges.predecessors[at]!];
			if (end !== undefined) before = before === undefined ? end : inCommon(before, end);
		}
		const names = new Set(before?.names);
		let open = before?.open === true;
		let ordered = before?.ordered ?? 0;
		for (let index = blockStart[block]!; index < blockStart[block + 1]!; index++) {
			let added = addedBy(index);
			if (added === undefined) continue;
			if (typeof added === "string" && !isAdded(added)) added = LOOSE;
			every.push(added);
			const isName = added !== LOOSE && added !== LOCKED && names.size < MOST_FIELDS;
			open &&= isName;
			if (isName) names.add(added);
			if (open) ordered = names.size;
		}
		if (before === undefined) continue;
		const isSame = names.size === before.names.length && open === before.open;
		ends[block] = isSame ? before : { names: [...names], ordered, open };
	}
	const { names, ordered, open } = returns
		.flatMap((block) => ends[block] ?? [])
		.reduce((all, end) => inCommon(all, end));
	const sure = new Set(names);
	const others = new Set(every.filter((added) => !sure.has(added)));
	if (others.size === 0 && open) return names;
	others.delete(LOOSE);
	const all = others.delete(LOCKED)
		? [LOCKED, ...names, ...others]
		: [
				...names.slice(0, ordered),
				LOOSE,
				...names.slice(ordered),
				...(others.size === 0 ? [] : [MAYBE, ...others]),
			];
	return all.slice(0, MOST_FIELDS);
}

const NOTHING: Adding = { names: [], ordered: 0, open: true };

/** What two ways to one place both did. A call on one of them most likely adds nothing. */
function inCommon(one: Adding, other: Adding): Adding {
	if (one === other) return one;
	const names: Array<Added> = [];
	let left = 0;
	let right = 0;
	while (left < one.ordered || right < other.ordered) {
		const first = left < one.ordered ? one.names[left] : undefined;
		const second = right < other.ordered ? other.names[right] : undefined;
		if (first !== undefined && second !== undefined && isSame(first, second)) {
			names.push(first);
			left++;
			right++;
		} else if (typeof first === "object") left++;
		else if (typeof second === "object") right++;
		else break;
	}
	const isWhole = left === one.names.length && right === other.names.length;
	const ordered = names.length;
	const rest = other.names.slice(right);
	for (const name of one.names.slice(left))
		if (rest.some((also) => isSame(name, also))) names.push(name);
	return { names, ordered, open: isWhole && one.open && other.open };
}

function isSame(one: Added, other: Added): boolean {
	return typeof one === "string" || typeof other === "string"
		? one === other
		: one.join() === other.join();
}

function functionsOf(found: Found): ReadonlyArray<Origin> | undefined {
	return found === SEVERAL || found.length === 0 ? undefined : found;
}

function thisOrigin(ir: FamilyIr, originOf: (value: number) => Found): Found {
	const value = ir.op.indexOf(Op.This);
	return value < 0 ? [] : originOf(value);
}

function addField(names: Set<string>, name: string): void {
	if (names.size >= MOST_FIELDS) return;
	names.add(isField(name) ? name : LOOSE);
}

function literalNames(ir: FamilyIr, literal: number): Set<string> {
	const names = new Set<string>();
	for (const { kind, name } of ir.literals[ir.a[literal]!]!)
		names.add(kind === "data" && isField(name) && !names.has(name) ? name : LOCKED);
	return names;
}

function holdsConstants(ir: FamilyIr, literal: number): boolean {
	const values = ir.operands.subarray(ir.b[literal], ir.b[literal]! + ir.c[literal]!);
	return values.every((value) => isConstant(ir.op[value]!) || ir.op[value] === Op.String);
}

/** What the solver reads of a family. */
interface DescribedFamily {
	readonly name: string;
	readonly calls?: { readonly layouts?: FamilyLayouts };
	readonly entry?: Pick<PrivateEntry, "takes" | "whole">;
}

/** How the solver follows origins within the module. */
export interface LayoutScope {
	/** The object that the origins lead to, when it is one. */
	readonly objectOf: (origins: ReadonlyArray<Origin>) => Origin | undefined;
	readonly functionOf: (origins: ReadonlyArray<Origin>) => string | undefined;
	readonly parentOf: (family: string) => string | undefined;
	/** A name for a maker that is no other's in the program. */
	readonly idOf: (maker: Origin) => string;
	/**
	 * What the stores to a member of a maker and to the same one of `others` lead to, and whether
	 * some give no object. Undefined unless all of them most likely lead to the same one, and
	 * those of the maker itself for sure.
	 */
	readonly heldAt: (
		own: Origin,
		others: ReadonlyArray<Origin>,
	) => { readonly object: Origin; readonly isOptional: boolean } | undefined;
}

/** What a module tells of the objects in it. */
export interface SolvedLayouts<Family> {
	/** What it expects of the values that a family reads fields of. */
	readonly expected: (family: Family) => ReadonlyArray<ExpectedLayout>;
	/** Per family, the makers in it that don't have the names in the order that they add them. */
	readonly placements: ReadonlyMap<string, ReadonlyArray<Placement>>;
}

export function solveLayouts<Family extends DescribedFamily>(
	families: ReadonlyArray<Family>,
	{ objectOf, functionOf, parentOf, idOf, heldAt }: LayoutScope,
): SolvedLayouts<Family> {
	const byName = new Map(families.map((family) => [family.name, family.calls?.layouts]));
	const adds = new Map<string, AddedNames>();
	/** What a call of `name` adds to a new object, with what the functions that it calls do. */
	const addedBy = (name: string): AddedNames => {
		const known = adds.get(name);
		if (known !== undefined) return known;
		// One that calls itself adds nothing more by that.
		adds.set(name, NO_NAMES);
		const added = gather(byName.get(name)?.adds ?? [], (by) => {
			const called = by === PARENT ? parentOf(name) : functionOf(by);
			return called === undefined ? undefined : { name: called, added: addedBy(called) };
		});
		adds.set(name, added);
		return added;
	};
	/** Per maker, the family that it is in and which `Placement` of that is its. */
	const makers = new Map<Maker, readonly [family: string, at: number]>();
	const copies: Array<Layout> = [];
	const rebuilt = rebuiltObjects(families);
	for (const [name, described] of byName) {
		for (const [origin, names, at, isTable] of described?.literals ?? []) {
			const isMovable = !names.includes(LOCKED) && !rebuilt.has(namesKey(names));
			const added = gather(names, () => undefined);
			makers.set(
				{
					...added,
					origin,
					constructs: undefined,
					parent: undefined,
					isMovable,
					// Its module most likely exports it as constants, which the runtime then has to
					// see any store to. So it would leave its slots.
					isFixed: isMovable && !isTable,
				},
				[name, at],
			);
		}
		copies.push(...(described?.copies ?? []));
		if (described?.constructs !== true) continue;
		const added = addedBy(name);
		if (added.names.length + added.others.length === 0) continue;
		const inherits = described.adds?.includes(PARENT) === true;
		makers.set(
			{
				...added,
				origin: stepOf(Root.function + name, "new"),
				constructs: name,
				parent: inherits ? parentOf(name) : undefined,
				isMovable: !inherits && described.adds?.includes(LOCKED) !== true,
				// One that is locked leaves the slots that it keeps.
				isFixed: !inherits && described.adds?.includes(LOCKED) !== true,
			},
			[name, INSTANCE],
		);
	}
	const reads = [...byName.values()].flatMap((described) =>
		(described?.uses ?? []).map(({ names, object }) => ({
			names,
			origin: object === undefined ? undefined : objectOf(object),
		})),
	);
	const orders = orderFields([...makers.keys()], reads);
	const constructors = new Map(
		[...makers.keys()].map((maker) => [maker.constructs, maker] as const),
	);
	const byOrigin = new Map([...makers.keys()].map((maker) => [maker.origin, maker]));
	/** The makers that add their names to the same object before this one does, the last first. */
	const parentsOf = (maker: Maker): ReadonlyArray<Maker> => {
		const parents: Array<Maker> = [];
		for (let at = maker; at.parent !== undefined && parents.length < MOST_PARENTS;) {
			const parent = constructors.get(at.parent);
			if (parent === undefined) break;
			parents.push((at = parent));
		}
		return parents;
	};
	const keepers = new Map<Maker, Keeper | undefined>();
	/** What the objects of a maker keep slots for: names of its own or only those of a parent. */
	const keeperOf = (maker: Maker): Keeper | undefined => {
		if (keepers.has(maker)) return keepers.get(maker);
		// A parent in a circle, which no program runs.
		keepers.set(maker, undefined);
		const names = keptNames(maker, orders.get(maker)!);
		let keeper: Keeper | undefined;
		if (maker.parent === undefined) {
			if (keepsAll(maker)) keeper = { maker, names, above: undefined };
		} else {
			const parent = constructors.get(maker.parent);
			const above = parent === undefined ? undefined : keeperOf(parent);
			const known = new Set<string>();
			for (let at = above; at !== undefined; at = at.above)
				for (const name of at.names) known.add(name);
			const own = names.filter((name) => !known.has(name));
			const fits = own.length > 0 && known.size + own.length <= ORDINARY_SHAPED_FIELDS;
			keeper = above !== undefined && fits ? { maker, names: own, above } : above;
		}
		keepers.set(maker, keeper);
		return keeper;
	};
	/** Per keeper, all whose objects have its slots. */
	const makersBy = new Map<Keeper, Array<Maker>>();
	for (const maker of makers.keys())
		for (let at = keeperOf(maker); at !== undefined; at = at.above) {
			const same = makersBy.get(at);
			if (same === undefined) makersBy.set(at, [maker]);
			else same.push(maker);
		}
	const types = typedFields(byName.values(), makersBy.keys(), (keeper, name) => {
		// A method of a parent can store to a field that only its children have.
		const others = new Set([...makersBy.get(keeper)!, ...parentsOf(keeper.maker)]);
		others.delete(keeper.maker);
		const held = heldAt(
			stepOf(keeper.maker.origin, `.${name}`),
			[...others].map(({ origin }) => stepOf(origin, `.${name}`)),
		);
		const maker = held === undefined ? undefined : byOrigin.get(held.object);
		const type = maker === undefined ? undefined : keeperOf(maker);
		return type && { type, isOptional: held!.isOptional };
	});
	const isNamed = new Set(
		[...types.values()].flatMap((fields) => [...fields.values()].map(({ type }) => type)),
	);
	const wholes = new Map<Keeper, Layout>();
	/** All that an object of a maker that keeps every name has from birth. */
	const wholeOf = (keeper: Keeper): Layout => {
		const known = wholes.get(keeper);
		if (known !== undefined) return known;
		const { maker, names, above } = keeper;
		const fields: Array<readonly [string, FieldType]> = [];
		// Its last mark stands for the parts of its parents as well.
		for (let at: Keeper | undefined = keeper; at !== undefined; at = at.above)
			for (const [name, { type, isOptional }] of types.get(at) ?? [])
				fields.push([name, { id: idOf(type.maker.origin), isOptional }]);
		const closing =
			above === undefined && fields.length === 0 && !isNamed.has(keeper)
				? CLOSED
				: closingText(idOf(maker.origin), fields);
		const whole = [...(above === undefined ? [] : wholeOf(above)), ...names, closing];
		wholes.set(keeper, whole);
		return whole;
	};
	const byId = new Map(
		[...isNamed].map((keeper) => [
			idOf(keeper.maker.origin),
			layoutText([KEPT, ...wholeOf(keeper)]),
		]),
	);
	const tree = new LayoutTree();
	const layouts = new Map<Origin, LayoutNode>();
	for (const [maker, order] of orders) {
		const keeper = keeperOf(maker);
		const kept = keeper === undefined ? [] : wholeOf(keeper);
		const names = kept.length === 0 ? order.names : [KEPT, ...kept];
		const known = new Set(names);
		const rest = [...maker.names, ...maker.others].filter((name) => !known.has(name));
		const path = rest.length === 0 ? names : [...names, LOOSE, ...rest];
		layouts.set(maker.origin, tree.add(path));
	}
	for (const names of copies) tree.add(names);
	/** What each use expects, or the layouts that its names alone can't tell apart. */
	const known = new Map<LayoutUse, LayoutNode | ReadonlyArray<LayoutNode>>();
	/** What a family makes most likely copies the values that it reads the same names of. */
	const ownOf = (name: string): Parts => {
		const parts = new Map<LayoutNode, number>();
		const made = [
			stepOf(Root.function + name, "new"),
			...(byName.get(name)?.literals ?? []).map(([literal]) => literal),
		];
		for (const origin of made)
			for (let at = layouts.get(origin); at !== undefined; at = at.parent)
				parts.set(at, (parts.get(at) ?? 0) + 1);
		return parts;
	};
	for (const [name, described] of byName) {
		if (described?.uses === undefined) continue;
		let own: Parts | undefined;
		for (const use of described.uses) {
			const object = use.object === undefined ? undefined : objectOf(use.object);
			const layout = object === undefined ? undefined : layouts.get(object);
			let expected =
				layout === undefined
					? undefined
					: isKept(layout)
						? layout
						: upTo(layout, new Set(use.names));
			if (expected === undefined) {
				const { nodes } = tree.likeliest(use.names, (own ??= ownOf(name)));
				expected = onlyOne(nodes);
				if (expected === undefined) {
					if (nodes.length > 0) known.set(use, nodes);
					continue;
				}
			}
			known.set(use, expected);
			// How often a class uses its own objects says nothing of what others get.
			if (use.place !== THIS) expected.noted++;
		}
	}
	tree.sumNoted();
	const chosen = new Map<LayoutUse, LayoutNode>();
	for (const [use, found] of known) {
		const node = isOneOf(found) ? mostNoted(found) : found;
		if (node === undefined) continue;
		// Every method that may get the object asks for all that it keeps, so that one can pass
		// on to another what it knows. A copied body can also read more of it than this use.
		const layout = isKept(node)
			? ordered(commonEnd(node), undefined)
			: ordered(node, new Set(use.names));
		if (layout === undefined) continue;
		chosen.set(use, layout);
		layout.asked = true;
	}
	const isAsked = (layout: LayoutNode) => {
		for (let at: LayoutNode | undefined = layout; at !== undefined; at = at.parent)
			if (at.asked) return true;
		return false;
	};
	const placements = new Map<string, Array<Placement>>();
	// Without anything that looks for its layout, an object only keeps what sets others right.
	const placedBy = new Set<Keeper>();
	for (const keeper of makersBy.keys())
		if (isNamed.has(keeper) || isAsked(layouts.get(keeper.maker.origin)!))
			for (let at: Keeper | undefined = keeper; at !== undefined; at = at.above)
				placedBy.add(at);
	for (const [maker, order] of orders) {
		const keeper = keeperOf(maker);
		const kept =
			keeper?.maker === maker && placedBy.has(keeper) ? wholeOf(keeper) : order.kept;
		if (kept.length === 0) continue;
		const [family, at] = makers.get(maker)!;
		const placement = [at, layoutText(kept)] as const;
		const placed = placements.get(family);
		if (placed === undefined) placements.set(family, [placement]);
		else placed.push(placement);
	}
	const texts = new Map<LayoutNode, string>();
	const textFor = (layout: LayoutNode) => {
		let text = texts.get(layout);
		if (text === undefined) texts.set(layout, (text = askedText(layout)));
		return text;
	};
	const expected = (family: Family) => {
		const uses = family.calls?.layouts?.uses ?? [];
		const found = uses.flatMap((use): ReadonlyArray<ExpectedLayout> => {
			const { place } = use;
			const layout = chosen.get(use);
			if (place === undefined)
				return layout === undefined ? [] : [{ layout: textFor(layout) }];
			return [{ place, layout: layout === undefined ? "" : textFor(layout) }];
		});
		const names = new Set(uses.flatMap((use) => use.names));
		const held = new Set<string>();
		// Goes on with the fields of what it adds.
		for (const { layout } of found)
			for (const [name, { id }] of fieldTypes(layout)) {
				if (!names.has(name) || held.has(id)) continue;
				held.add(id);
				found.push({ place: FROM_FIELD, layout: byId.get(id)! });
			}
		return found;
	};
	return { expected, placements };
}

/** A maker whose objects keep a slot for each name that it adds, behind those of its parents. */
interface Keeper {
	readonly maker: Maker;
	readonly names: ReadonlyArray<string>;
	/** What the object keeps slots for before the maker gets it. */
	readonly above: Keeper | undefined;
}

/** What a field holds: objects of a maker, and with `isOptional` also what is no object. */
interface TypedField {
	readonly type: Keeper;
	readonly isOptional: boolean;
}

/** What the text of a type can hold. */
const PLAIN_NAME = /^[\w$]+$/;

/**
 * Per maker, the fields that only get objects of one maker as far as the module can tell, and
 * that something reads the fields of in turn.
 */
function typedFields(
	families: Iterable<FamilyLayouts | undefined>,
	keepers: Iterable<Keeper>,
	typeOf: (keeper: Keeper, name: string) => TypedField | undefined,
): ReadonlyMap<Keeper, ReadonlyMap<string, TypedField>> {
	const read = new Set<string>();
	for (const described of families)
		for (const { place } of described?.uses ?? [])
			if (place?.startsWith(ViewPlace.member) === true) read.add(place.slice(1));
	const types = new Map<Keeper, Map<string, TypedField>>();
	for (const keeper of keepers)
		for (const name of keeper.names) {
			const type =
				read.has(name) && PLAIN_NAME.test(name) ? typeOf(keeper, name) : undefined;
			if (type === undefined) continue;
			const fields = types.get(keeper);
			if (fields === undefined) types.set(keeper, new Map([[name, type]]));
			else fields.set(name, type);
		}
	return types;
}

/** More classes than this one after another only come from a circle. */
const MOST_PARENTS = 32;

/** The kept layout that a family most likely gets its `this` with, by `layoutText`. */
export function receivedLayout(
	expected: ReadonlyArray<ExpectedLayout>,
): string | undefined {
	return expected.find(({ place, layout }) => place === THIS && isKeptLayout(layout))
		?.layout;
}

/**
 * The names of the objects that go in or out of a private entry as their fields, by `namesKey`.
 * What needs the object after that makes it again from those names, which gives them the slots
 * in their own order, so the literal can't have them in another.
 */
function rebuiltObjects(families: ReadonlyArray<DescribedFamily>): ReadonlySet<string> {
	return new Set(
		families.flatMap(({ entry }) => [
			...(entry?.whole === undefined ? [] : [namesKey(entry.whole)]),
			...(entry?.takes ?? []).flatMap(({ names, whole }) =>
				whole ? [namesKey(names)] : [],
			),
		]),
	);
}

const NO_NAMES: AddedNames = { names: [], ordered: 0, others: [], by: [] };

/** Joins a list of names with what the functions in it add, by `addedBy`. */
function gather(
	added: ReadonlyArray<Added>,
	addedBy: (
		by: Callees | typeof PARENT,
	) => { name: string; added: AddedNames } | undefined,
): AddedNames {
	const names = new Set<string>();
	const others = new Set<string>();
	const by = new Set<string>();
	let ordered: number | undefined;
	let isSure = true;
	const loosen = () => (ordered ??= names.size);
	const add = (name: string, to: Set<string>) => {
		if (names.size + others.size < MOST_FIELDS && !names.has(name)) to.add(name);
	};
	for (const each of added) {
		if (each === LOOSE) loosen();
		else if (each === MAYBE || each === LOCKED) {
			loosen();
			isSure = false;
		} else if (typeof each === "string" && each !== PARENT)
			add(each, isSure ? names : others);
		else {
			const found = addedBy(each);
			if (found === undefined) {
				// What a parent of another module adds comes first.
				if (each === PARENT) loosen();
				continue;
			}
			by.add(found.name);
			for (const [at, name] of found.added.names.entries()) {
				if (at === found.added.ordered) loosen();
				add(name, isSure ? names : others);
			}
			for (const name of found.added.others) add(name, others);
			if (found.added.others.length > 0) loosen();
		}
	}
	// One that turns out to be there in any case is no longer among the others.
	for (const name of names) others.delete(name);
	return {
		names: [...names],
		ordered: ordered ?? names.size,
		others: [...others],
		by: [...by],
	};
}

const isOneOf = (
	found: LayoutNode | ReadonlyArray<LayoutNode> | undefined,
): found is ReadonlyArray<LayoutNode> => Array.isArray(found);

/**
 * Finds what a family expects of a value from `place` that it uses `names` of, which are
 * distinct. Copies of other functions can have brought more names to a value than its use was
 * described with. The layout ends in one of the names.
 */
export function layoutFinder(
	expected: ReadonlyArray<ExpectedLayout>,
): (place: string | undefined, names: ReadonlyArray<string>) => Layout | undefined {
	const tree = new LayoutTree();
	const places = new Map<string, Array<LayoutNode>>();
	const unknown = new Set<string>();
	for (const { place, layout } of expected) {
		if (place === FROM_FIELD) continue;
		if (layout === "") {
			unknown.add(place!);
			continue;
		}
		const last = tree.add(layout.split(","));
		if (place === undefined) continue;
		const node = last.name.startsWith(FREE) ? last.parent! : last;
		const known = places.get(place);
		if (known === undefined) places.set(place, [node]);
		else known.push(node);
	}
	return (place, names) => {
		const named = tree.likeliest(names);
		const guess = onlyOne(named.nodes);
		let best = guess;
		let most = guess === undefined ? 0 : named.count;
		let mostThere = 0;
		const read = new Set(names);
		for (const node of (place === undefined ? undefined : places.get(place)) ?? []) {
			let count = 0;
			for (let at: LayoutNode | undefined = node; at !== undefined; at = at.parent)
				if (read.has(at.name)) count++;
			if (count === 0) continue;
			// By name alone, what most of them are in can be anything's. Several kinds of object that
			// start as this one get here when that goes on with it.
			const isStart = count >= mostThere && isKept(node) && startsWith(guess, node);
			if (count >= most || isStart)
				[best, most] = [isKept(node) ? node : upTo(node, read)!, count];
			mostThere = Math.max(mostThere, count);
		}
		if (place !== undefined && unknown.has(place) && !places.has(place)) return undefined;
		if (best === undefined) return undefined;
		const free = [...best.nexts.keys()].find((name) => name.startsWith(FREE));
		return free === undefined ? namesOf(best) : [...namesOf(best), free];
	};
}

/** The whole layouts that the types of fields name, by their ids. */
export function typesExpected(
	expected: ReadonlyArray<ExpectedLayout>,
): ReadonlyMap<string, Layout> {
	const types = new Map<string, Layout>();
	for (const { layout } of expected)
		if (layoutId(layout) !== "") types.set(layoutId(layout), layout.split(","));
	return types;
}

/** One more name of the layouts that start with those before it. */
interface LayoutNode {
	readonly name: string;
	readonly parent: LayoutNode | undefined;
	readonly nexts: Map<string, LayoutNode>;
	/** How many of the layouts that were added are this one or go on with it. */
	made: number;
	/** How many values that aren't a `this` are known to have it, or one that goes on with it. */
	noted: number;
	/** Whether generated code looks for it. */
	asked: boolean;
	/** Its place in the order in which each comes right before those that go on with it. */
	order: number;
	/** The place after those. */
	end: number;
}

const onlyOne = (nodes: ReadonlyArray<LayoutNode>) =>
	nodes.length === 1 ? nodes[0] : undefined;

/** The names of a layout, in the order that an object gets them. */
function namesOf(node: LayoutNode): Layout {
	const names: Array<string> = [];
	for (let at: LayoutNode | undefined = node; at !== undefined; at = at.parent)
		names.push(at.name);
	return names.reverse();
}

const textOf = (node: LayoutNode) => layoutText(namesOf(node));

/** The names of kept slots that have a type in a layout which goes on with this one. */
function typedBelow(node: LayoutNode, typed = new Set<string>()): ReadonlySet<string> {
	if (node.name.startsWith(CLOSED))
		for (const name of fieldTypes(node.name).keys()) typed.add(name);
	for (const next of node.nexts.values()) typedBelow(next, typed);
	return typed;
}

/** What the code that looks for a layout is told of it. */
function askedText(node: LayoutNode): string {
	const text = textOf(node);
	if (!isKeptLayout(text) || isClosedLayout(text)) return text;
	const typed = typedBelow(node);
	return `${text},${freeText(layoutNames(text).filter((name) => !typed.has(name)))}`;
}

/** What all layouts that go on with this one go on with first. */
function commonEnd(layout: LayoutNode): LayoutNode {
	while (layout.nexts.size === 1) {
		const [next] = layout.nexts.values();
		if (next!.made !== layout.made) break;
		layout = next!;
	}
	return layout;
}

/** Whether `layout` goes on with `start` or is the same. */
function startsWith(layout: LayoutNode | undefined, start: LayoutNode): boolean {
	while (layout !== undefined && layout !== start) layout = layout.parent;
	return layout !== undefined;
}

/** The layout up to the last of `names` that it has. */
function upTo(layout: LayoutNode, names: ReadonlySet<string>): LayoutNode | undefined {
	let at: LayoutNode | undefined = layout;
	while (at !== undefined && !names.has(at.name)) at = at.parent;
	return at;
}

/** How two layouts both start, up to the last of `names` in that. */
function commonStart(
	one: LayoutNode,
	other: LayoutNode,
	names: ReadonlySet<string>,
): LayoutNode | undefined {
	let left: LayoutNode | undefined = one;
	let right: LayoutNode | undefined = other;
	while (left !== right) {
		if (left === undefined || right === undefined) return undefined;
		// The later of two isn't what the other goes on with.
		if (left.order > right.order) left = left.parent;
		else right = right.parent;
	}
	return left === undefined ? undefined : upTo(left, names);
}

/** How many of some layouts are each one or go on with it. */
type Parts = ReadonlyMap<LayoutNode, number>;

/** Whether the objects keep the slots of the layout for its names. */
function isKept(layout: LayoutNode): boolean {
	let first = layout;
	while (first.parent !== undefined) first = first.parent;
	return first.name === KEPT;
}

/** The part of a layout with a known order, up to the last of `names` in it if there are any. */
function ordered(
	layout: LayoutNode,
	names: ReadonlySet<string> | undefined,
): LayoutNode | undefined {
	let last: LayoutNode | undefined = layout;
	for (let at: LayoutNode | undefined = layout; at !== undefined; at = at.parent)
		if (at.name === LOOSE) last = at.parent;
	return last === undefined || names === undefined ? last : upTo(last, names);
}

/** The one that most other values have, when that tells it from the next. */
function mostNoted(nodes: ReadonlyArray<LayoutNode>): LayoutNode | undefined {
	let best: LayoutNode | undefined;
	let most = 0;
	let next = 0;
	for (const node of nodes)
		if (node.noted > most) [best, most, next] = [node, node.noted, most];
		else next = Math.max(next, node.noted);
	return most > 2 * next ? best : undefined;
}

/** Layouts by the names that they have. All are there before the first question. */
class LayoutTree {
	readonly #starts = new Map<string, LayoutNode>();
	readonly #byName = new Map<string, Array<LayoutNode>>();
	#ordered: Array<LayoutNode> | undefined;

	add(layout: Layout): LayoutNode {
		let node: LayoutNode | undefined;
		for (const added of layout) {
			const name = added.startsWith(PRIVATE_FIELD) ? PRIVATE_FIELD : added;
			const nexts = node?.nexts ?? this.#starts;
			let next = nexts.get(name);
			if (next === undefined) {
				next = {
					name,
					parent: node,
					nexts: new Map(),
					made: 0,
					noted: 0,
					asked: false,
					order: 0,
					end: 0,
				};
				nexts.set(name, next);
				const others = this.#byName.get(name);
				if (others === undefined) this.#byName.set(name, [next]);
				else others.push(next);
			}
			next.made++;
			node = next;
		}
		return node!;
	}

	/**
	 * The layouts that have the most of `names`, each up to the last one that it has. What is
	 * only part of layouts in `own` doesn't count.
	 */
	likeliest(
		names: ReadonlyArray<string>,
		own?: Parts,
	): { readonly nodes: ReadonlyArray<LayoutNode>; readonly count: number } {
		this.#order();
		const found: Array<LayoutNode> = [];
		let known = 0;
		for (const name of names) {
			const nodes = this.#byName.get(name);
			// One that is all over the module tells nothing.
			if (nodes === undefined || nodes.length > MOST_PLACES) continue;
			known++;
			for (const node of nodes) if (node.made > (own?.get(node) ?? 0)) found.push(node);
		}
		found.sort((left, right) => left.order - right.order);
		// How many of the names each has. Those in `open` are what the one at hand goes on with.
		const counts = new Map<LayoutNode, number>();
		const open: Array<LayoutNode> = [];
		let most = 0;
		for (const node of found) {
			while (open.length > 0 && open.at(-1)!.end <= node.order) open.pop();
			counts.set(node, open.push(node));
			most = Math.max(most, open.length);
		}
		// Half of the names could be those of anything.
		if (most < 2 || 2 * most <= known) return { nodes: [], count: 0 };
		const read = new Set(names);
		const best: Array<LayoutNode> = [];
		for (const least of [most, most - 1])
			for (const [node, count] of counts) {
				if (count !== least) continue;
				// Several kinds of object can start in the same way.
				const isKind = best.some((one, at) => {
					if (one.order >= node.order && one.order < node.end) return true;
					const common = commonStart(one, node, read);
					const shared = common === undefined ? 0 : counts.get(common)!;
					if (shared < 2 || 2 * shared < most) return false;
					best[at] = common!;
					return true;
				});
				if (!isKind && count === most) best.push(node);
			}
		return { nodes: best, count: most };
	}

	/** Counts what is noted of a layout for those that it goes on with as well. */
	sumNoted(): void {
		this.#order();
		for (const node of this.#ordered!.toReversed())
			if (node.parent !== undefined) node.parent.noted += node.noted;
	}

	#order(): void {
		if (this.#ordered !== undefined) return;
		const ordered: Array<LayoutNode> = [];
		const visit = (node: LayoutNode) => {
			node.order = ordered.length;
			ordered.push(node);
			for (const next of node.nexts.values()) visit(next);
			node.end = ordered.length;
		};
		for (const node of this.#starts.values()) visit(node);
		this.#ordered = ordered;
	}
}

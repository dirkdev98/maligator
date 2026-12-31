import type { FamilyAnalysis } from "./analysis.ts";
import { Root, SEVERAL, stepOf } from "./calls.ts";
import type { Found, Origin } from "./calls.ts";
import { definedFieldName } from "./fields.ts";
import {
	countOf,
	FamilyFlag,
	isConstant,
	lacksFamilyFlag,
	layoutText,
	Op,
	PRIVATE_FIELD,
} from "./ir.ts";
import type { FamilyIr } from "./ir.ts";
import { Effect, runtime, runtimeEffects } from "./runtime-operations.ts";
import { FIRST_ARGUMENT, isOnInstance, nameAfterInstance } from "./sites.ts";
import { placeOf } from "./views.ts";

/**
 * Which fields an object most likely has, and in which order it got them. An ordinary object
 * keeps a field where its place in that order says, so code that expects the order knows the
 * field's offset, and one look at the object tells it for every field of the order.
 *
 * A module describes the objects it makes, by the names that a literal or a constructor adds
 * one after another, and the values it reads fields of. Joining the two is a guess, since an
 * object can come from anywhere, get its fields in another way, or lose one: generated code
 * checks each object. The runtime gives the number that this checks to every object that got
 * these fields in this order, whoever made it.
 */

/** Names in the order in which an object gets them, all as plain data. */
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
	readonly literals?: ReadonlyArray<readonly [literal: Origin, names: Layout]>;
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

export const THIS = "t";

/** Methods that can put any property on the object that they get. */
const ADDS_ANYTHING: ReadonlySet<string> = new Set([
	"assign",
	"defineProperties",
	"defineProperty",
]);

/** Methods that take the fields of what they get out of any layout, which has plain data. */
const LOCKS: ReadonlySet<string> = new Set(["freeze", "seal"]);

/** The entry of `adds` for a call of one of those. */
const LOCKED = "\r";

/** The entry of `adds` for what the parent of a class adds. */
const PARENT = "\n";

/**
 * Comes in the names of an object where their order stops being known. The object has the
 * names after it as well, but no layout does.
 */
const LOOSE = "";

const Runtime = {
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
 * `PRIVATE_FIELD` does is left out.
 */
function isField(name: string): boolean {
	if (name.length === 0 || name.length > 255 || name === "__proto__") return false;
	const first = name.charCodeAt(0);
	if (first === HASH || (first >= DIGITS && first < DIGITS + 10)) return false;
	for (let at = 0; at < name.length; at++) {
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
const INSTANCE = 3;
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
	const ownNames = new Set<string>();
	/** Literals whose names most likely end up in another object. */
	const merged = new Set<number>();
	const returns: Array<number> = [];
	let hasThis = false;
	const addToLiteral = (literal: number, index: number, name: string) => {
		const names = literals.get(literal)!;
		const { blockOf } = analysis;
		if (blockOf[literal] !== blockOf[index]) names.add(LOOSE);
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
				const value = a[index]!;
				const name = b[index]!;
				const part = parts[value]!;
				if (part === UNSEEN)
					parts[value] = !mayHaveLayout(ir, value)
						? NO_OBJECT
						: isOnInstance(ir, value)
							? INSTANCE
							: ~name;
				else if (part === SEVERAL_NAMES) uses.get(value)!.add(ir.names[name]!);
				else if (part === LITERAL) {
					if (op[index] !== Op.GetNamed) addToLiteral(value, index, ir.names[name]!);
				} else if (part < 0 && part !== ~name) {
					uses.set(value, new Set([ir.names[~part]!, ir.names[name]!]));
					parts[value] = SEVERAL_NAMES;
				}
				if (parts[value] === INSTANCE) ownNames.add(ir.names[name]!);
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
	if (!constructs && ownNames.size > 1) uses.set(-1, ownNames);
	for (const [value, used] of uses) {
		const names = [...used].filter(isField);
		if (names.length < 2) continue;
		const object = value < 0 ? receiver : (functionsOf(originOf(value)) ?? []);
		const place = value < 0 ? THIS : placeOf(ir, value);
		described.push({
			...(place === undefined ? {} : { place }),
			names,
			...(object.length === 0 ? {} : { object }),
		});
	}
	const made: Array<readonly [Origin, Layout]> = [];
	const copies: Array<Layout> = [];
	for (const [literal, names] of literals)
		if (names.size === 0) continue;
		else if (merged.has(literal)) copies.push([LOOSE, ...names]);
		else if (op[literal] === Op.Object) made.push([literalOf(literal), [...names]]);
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

/** What a part of a function put on `this`, in order. */
interface Adding {
	readonly names: ReadonlyArray<Added>;
	/** Whether each way through it did the same, so that what comes next has a known place. */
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
				return isOnInstance(ir, a[index]!) ? ir.names[b[index]!]! : undefined;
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
		for (let index = blockStart[block]!; index < blockStart[block + 1]!; index++) {
			let added = addedBy(index);
			if (added === undefined) continue;
			if (typeof added === "string" && !isAdded(added)) added = LOOSE;
			every.push(added);
			open &&= added !== LOOSE && added !== LOCKED && names.size < MOST_FIELDS;
			if (open) names.add(added);
		}
		if (before === undefined) continue;
		const isSame = names.size === before.names.length && open === before.open;
		ends[block] = isSame ? before : { names: [...names], open };
	}
	const { names } = returns
		.flatMap((block) => ends[block] ?? [])
		.reduce((all, end) => inCommon(all, end));
	const ordered = new Set(names);
	const others = new Set(every.filter((added) => !ordered.has(added)));
	if (others.size === 0) return names;
	others.delete(LOOSE);
	const all = others.delete(LOCKED)
		? [LOOSE, ...names, ...others]
		: [...names, LOOSE, ...others];
	return all.slice(0, MOST_FIELDS);
}

const NOTHING: Adding = { names: [], open: true };

/** What two ways to one place both did. A call on one of them most likely adds nothing. */
function inCommon(one: Adding, other: Adding): Adding {
	if (one === other) return one;
	const names: Array<Added> = [];
	let left = 0;
	let right = 0;
	while (left < one.names.length || right < other.names.length) {
		const first = one.names[left];
		const second = other.names[right];
		if (first !== undefined && second !== undefined && isSame(first, second)) {
			names.push(first);
			left++;
			right++;
		} else if (typeof first === "object") left++;
		else if (typeof second === "object") right++;
		else return { names, open: false };
	}
	return { names, open: one.open && other.open };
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
	for (const { kind, name } of ir.literals[ir.a[literal]!]!) {
		if (kind !== "data") names.add(LOOSE);
		addField(names, name);
	}
	return names;
}

/** What the solver reads of a family. */
interface DescribedFamily {
	readonly name: string;
	readonly calls?: { readonly layouts?: FamilyLayouts };
}

/** How the solver follows origins within the module. */
export interface LayoutScope {
	/** The object that the origins lead to, when it is one. */
	readonly objectOf: (origins: ReadonlyArray<Origin>) => Origin | undefined;
	readonly functionOf: (origins: ReadonlyArray<Origin>) => string | undefined;
	readonly parentOf: (family: string) => string | undefined;
}

/** What a module expects of the values that a family reads fields of. */
export function solveLayouts<Family extends DescribedFamily>(
	families: ReadonlyArray<Family>,
	{ objectOf, functionOf, parentOf }: LayoutScope,
): (family: Family) => ReadonlyArray<ExpectedLayout> {
	const byName = new Map(families.map((family) => [family.name, family.calls?.layouts]));
	const adds = new Map<string, Layout>();
	/** What a call of `name` adds to a new object, with what the functions that it calls do. */
	const addedBy = (name: string): Layout => {
		const known = adds.get(name);
		if (known !== undefined) return known;
		// One that calls itself adds nothing more by that.
		adds.set(name, []);
		const names = new Set<string>();
		for (const added of byName.get(name)?.adds ?? []) {
			if (typeof added === "string" && added !== PARENT) {
				names.add(added);
				continue;
			}
			const called = added === PARENT ? parentOf(name) : functionOf(added);
			if (called !== undefined) for (const each of addedBy(called)) names.add(each);
			// What a parent of another module adds comes first.
			else if (added === PARENT) names.add(LOOSE);
		}
		const layout = [...names].slice(0, MOST_FIELDS);
		adds.set(name, layout);
		return layout;
	};
	const tree = new LayoutTree();
	const layouts = new Map<Origin, LayoutNode>();
	for (const [name, described] of byName) {
		for (const [literal, names] of described?.literals ?? [])
			layouts.set(literal, tree.add(names));
		for (const names of described?.copies ?? []) tree.add(names);
		if (described?.constructs !== true) continue;
		const names = addedBy(name);
		if (names.length > 0)
			layouts.set(stepOf(Root.function + name, "new"), tree.add(names));
	}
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
			let expected = layout === undefined ? undefined : upTo(layout, new Set(use.names));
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
	return (family) =>
		(family.calls?.layouts?.uses ?? []).flatMap((use) => {
			const { place, names } = use;
			const found = known.get(use);
			const node = isOneOf(found) ? mostNoted(found) : found;
			const layout = node === undefined ? undefined : ordered(node, new Set(names));
			if (place === undefined)
				return layout === undefined ? [] : [{ layout: textOf(layout) }];
			return [{ place, layout: layout === undefined ? "" : textOf(layout) }];
		});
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
		if (layout === "") {
			unknown.add(place!);
			continue;
		}
		const node = tree.add(layout.split(","));
		if (place === undefined) continue;
		const known = places.get(place);
		if (known === undefined) places.set(place, [node]);
		else known.push(node);
	}
	return (place, names) => {
		const named = tree.likeliest(names);
		let best = onlyOne(named.nodes);
		let most = best === undefined ? 0 : named.count;
		const read = new Set(names);
		for (const node of (place === undefined ? undefined : places.get(place)) ?? []) {
			let count = 0;
			for (let at: LayoutNode | undefined = node; at !== undefined; at = at.parent)
				if (read.has(at.name)) count++;
			// By name alone, what most of them are in can be anything's.
			if (count > 0 && count >= most) [best, most] = [upTo(node, read)!, count];
		}
		if (place !== undefined && unknown.has(place) && !places.has(place)) return undefined;
		return best === undefined ? undefined : namesOf(best);
	};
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

/** The part of a layout with a known order, up to the last of `names` in it. */
function ordered(layout: LayoutNode, names: ReadonlySet<string>): LayoutNode | undefined {
	let last: LayoutNode | undefined = layout;
	for (let at: LayoutNode | undefined = layout; at !== undefined; at = at.parent)
		if (at.name === LOOSE) last = at.parent;
	return last === undefined ? undefined : upTo(last, names);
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

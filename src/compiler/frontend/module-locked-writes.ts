import {
	LOCKED_FUNCTIONS,
	LOCKED_MEMBERS,
	LOCKED_PROTOTYPES,
} from "../locked-members.generated.ts";
import type { LockedWrite } from "../locked-write-policy.ts";
import { locate } from "../lowered-declaration.ts";
import type { ModuleBinding } from "../module-names.ts";
import { BodyReader, Header, HirOp, OPERATIONS, OperandKind, popsOf } from "./hir.ts";
import type { FunctionHir, SealedBody } from "./hir.ts";
import { moduleOpAt } from "./module-operands.ts";
import type { ProgramBody } from "./module-syntax.ts";
import type { NameTable } from "./names.ts";
import type { ParsedFunction, ParsedProgram, StatementBoundary } from "./parser.ts";

const TYPES = "(?:<[^()=]*>\\s*)?";
const ASSERTED = "(?:\\s*!(?!=))?";
const INITIALS = new Set([...LOCKED_MEMBERS.keys()].map((name) => name[0]));
const NAME = `([${[...INITIALS].join("")}]\\w*)`;
/** What `mayWriteLocked` looks for with the types that can stand in it, or something close to that. */
const TYPED_WRITE = new RegExp(
	[
		String.raw`(?:\+\+|--|\bdelete\b|\b(?:Object|Reflect)${ASSERTED}\s*\.\s*(?:assign|define\w+|set|setPrototypeOf)${ASSERTED}\s*${TYPES}\()\s*${TYPES}${NAME}`,
		String.raw`\b${NAME}${ASSERTED}(?:\s*\.\s*\w+${ASSERTED}|\s*\[\s*["'][^"'\]]*["'][^\]]*\]${ASSERTED})*\s*(?:(?:[-+*/%&|^]|\*\*|<<|>>>?)?=(?![=>])|\+\+|--)`,
	].join("|"),
	"g",
);

/**
 * `mayWriteLocked` for a text that can have types, before they are gone. It is also true of
 * types that look like a write, such as `let found: Found | undefined = first()`.
 */
export function mayWriteLockedTyped(text: string): boolean {
	for (const [, target, assigned] of text.matchAll(TYPED_WRITE))
		if (LOCKED_MEMBERS.has((target ?? assigned)!)) return true;
	return false;
}

type Truth = boolean | undefined;

interface Value {
	readonly path: string | undefined;
	readonly text: string | undefined;
	readonly literal: boolean;
	readonly typeOf: string | undefined;
	readonly nullish: boolean;
	readonly nullLiteral: boolean;
	readonly truth: Truth;
	readonly fields: number;
	readonly pattern: boolean;
}

/**
 * Every other value is a copy of this one with what is known of it, so that all have one shape.
 * V8 throws optimized code out for each shape that it hasn't seen yet.
 */
const UNKNOWN: Value = {
	path: undefined,
	text: undefined,
	literal: false,
	typeOf: undefined,
	nullish: false,
	nullLiteral: false,
	truth: undefined,
	fields: 0,
	pattern: false,
};
const PATTERN_INPUT: Value = { ...UNKNOWN, pattern: true };
const LITERAL: Value = { ...UNKNOWN, literal: true };
const DEFINES = new Set([
	"Object.defineProperty",
	"Reflect.defineProperty",
	"Reflect.set",
]);
const EXTENDS = new Set(["Object.assign", "Object.defineProperties"]);
const REPARENTS = new Set(["Object.setPrototypeOf", "Reflect.setPrototypeOf"]);

function member(object: string | undefined, key: string | undefined): string | undefined {
	if (object === undefined || key === undefined) return undefined;
	if (object !== "globalThis") return `${object}.${key}`;
	return LOCKED_MEMBERS.has(key) ? key : undefined;
}

function refused(object: string | undefined, key: string | undefined, adds: boolean) {
	if (object === undefined || key === undefined) return undefined;
	if (object === "globalThis") return member(object, key);
	const dot = object.indexOf(".");
	if (dot < 0)
		return LOCKED_MEMBERS.get(object)?.split(" ").includes(key)
			? member(object, key)
			: undefined;
	return adds &&
		object.slice(dot) === ".prototype" &&
		LOCKED_MEMBERS.get(object.slice(0, dot))?.split(" ").includes("prototype") &&
		key !== "__proto__"
		? member(object, key)
		: undefined;
}

function kind(path: string | undefined): string | undefined {
	if (path === undefined) return undefined;
	const dot = path.lastIndexOf(".");
	const owner = dot < 0 ? "globalThis" : path.slice(0, dot);
	if (
		LOCKED_FUNCTIONS.get(owner)
			?.split(" ")
			.includes(path.slice(dot + 1))
	)
		return "function";
	return LOCKED_PROTOTYPES.has(path) ? "object" : undefined;
}

function has(object: Value, key: Value): Truth {
	return kind(member(object.path, key.text)) === undefined ? undefined : true;
}

/**
 * Whether `found` is known and is `wanted`. Compared as literals: V8 throws code that compares
 * `undefined` with a boolean variable out each time it optimizes it.
 */
function isKnown(found: Truth, wanted: boolean): boolean {
	return wanted ? found === true : found === false;
}

function truth(value: Value): Truth {
	return value.truth ?? (kind(value.path) === undefined ? undefined : true);
}

function equal(tested: Value, other: Value): Truth {
	if (tested.typeOf !== undefined && other.literal) return tested.typeOf === other.text;
	if (kind(tested.path) !== undefined && other.nullish) return false;
	return undefined;
}

interface LockedFrame {
	readonly outer: ReadonlyArray<string | undefined>;
	readonly boundaries?: ReadonlyArray<StatementBoundary>;
	readonly writes: ReadonlyArray<{ target: string; pc: number }>;
	readonly children: ReadonlyArray<{
		index: number;
		position: number;
		outer: ReadonlyArray<string | undefined>;
	}>;
}

const lockedFrames = new WeakMap<SealedBody, LockedFrame>();

/**
 * A write is reported only when its base resolves to a locked global. A module for which
 * `mayWriteLocked` is false has none, and needs no walk to know.
 */
export function moduleLockedWrites(
	source: string,
	program: ProgramBody,
	functions: ReadonlyArray<ParsedFunction>,
	names: NameTable,
	scope: ReadonlyMap<string, ModuleBinding>,
	{
		statementBoundaries: boundaries,
		lockedWriteSites: sites,
	}: Pick<ParsedProgram, "statementBoundaries" | "lockedWriteSites">,
): ReadonlyArray<LockedWrite> {
	const writes: Array<{ target: string; start: number; end: number }> = [];
	const frames: Array<{
		readonly written: FunctionHir;
		readonly origin: number;
		readonly outer?: ReadonlyArray<string | undefined>;
	}> = [
		{ written: program, origin: 0 },
		...functions.map((written) => ({ written, origin: written.start })),
	];
	for (const { written, origin, outer } of frames) {
		const reader = new BodyReader(written.body, names);
		const paths =
			outer ??
			Array.from({ length: reader.header(Header.outers) }, (_, slot) => {
				const name = reader.bindingName(~slot);
				return !scope.has(name) && LOCKED_MEMBERS.has(name) ? name : undefined;
			});
		// Every path starts at one of these, also those of the functions in this one.
		if (paths.every((path) => path === undefined)) continue;
		const rows = boundaries?.get(written.body);
		let facts = lockedFrames.get(written.body);
		// A detached body can keep its code while one of its outer names changes meaning.
		if (
			facts === undefined ||
			facts.boundaries !== rows ||
			facts.outer.length !== paths.length ||
			!facts.outer.every((path, slot) => path === paths[slot])
		) {
			const walk = new LockedWalk(reader, paths, rows, source, origin);
			walk.run();
			const { writes, children } = walk;
			facts = { outer: paths, boundaries: rows, writes, children };
			lockedFrames.set(written.body, facts);
		}
		if (facts.writes.length > 0) {
			const rows = new Map(sites!.get(written.body)!.map((row) => [row[0], row]));
			for (const { target, pc } of facts.writes) {
				const [, start, end] = rows.get(pc)!;
				writes.push({ target, start: origin + start, end: origin + end });
			}
		}
		for (const child of facts.children)
			frames.push({
				written: written.functions[child.index]!,
				origin: origin + child.position,
				outer: child.outer,
			});
	}
	// In the order of the source, so a write comes before those in the value that it writes.
	writes.sort((left, right) => left.start - right.start || right.end - left.end);
	return writes.map(({ target, start }) => {
		const { line, column } = locate(program.lineStarts, start);
		return { line, column: column + 1, target };
	});
}

/** Whether the operation at `end` is the `EndLogical` of `&&=`, `||=` or `??=`. */
function isLogicalAssignment(reader: BodyReader, end: number): boolean {
	const { pc } = reader;
	if (end >= reader.header(Header.operations)) return false;
	const isLogical = moduleOpAt(reader, end) === HirOp.EndLogical && reader.operand === 1;
	reader.seek(pc);
	return isLogical;
}

interface Guard {
	readonly start: number;
	readonly test: Truth;
	leaves: boolean;
	skipped: boolean;
	readonly prior: number;
}

/**
 * The walk over one body. V8 drops the optimized code of a function when a branch of it first runs
 * after that was made, so the loop has only the operations of nearly every body, and the others
 * have methods.
 */
class LockedWalk {
	readonly writes: Array<LockedFrame["writes"][number]> = [];
	readonly children: Array<LockedFrame["children"][number]> = [];
	readonly #reader: BodyReader;
	readonly #outer: ReadonlyArray<string | undefined>;
	readonly #boundaries: ReadonlyArray<StatementBoundary> | undefined;
	readonly #source: string;
	readonly #origin: number;
	readonly #stack: Array<Value> = [];
	readonly #links: Array<string | undefined> = [];
	readonly #guards: Array<Guard> = [];
	readonly #regions: Array<number> | undefined;
	#siblingsByStart: Map<number, StatementBoundary> | undefined;
	#listEnds: Map<number, number> | undefined;
	#mutedList = -1;
	#mutedUntil = -1;
	#skipped = 0;

	constructor(
		reader: BodyReader,
		outer: ReadonlyArray<string | undefined>,
		boundaries: ReadonlyArray<StatementBoundary> | undefined,
		source: string,
		origin: number,
	) {
		this.#reader = reader;
		this.#outer = outer;
		this.#boundaries = boundaries;
		this.#source = source;
		this.#origin = origin;
		this.#regions = boundaries?.length ? [] : undefined;
	}

	run(): void {
		const reader = this.#reader;
		const stack = this.#stack;
		const regions = this.#regions;
		while (reader.next()) {
			const { op, operand, pc } = reader;
			if (regions !== undefined) {
				while (regions.length > 0 && regions.at(-1)! <= pc) regions.length -= 2;
				if (OPERATIONS[op]!.operand === OperandKind.span) regions.push(pc, pc + operand);
			}
			switch (op) {
				case HirOp.Link:
					this.#links.push(this.#pathOf(operand));
					break;
				case HirOp.ReadBinding:
				case HirOp.ProbeBinding:
				case HirOp.BindingTarget:
				case HirOp.CalleeBinding:
				case HirOp.EscapedCalleeBinding: {
					const path = this.#pathOf(operand);
					stack.push(
						path === undefined
							? UNKNOWN
							: { ...UNKNOWN, path, nullish: path === "undefined" },
					);
					break;
				}
				case HirOp.String:
					stack.push({ ...LITERAL, text: reader.name(operand) });
					break;
				case HirOp.SmallInt:
				case HirOp.Number:
				case HirOp.Boolean:
				case HirOp.BigInt:
					stack.push(LITERAL);
					break;
				case HirOp.GetNamed: {
					const { path } = this.#pop();
					stack.push(
						path === undefined
							? UNKNOWN
							: { ...UNKNOWN, path: member(path, reader.name(operand)) },
					);
					break;
				}
				case HirOp.NamedTarget:
				case HirOp.BindingName:
				case HirOp.DefaultValue:
				case HirOp.ObjectField:
				case HirOp.ObjectName:
				case HirOp.EndObject:
				case HirOp.SpreadCallText:
				case HirOp.ArrayMethodText:
				case HirOp.Chain:
				case HirOp.ChainLink:
					break;
				case HirOp.Call:
				case HirOp.CallMethod:
				case HirOp.SpreadCall:
				case HirOp.SpreadMethod:
					this.#call(op, operand, pc);
					break;
				default:
					this.#other(op, operand, pc);
			}
		}
	}

	#other(op: number, operand: number, pc: number): void {
		const stack = this.#stack;
		switch (op) {
			case HirOp.Function:
				this.#function(operand, pc);
				break;
			case HirOp.Return:
			case HirOp.Throw:
				this.#leave();
				break;
			case HirOp.Null:
				stack.push({ ...LITERAL, nullish: true, nullLiteral: true });
				break;
			case HirOp.RegExp:
			case HirOp.SharedRegExp:
			case HirOp.ReceiverRegExp:
			case HirOp.RuntimeRegExp:
				this.#pop();
				stack.push(LITERAL);
				break;
			case HirOp.PeekNamed:
			case HirOp.GetElement:
			case HirOp.PeekElement:
			case HirOp.ElementMethod:
				this.#member(op, operand);
				break;
			case HirOp.TypeOf:
				stack.push({ ...UNKNOWN, typeOf: kind(this.#pop().path) });
				break;
			case HirOp.Not: {
				const found = truth(this.#pop());
				stack.push({ ...UNKNOWN, truth: found === undefined ? undefined : !found });
				break;
			}
			case HirOp.Void:
				this.#pop();
				stack.push({ ...UNKNOWN, nullish: true });
				break;
			case HirOp.PatternElement:
			case HirOp.PatternRest:
			case HirOp.LoopValue:
				stack.push(PATTERN_INPUT);
				break;
			case HirOp.EndDefault:
			case HirOp.ObjectKey:
			case HirOp.EndObjectField:
				this.#pop();
				break;
			case HirOp.Eq:
			case HirOp.Ne:
			case HirOp.StrictEq:
			case HirOp.StrictNe:
			case HirOp.HasProperty:
				this.#compare(op);
				break;
			case HirOp.If:
			case HirOp.Choose:
			case HirOp.And:
			case HirOp.Or:
			case HirOp.Coalesce:
				this.#test(op, operand, pc);
				break;
			case HirOp.Else:
			case HirOp.Otherwise:
				this.#otherwise(op);
				break;
			case HirOp.EndIf:
				this.#endIf(pc);
				break;
			case HirOp.EndChoose:
			case HirOp.EndLogical:
				this.#endChoice(op, pc);
				break;
			case HirOp.SetBinding:
			case HirOp.UpdateBinding:
			case HirOp.WriteBinding:
			case HirOp.DeleteBinding:
				this.#writeBinding(op, operand, pc);
				break;
			case HirOp.SetNamed:
			case HirOp.SetElement:
			case HirOp.UpdateNamed:
			case HirOp.UpdateElement:
			case HirOp.DeleteProperty:
				this.#writeMember(op, operand, pc);
				break;
			case HirOp.Object:
				stack.push({ ...UNKNOWN, fields: Number(operand > 1) });
				break;
			default: {
				const operation = OPERATIONS[op]!;
				stack.length = Math.max(0, stack.length - popsOf(operation, operand));
				for (let push = 0; push < operation.pushes; push++) stack.push(UNKNOWN);
			}
		}
	}

	#pop(): Value {
		return this.#stack.pop() ?? UNKNOWN;
	}

	#pathOf(slot: number): string | undefined {
		return slot < 0 ? this.#outer[~slot] : undefined;
	}

	#report(target: string | undefined, pc: number): void {
		if (target !== undefined && this.#skipped === 0 && pc >= this.#mutedUntil)
			this.writes.push({ target, pc });
	}

	#function(index: number, pc: number): void {
		const reader = this.#reader;
		const { position } = reader;
		const outer = this.#links.splice(0);
		// A direct sibling function declaration is visible before the guard runs.
		let visible = pc >= this.#mutedUntil;
		if (!visible && this.#siblingsByStart?.get(position)?.[0] === this.#mutedList) {
			visible = moduleOpAt(reader, pc + 1) === HirOp.DeclareFunction;
			reader.seek(pc);
		}
		if (this.#skipped === 0 && visible) this.children.push({ index, position, outer });
		this.#stack.push(UNKNOWN);
	}

	#leave(): void {
		const guard = this.#guards.at(-1);
		if (guard?.test === true && !guard.skipped && this.#regions?.at(-2) === guard.start)
			guard.leaves = true;
		this.#pop();
	}

	#member(op: number, operand: number): void {
		const stack = this.#stack;
		const key =
			op === HirOp.PeekNamed
				? { ...UNKNOWN, text: this.#reader.name(operand) }
				: this.#pop();
		const object = this.#pop();
		if (op !== HirOp.GetElement) stack.push(object);
		if (op === HirOp.PeekElement) stack.push(key);
		// `globalThis` takes this one from its prototype, so it's no built-in with that name.
		const asksGlobal = object.path === "globalThis" && key.text === "hasOwnProperty";
		stack.push({
			...UNKNOWN,
			path: asksGlobal ? "globalThis.hasOwnProperty" : member(object.path, key.text),
		});
	}

	#compare(op: number): void {
		const right = this.#pop();
		const left = this.#pop();
		const same =
			op === HirOp.HasProperty
				? has(right, left)
				: (equal(left, right) ?? equal(right, left));
		this.#stack.push({
			...UNKNOWN,
			truth:
				same === undefined
					? undefined
					: op === HirOp.Ne || op === HirOp.StrictNe
						? !same
						: same,
		});
	}

	#test(op: number, operand: number, pc: number): void {
		const value = this.#pop();
		const test = truth(value);
		const decides =
			op === HirOp.Coalesce ? test !== undefined : isKnown(test, op === HirOp.Or);
		// `Math ||= value` tests for no built-in, whatever its value then writes.
		const hides = decides && !isLogicalAssignment(this.#reader, pc + operand);
		this.#guards.push({
			start: pc,
			test,
			leaves: false,
			skipped: hides,
			prior: this.#skipped,
		});
		this.#skipped += Number(hides);
		if (op !== HirOp.If) this.#stack.push(value);
	}

	#otherwise(op: number): void {
		const guard = this.#guards.at(-1)!;
		guard.skipped = guard.test === true;
		this.#skipped = guard.prior + Number(guard.skipped);
		if (op === HirOp.Otherwise) {
			const yes = this.#pop();
			this.#pop();
			this.#stack.push(yes);
		}
	}

	#endIf(pc: number): void {
		const guard = this.#guards.pop()!;
		this.#skipped = guard.prior;
		if (guard.leaves && this.#skipped === 0 && pc >= this.#mutedUntil)
			this.#muteRest(guard, pc);
	}

	/** What follows a branch that always leaves its list of statements doesn't run. */
	#muteRest(guard: Guard, pc: number): void {
		const reader = this.#reader;
		if (this.#siblingsByStart === undefined) {
			this.#siblingsByStart = new Map();
			this.#listEnds = new Map();
			const boundaries = this.#boundaries!;
			for (const row of boundaries) {
				const [list, start, , , to] = row;
				if (list < 0 || this.#source[this.#origin + list] !== "{") continue;
				this.#siblingsByStart.set(start, row);
				this.#listEnds.set(list, Math.max(to, this.#listEnds.get(list) ?? 0));
			}
		}
		reader.seek(guard.start);
		const row = this.#siblingsByStart.get(reader.position);
		reader.seek(pc);
		if (row?.[4] !== pc + 1) return;
		const enclosing = this.#regions?.at(-2);
		if (enclosing !== undefined && !this.#siblingsByStart.has(row[0])) {
			const staticBody = moduleOpAt(reader, enclosing) === HirOp.Static;
			reader.seek(pc);
			if (staticBody) return;
		}
		this.#mutedList = row[0];
		this.#mutedUntil = this.#listEnds!.get(this.#mutedList)!;
	}

	#endChoice(op: number, pc: number): void {
		const guard = this.#guards.pop()!;
		this.#skipped = guard.prior;
		const right = this.#pop();
		const left = this.#pop();
		const rightTruth = truth(right);
		const leftTruth = truth(left);
		let value: Truth;
		if (op === HirOp.EndLogical) {
			const logical = moduleOpAt(this.#reader, guard.start);
			this.#reader.seek(pc);
			const decides = logical === HirOp.Or;
			value =
				logical === HirOp.Coalesce || isKnown(leftTruth, decides)
					? leftTruth
					: leftTruth !== undefined || isKnown(rightTruth, decides)
						? rightTruth
						: undefined;
		}
		this.#stack.push({ ...UNKNOWN, truth: value });
	}

	#writeBinding(op: number, operand: number, pc: number): void {
		const value = this.#pop();
		if (op === HirOp.SetBinding || op === HirOp.UpdateBinding) this.#pop();
		if (!value.pattern && !isLogicalAssignment(this.#reader, pc + 1))
			this.#report(this.#pathOf(operand), pc);
		this.#stack.push(UNKNOWN);
	}

	#writeMember(op: number, operand: number, pc: number): void {
		const removes = op === HirOp.DeleteProperty;
		const named = op === HirOp.SetNamed || op === HirOp.UpdateNamed;
		const value = removes ? UNKNOWN : this.#pop();
		if (op === HirOp.UpdateNamed || op === HirOp.UpdateElement) this.#pop();
		const key = named ? this.#reader.name(operand) : this.#pop().text;
		const object = this.#pop();
		if (!value.pattern) this.#report(refused(object.path, key, !removes), pc);
		this.#stack.push(UNKNOWN);
	}

	#call(op: number, operand: number, pc: number): void {
		const stack = this.#stack;
		const first = Math.max(0, stack.length - operand);
		const target = stack[first] ?? UNKNOWN;
		const key = stack[first + 1] ?? UNKNOWN;
		stack.length = first;
		const callee = this.#pop();
		const receiver =
			op === HirOp.CallMethod || op === HirOp.SpreadMethod ? this.#pop() : UNKNOWN;
		const result =
			callee.path === undefined
				? undefined
				: this.#callOf(callee.path, receiver, target, key, pc);
		stack.push(result === undefined ? UNKNOWN : { ...UNKNOWN, truth: result });
	}

	/** What a call of the built-in at `path` answers, after a report of what it writes. */
	#callOf(path: string, receiver: Value, target: Value, key: Value, pc: number): Truth {
		const object = target.path;
		if (DEFINES.has(path)) this.#report(refused(object, key.text, true), pc);
		else if (
			object !== undefined &&
			REPARENTS.has(path) &&
			(object.endsWith(".prototype") ||
				(!object.includes(".") && object !== "globalThis")) &&
			(key.nullLiteral || key.path !== undefined
				? (key.nullLiteral ? null : key.path) !== LOCKED_PROTOTYPES.get(object)
				: true)
		)
			this.#report(`the prototype of ${object}`, pc);
		else if (object?.endsWith(".prototype") && EXTENDS.has(path) && key.fields > 0)
			this.#report(object, pc);
		else if (path === "Object.hasOwn" || path === "Object.prototype.hasOwnProperty.call")
			return has(target, key);
		else if (path.endsWith(".hasOwnProperty")) return has(receiver, target);
		return undefined;
	}
}

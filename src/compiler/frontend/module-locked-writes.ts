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
	readonly path?: string;
	readonly text?: string;
	readonly literal?: true;
	readonly typeOf?: string;
	readonly nullish?: true;
	readonly nullLiteral?: true;
	readonly truth?: boolean;
	readonly at?: number;
	readonly update?: number;
	readonly fields?: number;
	readonly pattern?: true;
}

const UNKNOWN: Value = {};
const PATTERN_INPUT: Value = { pattern: true };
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

export interface LockedWriteSite {
	/** Absolute syntax start and parser-recorded ordinal for the diagnostic. */
	readonly start: number;
	readonly order: number;
}

interface LockedFrame {
	readonly outer: ReadonlyArray<string | undefined>;
	readonly boundaries?: ReadonlyArray<StatementBoundary>;
	readonly writes: ReadonlyArray<{ target: string; start: number; pc: number }>;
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
	boundaries?: ParsedProgram["statementBoundaries"],
	sites?: ReadonlyMap<SealedBody, ReadonlyMap<number, LockedWriteSite>>,
): ReadonlyArray<LockedWrite> {
	const writes: Array<
		LockedWrite & {
			readonly at: number;
			readonly pc: number;
			readonly order?: number;
		}
	> = [];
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
			facts = scanLockedFrame(reader, paths, rows, source, origin);
			lockedFrames.set(written.body, facts);
		}
		const bodySites = sites?.get(written.body);
		for (const { target, start, pc } of facts.writes) {
			const site = bodySites?.get(pc);
			const at = site?.start ?? origin + start;
			const { line, column } = locate(program.lineStarts, at);
			writes.push({ target, at, pc, order: site?.order, line, column: column + 1 });
		}
		for (const child of facts.children)
			frames.push({
				written: written.functions[child.index]!,
				origin: origin + child.position,
				outer: child.outer,
			});
	}
	if (sites !== undefined && writes.every(({ order }) => order !== undefined))
		writes.sort((left, right) => (left.order ?? 0) - (right.order ?? 0));
	else writes.sort((left, right) => left.at - right.at || right.pc - left.pc);
	return writes.map(({ line, column, target }) => ({ line, column, target }));
}

/** Whether the operation at `end` is the `EndLogical` of `&&=`, `||=` or `??=`. */
function isLogicalAssignment(reader: BodyReader, end: number): boolean {
	const { pc } = reader;
	if (end >= reader.header(Header.operations)) return false;
	const isLogical = moduleOpAt(reader, end) === HirOp.EndLogical && reader.operand === 1;
	reader.seek(pc);
	return isLogical;
}

function scanLockedFrame(
	reader: BodyReader,
	outer: ReadonlyArray<string | undefined>,
	boundaries: ReadonlyArray<StatementBoundary> | undefined,
	source: string,
	origin: number,
): LockedFrame {
	const writes: Array<LockedFrame["writes"][number]> = [];
	const children: Array<LockedFrame["children"][number]> = [];
	const stack: Array<Value> = [];
	const links: Array<string | undefined> = [];
	const guards: Array<{
		readonly start: number;
		readonly test: Truth;
		leaves: boolean;
		skipped: boolean;
		readonly prior: number;
	}> = [];
	const regions: Array<number> | undefined = boundaries?.length ? [] : undefined;
	let siblingsByStart: Map<number, StatementBoundary> | undefined;
	let listEnds: Map<number, number> | undefined;
	let mutedList = -1;
	let mutedUntil = -1;

	let skipped = 0;
	const pop = () => stack.pop() ?? UNKNOWN;
	const pathOf = (slot: number) => (slot < 0 ? outer[~slot] : undefined);
	const report = (target: string | undefined, start: number, pc: number) => {
		if (target !== undefined && skipped === 0 && pc >= mutedUntil)
			writes.push({ target, start, pc });
	};
	while (reader.next()) {
		const { op, operand, pc } = reader;
		const at = reader.position;
		if (regions !== undefined) {
			while (regions.length > 0 && regions.at(-1)! <= pc) regions.length -= 2;
			if (OPERATIONS[op]!.operand === OperandKind.span) regions.push(pc, pc + operand);
		}
		switch (op) {
			case HirOp.Link:
				links.push(pathOf(operand));
				break;
			case HirOp.Function: {
				const outer = links.splice(0);
				// A direct sibling function declaration is visible before the guard runs.
				let visible = pc >= mutedUntil;
				if (!visible && siblingsByStart?.get(at)?.[0] === mutedList) {
					visible = moduleOpAt(reader, pc + 1) === HirOp.DeclareFunction;
					reader.seek(pc);
				}
				if (skipped === 0 && visible)
					children.push({ index: operand, position: at, outer });
				stack.push(UNKNOWN);
				break;
			}
			case HirOp.Return:
			case HirOp.Throw: {
				const guard = guards.at(-1);
				if (guard?.test === true && !guard.skipped && regions?.at(-2) === guard.start)
					guard.leaves = true;
				pop();
				break;
			}
			case HirOp.ReadBinding:
			case HirOp.ProbeBinding:
			case HirOp.BindingTarget:
			case HirOp.CalleeBinding:
			case HirOp.EscapedCalleeBinding: {
				const path = pathOf(operand);
				stack.push(
					path === undefined
						? UNKNOWN
						: path === "undefined"
							? { path, at, nullish: true }
							: { path, at },
				);
				break;
			}
			case HirOp.String:
				stack.push({ text: reader.name(operand), literal: true, at });
				break;
			case HirOp.Null:
				stack.push({ nullish: true, nullLiteral: true, literal: true, at });
				break;
			case HirOp.SmallInt:
			case HirOp.Number:
			case HirOp.Boolean:
			case HirOp.BigInt:
				stack.push({ literal: true, at });
				break;
			case HirOp.RegExp:
			case HirOp.SharedRegExp:
			case HirOp.ReceiverRegExp:
			case HirOp.RuntimeRegExp:
				pop();
				stack.push({ literal: true, at });
				break;
			case HirOp.GetNamed:
			case HirOp.PeekNamed:
			case HirOp.GetElement:
			case HirOp.PeekElement:
			case HirOp.ElementMethod: {
				const named = op === HirOp.GetNamed || op === HirOp.PeekNamed;
				const key = named ? { text: reader.name(operand) } : pop();
				const object = pop();
				if (
					op === HirOp.PeekNamed ||
					op === HirOp.PeekElement ||
					op === HirOp.ElementMethod
				)
					stack.push(object);
				if (op === HirOp.PeekElement) stack.push(key);
				stack.push({ path: member(object.path, key.text), at: object.at ?? at });
				break;
			}
			case HirOp.NamedTarget:
			case HirOp.BindingName:
				break;
			case HirOp.TypeOf:
				stack.push({ typeOf: kind(pop().path), at });
				break;
			case HirOp.Not: {
				const found = truth(pop());
				stack.push({ truth: found === undefined ? undefined : !found, at });
				break;
			}
			case HirOp.Void:
				pop();
				stack.push({ nullish: true, at });
				break;
			case HirOp.PatternElement:
			case HirOp.PatternRest:
			case HirOp.LoopValue:
				stack.push(PATTERN_INPUT);
				break;
			case HirOp.DefaultValue:
				break;
			case HirOp.EndDefault:
				pop();
				break;
			case HirOp.Eq:
			case HirOp.Ne:
			case HirOp.StrictEq:
			case HirOp.StrictNe:
			case HirOp.HasProperty: {
				const right = pop();
				const left = pop();
				const same =
					op === HirOp.HasProperty
						? has(right, left)
						: (equal(left, right) ?? equal(right, left));
				stack.push({
					truth:
						same === undefined
							? undefined
							: op === HirOp.Ne || op === HirOp.StrictNe
								? !same
								: same,
				});
				break;
			}
			case HirOp.If:
			case HirOp.Choose:
			case HirOp.And:
			case HirOp.Or:
			case HirOp.Coalesce: {
				const value = pop();
				const test = truth(value);
				const decides =
					op === HirOp.Coalesce ? test !== undefined : isKnown(test, op === HirOp.Or);
				// `Math ||= value` tests for no built-in, whatever its value then writes.
				const hides = decides && !isLogicalAssignment(reader, pc + operand);
				guards.push({ start: pc, test, leaves: false, skipped: hides, prior: skipped });
				skipped += Number(hides);
				if (op !== HirOp.If) stack.push(value);
				break;
			}
			case HirOp.Else:
			case HirOp.Otherwise: {
				const guard = guards.at(-1)!;
				guard.skipped = guard.test === true;
				skipped = guard.prior + Number(guard.skipped);
				if (op === HirOp.Otherwise) {
					const yes = pop();
					pop();
					stack.push(yes);
				}
				break;
			}
			case HirOp.EndIf:
			case HirOp.EndChoose:
			case HirOp.EndLogical: {
				const guard = guards.pop()!;
				skipped = guard.prior;
				if (op === HirOp.EndIf) {
					if (!guard.leaves || skipped !== 0 || pc < mutedUntil) break;
					if (siblingsByStart === undefined) {
						siblingsByStart = new Map();
						listEnds = new Map();
						for (const row of boundaries!) {
							const [list, start, , , to] = row;
							if (list < 0 || source[origin + list] !== "{") continue;
							siblingsByStart.set(start, row);
							listEnds.set(list, Math.max(to, listEnds.get(list) ?? 0));
						}
					}
					reader.seek(guard.start);
					const row = siblingsByStart.get(reader.position);
					reader.seek(pc);
					if (row?.[4] !== pc + 1) break;
					const enclosing = regions?.at(-2);
					if (enclosing !== undefined && !siblingsByStart.has(row[0])) {
						const staticBody = moduleOpAt(reader, enclosing) === HirOp.Static;
						reader.seek(pc);
						if (staticBody) break;
					}
					mutedList = row[0];
					mutedUntil = listEnds!.get(mutedList)!;
				} else {
					const right = pop();
					const left = pop();
					const rightTruth = truth(right);
					const leftTruth = truth(left);
					let value: Truth;
					if (op === HirOp.EndLogical) {
						const logical = moduleOpAt(reader, guard.start);
						reader.seek(pc);
						const decides = logical === HirOp.Or;
						value =
							logical === HirOp.Coalesce || isKnown(leftTruth, decides)
								? leftTruth
								: leftTruth !== undefined || isKnown(rightTruth, decides)
									? rightTruth
									: undefined;
					}
					stack.push({ truth: value });
				}
				break;
			}
			case HirOp.PrefixUpdate:
			case HirOp.PostfixUpdate: {
				const value = pop();
				if (op === HirOp.PostfixUpdate) stack.push(value);
				stack.push({ ...value, update: op === HirOp.PrefixUpdate ? at : value.at });
				break;
			}
			case HirOp.SetBinding:
			case HirOp.UpdateBinding:
			case HirOp.WriteBinding:
			case HirOp.DeleteBinding: {
				const value = pop();
				const old =
					op === HirOp.SetBinding || op === HirOp.UpdateBinding ? pop() : UNKNOWN;
				const start = op === HirOp.DeleteBinding ? at : (value.update ?? old.at ?? at);
				if (!value.pattern && !isLogicalAssignment(reader, pc + 1))
					report(pathOf(operand), start, pc);
				stack.push(UNKNOWN);
				break;
			}
			case HirOp.SetNamed:
			case HirOp.SetElement:
			case HirOp.UpdateNamed:
			case HirOp.UpdateElement:
			case HirOp.DeleteProperty: {
				const removes = op === HirOp.DeleteProperty;
				const named = op === HirOp.SetNamed || op === HirOp.UpdateNamed;
				const value = removes ? UNKNOWN : pop();
				if (op === HirOp.UpdateNamed || op === HirOp.UpdateElement) pop();
				const key = named ? reader.name(operand) : pop().text;
				const object = pop();
				if (!value.pattern)
					report(
						refused(object.path, key, !removes),
						removes ? at : (value.update ?? object.at ?? at),
						pc,
					);
				stack.push(UNKNOWN);
				break;
			}
			case HirOp.Call:
			case HirOp.CallMethod:
			case HirOp.SpreadCall:
			case HirOp.SpreadMethod: {
				const first = Math.max(0, stack.length - operand);
				const target = stack[first] ?? UNKNOWN;
				const key = stack[first + 1] ?? UNKNOWN;
				stack.length = first;
				const callee = pop();
				const receiver =
					op === HirOp.CallMethod || op === HirOp.SpreadMethod ? pop() : UNKNOWN;
				const path = callee.path;
				let result: Truth;
				if (path !== undefined) {
					const object = target.path;
					if (DEFINES.has(path))
						report(refused(object, key.text, true), callee.at ?? at, pc);
					else if (
						object !== undefined &&
						REPARENTS.has(path) &&
						(object.endsWith(".prototype") ||
							(!object.includes(".") && object !== "globalThis")) &&
						(key.nullLiteral || key.path !== undefined
							? (key.nullLiteral ? null : key.path) !== LOCKED_PROTOTYPES.get(object)
							: true)
					)
						report(`the prototype of ${object}`, callee.at ?? at, pc);
					else if (
						object?.endsWith(".prototype") &&
						EXTENDS.has(path) &&
						(key.fields ?? 0) > 0
					)
						report(object, callee.at ?? at, pc);
					else if (
						path === "Object.hasOwn" ||
						path === "Object.prototype.hasOwnProperty.call"
					)
						result = has(target, key);
					else if (path.endsWith(".hasOwnProperty")) result = has(receiver, target);
				}
				stack.push({ truth: result });
				break;
			}
			case HirOp.Object:
				stack.push({ fields: Number(operand > 1), at });
				break;
			case HirOp.ObjectField:
			case HirOp.ObjectName:
			case HirOp.EndObject:
			case HirOp.SpreadCallText:
			case HirOp.ArrayMethodText:
			case HirOp.Chain:
			case HirOp.ChainLink:
				break;
			case HirOp.ObjectKey:
			case HirOp.EndObjectField:
				pop();
				break;
			default: {
				const operation = OPERATIONS[op]!;
				stack.length = Math.max(0, stack.length - popsOf(operation, operand));
				for (let push = 0; push < operation.pushes; push++) stack.push(UNKNOWN);
			}
		}
	}
	return { outer, boundaries, writes, children };
}

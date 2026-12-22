import { forEachValueOperand, GlobalRead, Op, RUNTIME } from "./ir.ts";
import type { FamilyIr, OperandSlot } from "./ir.ts";
import { CONSOLE_JSON_FORMAT, languageMemberInstallers } from "./member-installers.ts";
import type { LanguageMember } from "./member-installers.ts";

/** Preserve engine reachability after optimization, including members obtained as values. */
export function languageMembers(ir: FamilyIr): ReadonlyArray<LanguageMember> {
	const members = new Set<LanguageMember>();
	const conditional = new Map<number, string>();
	const intl = new Set<number>();
	const consoles = new Set<number>();
	for (let index = 0; index < ir.length; index++) {
		const op = ir.op[index]!;
		const a = ir.a[index]!;
		const b = ir.b[index]!;
		let name: LanguageMember | undefined;
		if (op === Op.Global && ir.names[a] === "Intl" && b !== GlobalRead.typeof)
			intl.add(index);
		if (op === Op.Global && ir.names[a] === "console" && b !== GlobalRead.typeof)
			consoles.add(index);
		if (op === Op.GetNamed || op === Op.SetNamed) name = ir.names[b]!;
		else if (op === Op.GetElement || op === Op.SetElement) name = keyName(ir, b);
		else if (op === Op.Global && ir.names[a] === "Reflect" && b !== GlobalRead.typeof)
			name = "Reflect";
		else if (op === Op.Runtime) {
			const helper = RUNTIME[a]?.name;
			if (helper === "superGet" || helper === "superSet" || helper === "deleteProperty")
				name = keyName(ir, ir.operands[b + 1]!);
		}
		if (name === undefined || languageMemberInstallers(name).length === 0) continue;
		if (
			(op === Op.GetNamed || op === Op.GetElement) &&
			(name === "replace" || name === "replaceAll" || name === "split")
		)
			conditional.set(index, name);
		else members.add(name);
	}
	// The string fast path can do without RegExp only when all uses of the
	// method are direct calls with a primitive first argument.
	if (conditional.size > 0) {
		for (let index = 0; index < ir.length && conditional.size > 0; index++) {
			forEachValueOperand(ir, index, (value, slot) => {
				const name = conditional.get(value);
				if (name === undefined) return;
				if (slot === "a" && ir.op[index] === Op.CallMethod) {
					const first = ir.operands[ir.b[index]! + 1];
					if (ir.c[index] === 1 || (first !== undefined && primitive(ir.op[first]!)))
						return;
				}
				members.add(name);
				conditional.delete(value);
			});
		}
	}
	if (intl.size > 0) {
		for (let index = 0; index < ir.length; index++) {
			forEachValueOperand(ir, index, (value, slot) => {
				if (!intl.has(value)) return;
				// A namespace passed as a value can be inspected with any key.
				const op = ir.op[index]!;
				const name =
					slot !== "a"
						? null
						: op === Op.GetNamed || op === Op.SetNamed
							? ir.names[ir.b[index]!]!
							: op === Op.GetElement || op === Op.SetElement
								? keyName(ir, ir.b[index]!)
								: null;
				if (name === null) members.add("Intl.*");
				else if (
					name !== undefined &&
					languageMemberInstallers(`Intl.${name}`).length > 0
				)
					members.add(`Intl.${name}`);
			});
		}
	}
	if (consoles.size > 0 && mayFormatJson(ir, consoles)) members.add(CONSOLE_JSON_FORMAT);
	return [...members];
}

/**
 * Whether a use of `console` can format an argument with `%j`. Only calls of its
 * methods are followed; a console or method that goes anywhere else counts as a use.
 */
function mayFormatJson(ir: FamilyIr, consoles: ReadonlySet<number>): boolean {
	const methods = new Set<number>();
	let formats = false;
	for (let index = 0; index < ir.length && !formats; index++)
		forEachValueOperand(ir, index, (value, slot) => {
			if (!consoles.has(value)) return;
			if (slot === "a" && ir.op[index] === Op.GetNamed) methods.add(index);
			// The receiver of a method call, whose callee is checked below.
			else if (ir.op[index] !== Op.CallMethod || !isReceiver(ir, index, slot))
				formats = true;
		});
	for (let index = 0; index < ir.length && !formats; index++)
		forEachValueOperand(ir, index, (value, slot) => {
			if (!methods.has(value)) return;
			formats =
				slot !== "a" ||
				ir.op[index] !== Op.CallMethod ||
				callFormatsJson(ir, value, index);
		});
	return formats;
}

function isReceiver(ir: FamilyIr, call: number, slot: OperandSlot): boolean {
	return typeof slot === "object" && slot.list === ir.b[call]!;
}

function callFormatsJson(ir: FamilyIr, method: number, call: number): boolean {
	// The operand list starts with the receiver. A lone argument prints as it is.
	if (ir.c[call]! <= 2) return false;
	if (!FORMAT_FIRST.has(ir.names[ir.b[method]!]!)) return true;
	const format = ir.operands[ir.b[call]! + 1]!;
	return ir.op[format] === Op.String
		? ir.names[ir.a[format]!]!.includes("%j")
		: !primitive(ir.op[format]!);
}

/** Console methods that take the format string as their first argument. */
const FORMAT_FIRST = new Set(["debug", "error", "info", "log", "warn"]);

function primitive(op: number): boolean {
	return (
		op === Op.String ||
		op === Op.Number ||
		op === Op.Boolean ||
		op === Op.Undefined ||
		op === Op.Null
	);
}

function keyName(ir: FamilyIr, key: number): LanguageMember | undefined {
	const op = ir.op[key]!;
	if (op === Op.String) return ir.names[ir.a[key]!]!;
	return primitive(op) ? undefined : null;
}

import { forEachValueOperand, GlobalRead, Op, RUNTIME } from "./ir.ts";
import type { FamilyIr } from "./ir.ts";

/** Null represents a computed access whose property name is unknown. */
export type LanguageMember = string | null;

const regexpOnly = ["regexp"];
const normalizationOnly = ["unicode_normalization"];
const both = [...regexpOnly, ...normalizationOnly];

export function languageMemberInstallers(name: LanguageMember): ReadonlyArray<string> {
	switch (name) {
		case null:
		case "Reflect":
		case "getOwnPropertyDescriptor":
		case "getOwnPropertyDescriptors":
			return both;
		case "normalize":
			return normalizationOnly;
		case "RegExp":
		case "match":
		case "matchAll":
		case "search":
		case "replace":
		case "replaceAll":
		case "split":
			return regexpOnly;
		default:
			return [];
	}
}

/** Preserve engine reachability after optimization, including members obtained as values. */
export function languageMembers(ir: FamilyIr): ReadonlyArray<LanguageMember> {
	const members = new Set<LanguageMember>();
	const conditional = new Map<number, string>();
	for (let index = 0; index < ir.length; index++) {
		const op = ir.op[index]!;
		const a = ir.a[index]!;
		const b = ir.b[index]!;
		let name: LanguageMember | undefined;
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
	return [...members];
}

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

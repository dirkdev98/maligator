import { INTL_SERVICE_FEATURES } from "../build-flags.ts";
import { forEachValueOperand, GlobalRead, Op, RUNTIME } from "./ir.ts";
import type { FamilyIr } from "./ir.ts";

/** Null represents a computed access whose property name is unknown. */
export type LanguageMember = string | null;

const regexpOnly = ["regexp"];
const normalizationOnly = ["unicode_normalization"];
const both = [...regexpOnly, ...normalizationOnly];
const intlServices = Object.values(INTL_SERVICE_FEATURES);
const intlRows = intlServices.map(({ cargo }) => cargo.replaceAll("-", "_"));
const intlByMember = new Map(
	intlServices.map(({ global }, index) => [`Intl.${global}`, intlRows[index]!]),
);

export function languageMemberInstallers(name: LanguageMember): ReadonlyArray<string> {
	const service = name === null ? undefined : intlByMember.get(name);
	if (service !== undefined) return [service];
	switch (name) {
		case "Intl.*":
			return intlRows;
		case "localeCompare":
			return ["intl_collator"];
		case "toLocaleLowerCase":
		case "toLocaleUpperCase":
			return ["intl"];
		case "toLocaleString":
			return ["intl_number_format", "intl_date_time_format"];
		case "toLocaleDateString":
		case "toLocaleTimeString":
			return ["intl_date_time_format"];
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
	const intl = new Set<number>();
	for (let index = 0; index < ir.length; index++) {
		const op = ir.op[index]!;
		const a = ir.a[index]!;
		const b = ir.b[index]!;
		let name: LanguageMember | undefined;
		if (op === Op.Global && ir.names[a] === "Intl" && b !== GlobalRead.typeof)
			intl.add(index);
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
				else if (name !== undefined && intlByMember.has(`Intl.${name}`))
					members.add(`Intl.${name}`);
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

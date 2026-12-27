import { HELPER_MODULE } from "../../build-config-values.ts";
import { runGrammar } from "../frontend-grammar.ts";
import type { FrontendProfile } from "../frontend-profile.ts";
import { FieldKind } from "./expressions-object.ts";
import { BodyReader, HirOp } from "./hir.ts";
import type { ModuleLink } from "./module-syntax.ts";
import { DEFAULT_LOCAL } from "./module-syntax.ts";
import { NameTable } from "./names.ts";
import { parseProgram } from "./parser.ts";
import { Rejection } from "./rejection.ts";

/**
 * The default export of a module that holds only the helper import and a literal default
 * export, without running anything. Undefined for any other module, which may run code to
 * compute its value, and for one with an error, which the compiler reports once the module
 * runs as a program.
 */
export function readCandidateDefinition(
	source: string,
	helper: string,
	frontend?: FrontendProfile,
): { value: unknown } | undefined {
	const names = new NameTable(0);
	const parsed = runGrammar(frontend, "definition-module", "module", source, parseProgram, {
		goal: "module",
		dialect: "typescript",
		names,
	});
	if (parsed instanceof Rejection) return undefined;
	const { program, functions } = parsed;
	const [declaration, ...others] = program.statements;
	const [imported, ...links] = program.links;
	if (
		declaration?.kind !== "default" ||
		others.length > 0 ||
		links.length > 0 ||
		functions.length > 0 ||
		(imported !== undefined && !isHelperImport(imported, helper, names, source))
	)
		return undefined;
	const reader = new BodyReader(program.body, names);
	const value = readLiteral(
		reader,
		declaration.from,
		imported === undefined ? undefined : helper,
	);
	if (value === undefined) return undefined;
	// An operator after the literal makes the export something else.
	return reader.op === HirOp.InitializeBinding &&
		reader.bindingName(reader.operand) === DEFAULT_LOCAL
		? value
		: undefined;
}

function isHelperImport(
	link: ModuleLink,
	helper: string,
	names: NameTable,
	source: string,
): boolean {
	if (link.kind !== "import" || link.request.specifier !== HELPER_MODULE) return false;
	const [binding, ...others] = link.bindings;
	return (
		others.length === 0 &&
		binding?.imported !== undefined &&
		names.text(binding.imported) === helper &&
		names.text(binding.local.name) === helper &&
		!/["']/.test(source[binding.start]!)
	);
}

/** An array or object that the reader is in, or a call of the helper around its argument. */
interface OpenLiteral {
	readonly end: HirOp;
	readonly value: unknown;
	key?: string;
}

/**
 * Reads the literal that starts at `from` and leaves the reader at the operation after it. A
 * loop with a stack of its own, as a definition can nest deeper than calls can.
 */
function readLiteral(
	reader: BodyReader,
	from: number,
	helper: string | undefined,
): { value: unknown } | undefined {
	const open: Array<OpenLiteral> = [];
	reader.seek(from - 1);
	while (reader.next()) {
		let value: unknown;
		switch (reader.op) {
			case HirOp.Array:
				open.push({ end: HirOp.EndArray, value: [] });
				continue;
			case HirOp.Object:
				open.push({ end: HirOp.EndObject, value: {} });
				continue;
			case HirOp.CalleeBinding:
				if (helper === undefined || reader.bindingName(reader.operand) !== helper)
					return undefined;
				open.push({ end: HirOp.Call, value: undefined });
				continue;
			case HirOp.ArrayValue:
			case HirOp.ObjectField:
				continue;
			case HirOp.ObjectName:
				open.at(-1)!.key = reader.name(reader.operand);
				continue;
			case HirOp.EndArray:
			case HirOp.EndObject:
				value = open.pop()!.value;
				break;
			case HirOp.SmallInt:
				value = reader.operand;
				break;
			case HirOp.Number:
				value = reader.constant(reader.operand);
				break;
			case HirOp.String:
			case HirOp.TemplateString:
				value = reader.name(reader.operand);
				break;
			case HirOp.Boolean:
				value = reader.operand === 1;
				break;
			case HirOp.Null:
				value = null;
				break;
			default:
				return undefined;
		}
		let after = nextOperation(reader);
		if (after === HirOp.Neg) {
			if (typeof value !== "number") return undefined;
			value = -value;
			after = nextOperation(reader);
		}
		while (open.at(-1)?.end === HirOp.Call) {
			if (after !== HirOp.Call || reader.operand !== 1) return undefined;
			open.pop();
			after = nextOperation(reader);
		}
		const around = open.at(-1);
		if (around === undefined) return { value };
		if (around.end === HirOp.EndArray) {
			if (after !== HirOp.EndArrayValue) return undefined;
			(around.value as Array<unknown>).push(value);
		} else {
			if (after !== HirOp.EndObjectField || reader.operand !== FieldKind.data)
				return undefined;
			// A plain assignment would be a write to a setter for `__proto__`, which no field that
			// gets here has for a name.
			(around.value as Record<string, unknown>)[around.key!] = value;
		}
	}
	return undefined;
}

function nextOperation(reader: BodyReader): number {
	reader.next();
	return reader.op;
}

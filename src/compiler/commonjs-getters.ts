import { ATTACHED_GETTER_RECIPE, GetterRecipe } from "./abi.ts";
import { COMMONJS_WRAPPER } from "./graph.ts";
import { Op } from "./ir.ts";
import type { FamilyIr } from "./ir.ts";

const MAX_SLOT = 0xffff;

/** An accessor whose only effects are the reads described by its definition. */
export function commonJSGetterRecipe(ir: FamilyIr): Uint8Array | undefined {
	if (
		ir.kind !== "closure" ||
		!ir.name.startsWith(`${COMMONJS_WRAPPER}/`) ||
		ir.async ||
		ir.generator ||
		ir.classConstructor !== undefined ||
		ir.blocks !== 1 ||
		ir.length < 2 ||
		ir.length > 4 ||
		ir.op[0] !== Op.CaptureRead
	)
		return undefined;
	const returned = ir.length - 2;
	if (ir.op[returned + 1] !== Op.Return || ir.a[returned + 1] !== returned)
		return undefined;

	if (returned === 0) return recipe(GetterRecipe.capture, ir.b[0]!);
	if (
		returned === 2 &&
		ir.op[1] === Op.CaptureRead &&
		ir.op[returned] === Op.GetElement &&
		ir.a[returned] === 0 &&
		ir.b[returned] === 1
	)
		return recipe(GetterRecipe.element, ir.b[0]!, ir.b[1]);

	return undefined;
}

function recipe(
	kind: (typeof GetterRecipe)[keyof typeof GetterRecipe],
	capture: number,
	operand = 0,
) {
	if (
		capture > MAX_SLOT ||
		operand < 0 ||
		!Number.isInteger(operand) ||
		operand > MAX_SLOT
	)
		return undefined;
	const data = new Uint8Array(8);
	const view = new DataView(data.buffer);
	data[0] = ATTACHED_GETTER_RECIPE;
	data[1] = kind;
	view.setUint16(2, capture, true);
	view.setUint16(4, operand, true);
	return data;
}

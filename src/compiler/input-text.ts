import type { BodyInputs, CopyableBody } from "./copies.ts";
import type { CallTarget, FamilyInputs, ResolvedCall } from "./facts.ts";

/**
 * Writes inputs as text that differs when they do. Every caller of a function gets the same body,
 * with those of the functions that it calls in turn, so `nameOf` gives a text for a body without
 * its own inputs that can be found once. The columns of operations tell bodies apart: resolving
 * a call puts inputs next to those.
 */
export function inputText(
	inputs: FamilyInputs | BodyInputs,
	nameOf: (body: CopyableBody) => string,
): string {
	const inputsOf = (each: FamilyInputs | BodyInputs): object =>
		each.targets === undefined
			? each
			: { ...each, targets: each.targets.map((call) => callOf(call)) };
	const callOf = (call: ResolvedCall) => ({
		...call,
		targets: call.targets.map(targetOf),
		...(call.made === undefined
			? {}
			: { made: call.made.map(([name, target]) => [name, targetOf(target)]) }),
	});
	const targetOf = (target: CallTarget): object => {
		const { copy } = target;
		if (copy === undefined) return target;
		const own = copy.inputs === undefined ? {} : { inputs: inputsOf(copy.inputs) };
		return { ...target, copy: { body: nameOf(copy), ...own } };
	};
	return JSON.stringify(inputsOf(inputs));
}

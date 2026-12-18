import type { CoreFunctionId, CoreValueId } from "./core-ir.ts";
import type { CoreProgramFlowCallTargets } from "./core-program-flow.ts";

export const CORE_TARGET_FACT_ANY_SCRIPT = -1;
export const CORE_TARGET_FACT_OPAQUE = -2;
export const CORE_TARGET_FACT_NON_CALLABLE = -3;

export function coreProgramFlowTargetFacts(
	targets: CoreProgramFlowCallTargets,
): Array<number> {
	const facts: Array<number> = [...targets.functions];
	if (targets.anyScript) facts.push(CORE_TARGET_FACT_ANY_SCRIPT);
	if (targets.opaque) facts.push(CORE_TARGET_FACT_OPAQUE);
	if (targets.nonCallable === true) facts.push(CORE_TARGET_FACT_NON_CALLABLE);
	return facts;
}

export function coreProgramFlowHasTargetFact(
	targets: CoreProgramFlowCallTargets,
	fact: number,
): boolean {
	if (fact === CORE_TARGET_FACT_ANY_SCRIPT) return targets.anyScript;
	if (fact === CORE_TARGET_FACT_OPAQUE) return targets.opaque;
	if (fact === CORE_TARGET_FACT_NON_CALLABLE) return targets.nonCallable === true;
	return targets.functions.includes(fact as CoreFunctionId);
}

export type CoreTargetFactPort =
	| { readonly kind: "cell"; readonly cell: number; readonly fact: number }
	| {
			readonly kind: "write";
			readonly functionId: CoreFunctionId;
			readonly cell: number;
			readonly fact: number;
	  }
	| {
			readonly kind: "value";
			readonly functionId: CoreFunctionId;
			readonly value: CoreValueId;
			readonly fact: number;
	  }
	| {
			readonly kind: "return";
			readonly functionId: CoreFunctionId;
			readonly fact: number;
	  }
	| { readonly kind: "record"; readonly functionId: CoreFunctionId };

export type CoreTargetLocalFactPort = Exclude<
	CoreTargetFactPort,
	{ readonly kind: "cell" }
>;
/** Each alternative lists the facts that together justify the output. */
export type CoreTargetFactProofs = ReadonlyArray<ReadonlyArray<CoreTargetFactPort>>;

function targetFactKey(port: CoreTargetFactPort): string {
	switch (port.kind) {
		case "cell":
			return `c:${port.cell}:${port.fact}`;
		case "write":
			return `w:${port.functionId}:${port.cell}:${port.fact}`;
		case "value":
			return `v:${port.functionId}:${port.value}:${port.fact}`;
		case "return":
			return `r:${port.functionId}:${port.fact}`;
		case "record":
			return `o:${port.functionId}`;
	}
}

// Resolve proofs from their independent inputs. Facts left in a dependency
// cycle without such a proof must be withdrawn together before any reader reruns.
export function unsupportedTargetFacts(
	roots: ReadonlyArray<CoreTargetFactPort>,
	inputs: (port: CoreTargetFactPort) => CoreTargetFactProofs,
): ReadonlyArray<CoreTargetFactPort> {
	interface Node {
		readonly port: CoreTargetFactPort;
		readonly inputs: Array<Node>;
		readonly readers: Array<{ output: Node; remaining: number }>;
		supported: boolean;
	}
	const nodes = new Map<string, Node>();
	const pending: Array<Node> = [];
	const ready: Array<Node> = [];
	const get = (port: CoreTargetFactPort): Node => {
		const key = targetFactKey(port);
		let node = nodes.get(key);
		if (node === undefined) {
			node = { port, inputs: [], readers: [], supported: false };
			nodes.set(key, node);
			pending.push(node);
		}
		return node;
	};
	const proved = (node: Node): void => {
		if (node.supported) return;
		node.supported = true;
		ready.push(node);
	};
	const sources = roots.map(get);
	for (let index = 0; index < pending.length; index++) {
		const node = pending[index]!;
		const alternatives = inputs(node.port);
		if (alternatives.some((inputs) => inputs.length === 0)) {
			proved(node);
			continue;
		}
		for (const dependencies of alternatives) {
			const proof = { output: node, remaining: 0 };
			for (const input of dependencies) {
				const dependency = get(input);
				if (dependency.supported) continue;
				proof.remaining++;
				dependency.readers.push(proof);
				node.inputs.push(dependency);
			}
			if (proof.remaining === 0) {
				proved(node);
				break;
			}
		}
	}
	for (let index = 0; index < ready.length; index++)
		for (const proof of ready[index]!.readers)
			if (--proof.remaining === 0) proved(proof.output);
	const unsupported = new Set(sources.filter((node) => !node.supported));
	for (const node of unsupported)
		for (const input of node.inputs) if (!input.supported) unsupported.add(input);
	return [...unsupported].map((node) => node.port);
}

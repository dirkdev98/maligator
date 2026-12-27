import type { ESTree } from "meriyah";
import { PositionName } from "../../src/compiler/abi.ts";
import { traverseEstree } from "../../src/compiler/estree-traversal.ts";
import { NO_SOURCE, Op, sourceOffsetOf, toGraph } from "../../src/compiler/ir.ts";
import type { FamilyIr, Graph } from "../../src/compiler/ir.ts";
import type {
	LoweredDeclaration,
	LoweredFamily,
} from "../../src/compiler/lowered-declaration.ts";
import { runtime } from "../../src/compiler/runtime-operations.ts";
import { projectInstructions } from "./frontend-evidence-cells.ts";
import {
	controlGrammar,
	erasedSource,
	firstDifference,
	observe,
} from "./frontend-evidence.ts";
import type { SourceInput } from "./frontend-evidence.ts";

export const NESTED_COMPUTED_PATTERN = "nested-computed-pattern-source-check";
export const TAG_BEHIND_A_CALL = "tag-behind-a-call-at-the-start-of-its-template";
export const FAMILY_OF_ANOTHER_OWNER = "function-overwritten-by-one-of-another-owner";

/** Where the first key of each object pattern is, by offset, if that key is computed. */
function computedFirstKeys(program: ESTree.Program): ReadonlySet<number> {
	const keys = new Set<number>();
	traverseEstree(program, (node) => {
		if (node.type !== "ObjectPattern") return;
		const [first] = node.properties;
		if (first?.type === "Property" && first.computed) keys.add(first.key.start!);
	});
	return keys;
}

/** The checks of a source of a pattern, by where its first key is. */
function sourceChecks(ir: FamilyIr, keys: ReadonlySet<number>) {
	const checks = new Map<number, Array<number>>();
	for (const [index, op] of ir.op.entries()) {
		const position = ir.position[index]!;
		if (
			op !== Op.Runtime ||
			ir.a[index] !== runtime("requireDestructurable") ||
			position === NO_SOURCE
		)
			continue;
		const offset = sourceOffsetOf(position);
		if (keys.has(offset)) checks.set(offset, [...(checks.get(offset) ?? []), index]);
	}
	return checks;
}

/**
 * Joins each block that ends behind a removed operation in a `try` with the one it goes on in,
 * and drops the edge to the handler if that had a block of its own.
 */
function joinBlocks(graph: Graph, removed: Set<number>) {
	const continued = new Set<number>();
	const dropped = new Set<number>();
	for (const body of graph.blocks) {
		const end = body.at(-1)!;
		if (graph.op[end] !== Op.Check || !removed.has(body.at(-2)!)) continue;
		removed.add(end);
		continued.add(graph.b[end]!);
		const [jump, ...rest] = graph.blocks[graph.c[end]!]!;
		if (graph.op[jump!] !== Op.Jump || rest.length !== 0) continue;
		removed.add(jump!);
		dropped.add(graph.c[end]!);
	}
	const blocks: Array<Array<number>> = [];
	const numbers = graph.blocks.map((body, block) => {
		if (dropped.has(block)) return -1;
		if (continued.has(block)) blocks.at(-1)!.push(...body);
		else blocks.push([...body]);
		return blocks.length - 1;
	});
	graph.blocks.splice(0, graph.blocks.length, ...blocks);
	for (const body of blocks) {
		const end = body.at(-1)!;
		const op = graph.op[end];
		if (op === Op.Jump) graph.a[end] = numbers[graph.a[end]!]!;
		else if (op === Op.Branch || op === Op.Check) {
			graph.b[end] = numbers[graph.b[end]!]!;
			graph.c[end] = numbers[graph.c[end]!]!;
		}
	}
}

/**
 * Takes the checks of a nested pattern's source out of the candidate, which the control lacks
 * in front of a computed key. All else of both functions has to be equal then.
 */
export function nestedPatternComparison(
	input: SourceInput,
	candidate: LoweredDeclaration,
	control: LoweredDeclaration,
) {
	const parsed = observe(input, () => controlGrammar(input, erasedSource(input)));
	if (parsed.status !== "accepted") return undefined;
	const keys = computedFirstKeys(parsed.value);
	if (keys.size === 0) return undefined;
	const families = new Map(control.families);
	let changed = false;
	for (const [name, family] of control.families) {
		const actual = candidate.families.get(name)?.ir;
		if (actual === undefined || firstDifference(actual, family.ir) === undefined)
			continue;
		const known = sourceChecks(family.ir, keys);
		const removed = new Set<number>();
		for (const [offset, checks] of sourceChecks(actual, keys)) {
			if (known.has(offset)) continue;
			for (const check of checks) {
				const start = actual.b[check]!;
				const [, key, text] = actual.operands.subarray(start, start + actual.c[check]!);
				const hasText =
					actual.op[text!] === Op.String && actual.names[actual.a[text!]!] === ".catch";
				if (
					actual.op[key!] !== Op.Undefined ||
					(actual.op[text!] !== Op.Undefined && !hasText)
				)
					return undefined;
				for (const value of [key!, text!, check]) removed.add(value);
			}
		}
		if (removed.size === 0) continue;
		const graph = toGraph(actual);
		joinBlocks(graph, removed);
		const projected = projectInstructions(actual, graph, removed, new Map());
		if (projected === undefined || firstDifference(projected, family.ir) !== undefined)
			continue;
		families.set(name, { ...family, ir: actual });
		changed = true;
	}
	return changed
		? {
				control: { ...control, families },
				exclusions: new Set([NESTED_COMPUTED_PATTERN]),
			}
		: undefined;
}

/**
 * Puts the call of a tag where the control has it, which is at the start of the tag. The call that
 * the tag itself starts with is there too, and a position with two names has none.
 */
export function tagPositionComparison(
	input: SourceInput,
	candidate: LoweredDeclaration,
	control: LoweredDeclaration,
) {
	if (!input.text.includes("`")) return undefined;
	const parsed = observe(input, () => controlGrammar(input, erasedSource(input)));
	if (parsed.status !== "accepted") return undefined;
	const starts = new Map<number, number>();
	traverseEstree(parsed.value, (node) => {
		if (node.type === "TaggedTemplateExpression")
			starts.set(node.quasi.start!, node.start!);
	});
	const families = new Map(
		Array.from(candidate.families, ([name, family]) => {
			const { ir } = family;
			const position = ir.position.map((at, index) => {
				// What goes on from a call in a `try` has its position.
				const op = ir.op[ir.op[index] === Op.Check ? index - 1 : index];
				const isCall = op === Op.CallValue || op === Op.CallMethod;
				return (isCall ? starts.get(at) : undefined) ?? at;
			});
			return [name, { ...family, ir: { ...ir, position } }] as const;
		}),
	);
	const known = candidate.names[PositionName.called];
	const called = new Map<number, string | undefined>();
	for (const [at, name] of known) {
		const start = starts.get(at);
		if (start === undefined) called.set(at, name);
		else {
			const inner = known.get(start);
			if (inner === undefined || name?.startsWith(`${inner}(...)`) !== true)
				return undefined;
			called.set(start, undefined);
		}
	}
	const names = { ...candidate.names, [PositionName.called]: called };
	const projected = { ...candidate, families, names };
	return firstDifference(projected, control) === undefined
		? { control: candidate, exclusions: new Set([TAG_BEHIND_A_CALL]) }
		: undefined;
}

/**
 * Names the families of the candidate as the control does, which only looks at the functions of
 * one owner. Of two that then have one name, the control has the one that is done last.
 */
export function overwrittenFamilyComparison(
	candidate: LoweredDeclaration,
	control: LoweredDeclaration,
) {
	if (candidate.families.size <= control.families.size) return undefined;
	const names = new Map([[candidate.name, candidate.name]]);
	for (const [owner, renamed] of names) {
		const taken = new Set<string>();
		for (const name of candidate.families.get(owner)!.ir.closures) {
			const label = name.slice(owner.length + 1);
			const written = /^(.*)#\d+$/s.exec(label)?.[1];
			const isNumbered =
				written !== undefined && candidate.families.has(`${owner}/${written}`);
			const first = `${renamed}/${isNumbered ? written : label}`;
			let family = first;
			for (let number = 2; taken.has(family); number++) family = `${first}#${number}`;
			taken.add(family);
			names.set(name, family);
		}
	}
	const families = new Map<string, LoweredFamily>();
	for (const [name, family] of candidate.families) {
		const { ir, owner } = family;
		const renamed = names.get(name);
		if (renamed === undefined) return undefined;
		families.set(renamed, {
			...family,
			owner: owner === null ? null : names.get(owner)!,
			ir: {
				...ir,
				name: renamed,
				closures: ir.closures.map((closure) => names.get(closure)!),
			},
		});
	}
	return firstDifference(families, control.families) === undefined
		? {
				control: { ...control, families: candidate.families },
				exclusions: new Set([FAMILY_OF_ANOTHER_OWNER]),
			}
		: undefined;
}

import type { ESTree } from "meriyah";
import { traverseEstree } from "../../src/compiler/estree-traversal.ts";
import {
	appendArgumentMapping,
	beginArguments,
	finishArguments,
} from "../../src/compiler/invocation-emission.ts";
import {
	familyIr,
	forEachValueOperand,
	GlobalRead,
	hasOperandList,
	NO_SOURCE,
	Op,
	sourceOffsetOf,
	toGraph,
} from "../../src/compiler/ir.ts";
import type { FamilyIr } from "../../src/compiler/ir.ts";
import {
	beginArrayIteration,
	emitArrayStep,
	finishArrayIteration,
} from "../../src/compiler/iteration-emission.ts";
import { boundNames } from "../../src/compiler/lexical-binding.ts";
import type { LoweredDeclaration } from "../../src/compiler/lowered-declaration.ts";
import type { ProtectionStack } from "../../src/compiler/protected-regions.ts";
import { runtime } from "../../src/compiler/runtime-operations.ts";
import { emitRuntime, SsaBuilder } from "../../src/compiler/ssa.ts";
import {
	controlGrammar,
	erasedSource,
	firstDifference,
	observe,
} from "./frontend-evidence.ts";
import type { SourceInput } from "./frontend-evidence.ts";

type Rule = { name: string; controlMaps: boolean; neverUsed?: true; assignment?: number };

const MAPPED_DESTRUCTURING_DEFAULT = "mapped-arguments-destructuring-default";

type OrdinaryFunction = ESTree.FunctionDeclaration | ESTree.FunctionExpression;

function enclosingSyntax(root: ESTree.Program) {
	const parents = new Map<ESTree.Node, ESTree.Node>();
	const functions = new Map<number, OrdinaryFunction>();
	traverseEstree(root, (node, { parent }) => {
		if (parent !== null) parents.set(node, parent);
		if (node.type === "FunctionDeclaration" || node.type === "FunctionExpression")
			functions.set(node.start!, node);
	});
	return { parents, functions };
}

function callsWithArguments(node: ESTree.Node | null | undefined, member: string) {
	return node?.type === "CallExpression" &&
		node.callee.type === "MemberExpression" &&
		!node.callee.computed &&
		node.callee.property.type === "Identifier" &&
		node.callee.property.name === member &&
		node.arguments[0]?.type === "Identifier" &&
		node.arguments[0].name === "arguments"
		? node.callee.object
		: undefined;
}

function hasLocalArray(
	site: ESTree.Node,
	parents: ReadonlyMap<ESTree.Node, ESTree.Node>,
) {
	for (let outer = parents.get(site); outer !== undefined; outer = parents.get(outer)) {
		if (
			outer.type === "BlockStatement" &&
			outer.body.some(
				(statement) =>
					statement.type === "VariableDeclaration" &&
					statement.kind !== "var" &&
					statement.declarations.some(({ id }) => boundNames(id).includes("Array")),
			)
		)
			return true;
		if (
			outer.type !== "FunctionDeclaration" &&
			outer.type !== "FunctionExpression" &&
			outer.type !== "ArrowFunctionExpression"
		)
			continue;
		if (outer.params.some((param) => boundNames(param).includes("Array"))) return true;
		if (outer.body === undefined || outer.body === null) continue;
		let local = false;
		traverseEstree(outer.body, (node) => {
			if (
				local ||
				node.type === "StaticBlock" ||
				node.type === "FunctionDeclaration" ||
				node.type === "FunctionExpression" ||
				node.type === "ArrowFunctionExpression"
			)
				return false;
			if (
				node.type === "VariableDeclaration" &&
				node.kind === "var" &&
				node.declarations.some(({ id }) => boundNames(id).includes("Array"))
			)
				local = true;
		});
		if (local) return true;
	}
	return false;
}

function mappingRule(
	owner: OrdinaryFunction,
	parents: ReadonlyMap<ESTree.Node, ESTree.Node>,
	parameters: ReadonlySet<string>,
): Rule | undefined {
	if (owner.body === null || owner.body === undefined) return undefined;
	let label = false;
	let argumentsReads = 0;
	let dynamic = false;
	let rule: Rule | undefined;
	let slice = false;
	const parameter = (value: ESTree.Node | null | undefined) =>
		value?.type === "Identifier" && parameters.has(value.name);
	const argument = (value: ESTree.Node | null | undefined) =>
		value?.type === "Identifier" && value.name === "arguments";
	traverseEstree(owner.body, (node, { parent }) => {
		if (
			node.type === "FunctionDeclaration" ||
			node.type === "FunctionExpression" ||
			node.type === "ArrowFunctionExpression"
		) {
			// An arrow can use the enclosing arguments binding even though it has its own body.
			if (node.type === "ArrowFunctionExpression") dynamic = true;
			return false;
		}
		if (
			node.type === "WithStatement" ||
			(node.type === "CallExpression" &&
				node.callee.type === "Identifier" &&
				node.callee.name === "eval")
		)
			dynamic = true;
		if (argument(node)) {
			if (
				(parent?.type === "LabeledStatement" ||
					parent?.type === "BreakStatement" ||
					parent?.type === "ContinueStatement") &&
				parent.label === node
			)
				label = true;
			else argumentsReads++;
		}
		if (node.type === "VariableDeclarator" && parameter(node.id) && argument(node.init)) {
			const declaration = parent;
			const block = declaration === null ? undefined : parents.get(declaration);
			const clause = block === undefined ? undefined : parents.get(block);
			if (
				declaration?.type === "VariableDeclaration" &&
				declaration.kind === "var" &&
				clause?.type === "CatchClause" &&
				clause.param?.type === "Identifier" &&
				node.id.type === "Identifier" &&
				clause.param.name === node.id.name
			) {
				rule = { name: "caught-var-maps-arguments", controlMaps: false };
			} else if (clause?.type !== "CatchClause") {
				rule = {
					name: "mapped-arguments-parameter-name-alias",
					controlMaps: false,
					...(declaration?.type === "VariableDeclaration" && declaration.kind === "var"
						? { assignment: node.id.start! }
						: {}),
				};
			}
		}
		const receiver = callsWithArguments(node, "call");
		if (
			node.type === "CallExpression" &&
			node.arguments.length === 1 &&
			receiver?.type === "MemberExpression" &&
			!receiver.computed &&
			receiver.property.type === "Identifier" &&
			receiver.property.name === "slice" &&
			receiver.object.type === "ArrayExpression" &&
			receiver.object.elements.length === 0
		)
			slice ||= hasLocalArray(node, parents);
		if (
			node.type === "VariableDeclarator" &&
			node.id.type === "ArrayPattern" &&
			node.id.elements.some(
				(item) => item?.type === "AssignmentPattern" && parameter(item.right),
			) &&
			callsWithArguments(node.init, "call") !== undefined
		)
			rule = { name: MAPPED_DESTRUCTURING_DEFAULT, controlMaps: false };
		if (node.type === "SwitchStatement") {
			const defaultCase = node.cases.findIndex(({ test }) => test === null);
			if (
				defaultCase >= 0 &&
				node.cases[defaultCase]!.consequent.some(
					(statement) =>
						statement.type === "ExpressionStatement" &&
						statement.expression.type === "AssignmentExpression" &&
						parameter(statement.expression.right),
				) &&
				node.cases
					.slice(defaultCase + 1)
					.some(({ test }) => callsWithArguments(test, "call") !== undefined)
			)
				rule = { name: "mapped-arguments-deferred-read", controlMaps: false };
		}
		if (node.type === "ClassExpression" || node.type === "ClassDeclaration") {
			const field = node.body.body.findIndex(
				(member) =>
					member.type === "PropertyDefinition" &&
					member.static &&
					parameter(member.value),
			);
			if (
				field >= 0 &&
				node.body.body
					.slice(field + 1)
					.some(
						(member) =>
							member.type === "MethodDefinition" &&
							member.computed &&
							callsWithArguments(member.key, "call") !== undefined,
					)
			)
				rule = { name: "mapped-arguments-deferred-read", controlMaps: false };
		}
	});
	if (dynamic) return undefined;
	if (rule !== undefined && argumentsReads === 1) return rule;
	if (slice && argumentsReads === 1)
		return { name: "literal-array-slice-with-shadowed-array", controlMaps: true };
	if (label && argumentsReads === 0)
		return { name: "arguments-label-in-control", controlMaps: true, neverUsed: true };
	return undefined;
}

function runtimeIs(ir: FamilyIr, at: number, name: Parameters<typeof runtime>[0]) {
	return ir.op[at] === Op.Runtime && ir.a[at] === runtime(name);
}

function argumentsObject(ir: FamilyIr) {
	const at = ir.op.findIndex((_, index) => runtimeIs(ir, index, "argumentsObject"));
	return at === ir.op.findLastIndex((_, index) => runtimeIs(ir, index, "argumentsObject"))
		? at
		: -1;
}

function operandsAt(ir: FamilyIr, at: number) {
	const start = ir.b[at]!;
	return ir.operands.subarray(start, start + ir.c[at]!);
}

function literalNumber(ir: FamilyIr, at: number, value: number) {
	return ir.op[at] === Op.Number && Object.is(ir.constants[ir.a[at]!], value);
}

/** Projects the cells opened solely for the arguments index map. */
function unmapArguments(
	ir: FamilyIr,
	at: number,
	names: ReadonlyArray<string>,
	rule: Rule,
	sloppyArguments: boolean,
) {
	const operands = operandsAt(ir, at);
	const [rest, sloppy, callee] = operands;
	if (
		rest === undefined ||
		sloppy === undefined ||
		callee === undefined ||
		ir.op[rest] !== Op.Rest ||
		ir.a[rest] !== 0 ||
		ir.op[sloppy] !== Op.Boolean ||
		ir.a[sloppy] !== Number(sloppyArguments) ||
		(sloppyArguments
			? ir.op[callee] !== Op.Invocation || ir.a[callee] !== 1
			: ir.op[callee] !== Op.Undefined) ||
		(operands.length !== names.length + 3 && !(rule.neverUsed && operands.length === 3))
	)
		return undefined;
	const removed = new Set<number>();
	const aliases = new Map<number, number>();
	const formals = new Map<
		number,
		{ name: string; param: number; value: number; initialized: boolean }
	>();
	for (const [slot, context] of operands.subarray(3).entries()) {
		const name = names[slot]!;
		if (names.lastIndexOf(name) !== slot) {
			if (ir.op[context] !== Op.Undefined || ir.position[context] !== ir.position[at])
				return undefined;
			removed.add(context);
			continue;
		}
		const param = ir.op.findIndex((op, index) => op === Op.Param && ir.a[index] === slot);
		const size = ir.operands[ir.b[context]!]!;
		if (
			param < 0 ||
			!runtimeIs(ir, context, "newContext") ||
			ir.c[context] !== 1 ||
			ir.position[context] !== NO_SOURCE ||
			!literalNumber(ir, size, 1)
		)
			return undefined;
		removed.add(size);
		removed.add(context);
		formals.set(context, { name, param, value: param, initialized: false });
	}
	for (const [index, op] of ir.op.entries()) {
		if (op !== Op.Runtime || index === at) continue;
		const [context, offset, value, name] = operandsAt(ir, index);
		if (context === undefined || offset === undefined || value === undefined) continue;
		const formal = formals.get(context);
		if (formal === undefined) continue;
		if (!literalNumber(ir, offset, 0) || ir.position[offset] !== ir.position[index])
			return undefined;
		if (
			runtimeIs(ir, index, "initializeContext") &&
			!formal.initialized &&
			value === formal.param &&
			ir.position[index] === NO_SOURCE
		) {
			formal.initialized = true;
		} else if (
			runtimeIs(ir, index, "readContext") &&
			formal.initialized &&
			ir.op[value] === Op.String &&
			ir.names[ir.a[value]!] === formal.name &&
			ir.position[value] === ir.position[index]
		) {
			removed.add(value);
			aliases.set(index, formal.value);
		} else if (
			runtimeIs(ir, index, "assignContext") &&
			formal.initialized &&
			sourceOffsetOf(ir.position[index]!) === rule.assignment &&
			ir.blocks === 1 &&
			value === at &&
			name !== undefined &&
			ir.op[name] === Op.String &&
			ir.names[ir.a[name]!] === formal.name &&
			ir.position[name] === ir.position[index]
		) {
			removed.add(name);
			formal.value = at;
		} else return undefined;
		removed.add(offset);
		removed.add(index);
	}
	if ([...formals.values()].some(({ initialized }) => !initialized)) return undefined;
	const graph = toGraph(ir);
	if (rule.neverUsed) {
		for (const value of [at, rest, sloppy, callee]) removed.add(value);
	} else graph.c[at] = 3;
	return projectInstructions(ir, graph, removed, aliases);
}

/** The function without the `removed` instructions, or undefined if something still uses one. */
export function projectInstructions(
	ir: FamilyIr,
	graph: ReturnType<typeof toGraph>,
	removed: ReadonlySet<number>,
	aliases: ReadonlyMap<number, number>,
) {
	const numbers = new Set<number>();
	const strings = new Set<number>();
	for (const index of removed) {
		if (ir.op[index] === Op.Number) numbers.add(ir.a[index]!);
		if (ir.op[index] === Op.String) strings.add(ir.a[index]!);
	}
	const namesInB = new Set<number>([
		Op.GetNamed,
		Op.SetNamed,
		Op.SetNamedSloppy,
		Op.ModuleRead,
	]);
	const namesInA = new Set<number>([Op.String, Op.Global, Op.SetGlobal]);
	for (const [index, op] of ir.op.entries()) {
		if (removed.has(index)) continue;
		let missing = false;
		forEachValueOperand(graph, index, (value) => {
			missing ||= removed.has(value) && !aliases.has(value);
		});
		if (missing) return undefined;
		if (op === Op.Number) numbers.delete(ir.a[index]!);
		if (namesInA.has(op)) strings.delete(ir.a[index]!);
		if (namesInB.has(op)) strings.delete(ir.b[index]!);
	}
	const trim = <T>(table: Array<T>, erased: ReadonlySet<number>) => {
		const indexes = table.map((_, index) => index);
		let next = 0;
		for (const index of indexes)
			if (!erased.has(index)) {
				table[next] = table[index]!;
				indexes[index] = next++;
			}
		table.length = next;
		return indexes;
	};
	const numberIndexes = trim(graph.constants, numbers);
	const stringIndexes = trim(graph.names, strings);
	for (const [index, block] of graph.blocks.entries()) {
		const kept = block.filter((instruction) => !removed.has(instruction));
		graph.blocks[index] = kept;
		for (const instruction of kept) {
			const op = graph.op[instruction]!;
			if (op === Op.Number) graph.a[instruction] = numberIndexes[graph.a[instruction]!]!;
			if (namesInA.has(op)) graph.a[instruction] = stringIndexes[graph.a[instruction]!]!;
			if (namesInB.has(op) && graph.b[instruction]! >= 0)
				graph.b[instruction] = stringIndexes[graph.b[instruction]!]!;
		}
	}
	// An omitted cell changes instruction indexes, while every original control-flow edge stays.
	const instructions: Array<number> = [];
	const positions = new Int32Array(graph.op.length);
	const blockStart = new Int32Array(graph.blocks.length + 1);
	for (const [block, kept] of graph.blocks.entries()) {
		blockStart[block] = instructions.length;
		for (const instruction of kept)
			positions[instruction] = instructions.push(instruction) - 1;
	}
	const length = instructions.length;
	blockStart[graph.blocks.length] = length;
	const columns = {
		a: new Int32Array(length),
		b: new Int32Array(length),
		c: new Int32Array(length),
	};
	const operands: Array<number> = [];
	for (const [index, instruction] of instructions.entries()) {
		columns.a[index] = graph.a[instruction]!;
		columns.b[index] = hasOperandList(graph.op[instruction]!)
			? operands.length
			: graph.b[instruction]!;
		columns.c[index] = graph.c[instruction]!;
		forEachValueOperand(graph, instruction, (value, slot) => {
			const relocated = positions[aliases.get(value) ?? value]!;
			if (typeof slot === "string") columns[slot][index] = relocated;
			else operands.push(relocated);
		});
	}
	return familyIr(graph, {
		...ir,
		...columns,
		length,
		blocks: graph.blocks.length,
		blockStart,
		op: Uint8Array.from(instructions, (instruction) => graph.op[instruction]!),
		position: Int32Array.from(
			instructions,
			(instruction) => graph.position[instruction]!,
		),
		operands: Int32Array.from(operands),
		constants: Float64Array.from(graph.constants),
		bindings: graph.bindings,
		vectors: graph.vectors,
		names: graph.names,
	});
}

/** Proves both original iterator layouts around the same argument call and local return. */
function mappedDestructuringDefault(
	owner: OrdinaryFunction,
	candidate: FamilyIr,
	control: FamilyIr,
) {
	const [parameter] = owner.params;
	const [statement, returned, extra] = owner.body?.body ?? [];
	if (
		owner.params.length !== 1 ||
		parameter?.type !== "Identifier" ||
		extra !== undefined ||
		statement?.type !== "VariableDeclaration" ||
		(statement.kind !== "let" && statement.kind !== "const") ||
		statement.declarations.length !== 1 ||
		returned?.type !== "ReturnStatement"
	)
		return false;
	const { id, init } = statement.declarations[0]!;
	if (
		id.type !== "ArrayPattern" ||
		id.elements.length !== 1 ||
		init?.type !== "CallExpression" ||
		init.arguments.length !== 1 ||
		init.callee.type !== "MemberExpression" ||
		init.callee.property.type !== "Identifier"
	)
		return false;
	const [element] = id.elements;
	const receiver = callsWithArguments(init, "call");
	if (
		receiver?.type !== "Identifier" ||
		element?.type !== "AssignmentPattern" ||
		element.left.type !== "Identifier" ||
		element.right?.type !== "Identifier" ||
		element.right.name !== parameter.name ||
		returned.argument?.type !== "Identifier" ||
		returned.argument.name !== element.left.name
	)
		return false;

	const method = init.callee.property;
	const patternAt = id.start!;
	const iteratorAt = init.start!;
	const elementAt = element.left.start!;
	const defaultAt = element.right.start!;
	const returnAt = returned.start!;
	const functionAt = owner.start!;
	const emit = (mapped: boolean) => {
		const builder = new SsaBuilder(control);
		const context = mapped
			? emitRuntime(builder, "newContext", NO_SOURCE, [builder.number(1, NO_SOURCE)])
			: undefined;
		const param = builder.emit(Op.Param, parameter.start!, 0);
		const args = beginArguments(builder, true, functionAt);
		if (context !== undefined) appendArgumentMapping(builder, args, context, functionAt);
		const object = finishArguments(builder, args, functionAt);
		if (context !== undefined)
			emitRuntime(builder, "initializeContext", NO_SOURCE, [
				context,
				builder.number(0, NO_SOURCE),
				param,
			]);
		const target = builder.emit(
			Op.Global,
			receiver.start!,
			builder.propertyName(receiver.name),
			GlobalRead.strict,
		);
		const callee = builder.emit(
			Op.GetNamed,
			method.start!,
			target,
			builder.propertyName(method.name),
		);
		const input = builder.emit(
			Op.CallMethod,
			method.start!,
			callee,
			builder.operandList([target, object]),
			2,
		);
		const protections: ProtectionStack = [];
		const iteration = mapped
			? beginArrayIteration(builder, protections, input, patternAt, iteratorAt)
			: undefined;
		const defaultPosition = iteration === undefined ? patternAt : elementAt;
		const first =
			iteration === undefined
				? builder.emit(
						Op.Element,
						patternAt,
						builder.emit(Op.Destructure, iteratorAt, input, 0, 1),
						0,
					)
				: emitArrayStep(builder, protections, iteration, elementAt);
		const result = builder.newVariable();
		builder.write(result, first);
		const missing = builder.emit(
			Op.StrictEq,
			defaultPosition,
			first,
			builder.emit(Op.Undefined, defaultPosition),
		);
		const fill = builder.newBlock();
		const join = builder.newBlock();
		builder.branch(missing, fill, join, defaultPosition);
		builder.seal(fill);
		builder.switchTo(fill);
		let fallback = param;
		if (context !== undefined) {
			const name = builder.emit(
				Op.String,
				defaultAt,
				builder.propertyName(parameter.name),
			);
			fallback = emitRuntime(builder, "readContext", defaultAt, [
				context,
				builder.number(0, defaultAt),
				name,
			]);
		}
		builder.write(result, fallback);
		builder.jump(join, defaultPosition);
		builder.seal(join);
		builder.switchTo(join);
		const value = builder.read(result, defaultPosition);
		if (iteration !== undefined) finishArrayIteration(builder, protections, iteration);
		builder.emit(Op.Return, returnAt, value, builder.operandList([]));
		return builder.finish(false);
	};
	return (
		firstDifference(emit(false), control) === undefined &&
		firstDifference(emit(true), candidate) === undefined
	);
}

/** Pairs the original IR when a known use changes the arguments object or its parameter cells. */
export function argumentsRecordComparison(
	input: SourceInput,
	candidate: LoweredDeclaration,
	control: LoweredDeclaration,
) {
	if (!/arguments|\\u/.test(input.text)) return undefined;
	const parsed = observe(input, () => controlGrammar(input, erasedSource(input)));
	if (parsed.status !== "accepted") return undefined;
	const { parents, functions } = enclosingSyntax(parsed.value);
	const families = new Map(control.families);
	const exclusions = new Set<string>();
	for (const [name, family] of control.families) {
		const left = candidate.families.get(name)?.ir;
		const right = family.ir;
		if (left === undefined || firstDifference(left, right) === undefined) continue;
		const leftAt = argumentsObject(left);
		const rightAt = argumentsObject(right);
		const controlMaps =
			leftAt < 0 || (rightAt >= 0 && right.c[rightAt]! > left.c[leftAt]!);
		const mapped = controlMaps ? right : left;
		const at = controlMaps ? rightAt : leftAt;
		if (at < 0) continue;
		const owner = functions.get(sourceOffsetOf(mapped.position[at]!));
		if (owner === undefined) continue;
		const names = owner.params.flatMap((param) =>
			param.type === "Identifier" ? [param.name] : [],
		);
		const simple = names.length === owner.params.length;
		if (owner.params.some((param) => boundNames(param).includes("arguments"))) continue;
		const sloppyArguments = mapped.sloppy === true && simple;
		const rule = mappingRule(owner, parents, new Set(names));
		if (
			rule === undefined ||
			rule.controlMaps !== controlMaps ||
			(!sloppyArguments && !rule.neverUsed) ||
			(rule.name === "literal-array-slice-with-shadowed-array" && !left.fixedBuiltins)
		)
			continue;
		if (rule.name === MAPPED_DESTRUCTURING_DEFAULT) {
			if (!mappedDestructuringDefault(owner, left, right)) continue;
		} else {
			const unmapped = controlMaps ? left : right;
			const projected = unmapArguments(mapped, at, names, rule, sloppyArguments);
			if (projected === undefined || firstDifference(projected, unmapped) !== undefined)
				continue;
		}
		families.set(name, { ...family, ir: left });
		exclusions.add(rule.name);
	}
	return exclusions.size === 0
		? undefined
		: { control: { ...control, families }, exclusions };
}

/** Pairs the function cell with the var cell in its own static block. */
export function staticBlockCellComparison(
	input: SourceInput,
	candidate: LoweredDeclaration,
	control: LoweredDeclaration,
) {
	if (!/\bstatic\b/.test(input.text) || !/\bvar\b/.test(input.text)) return undefined;
	const parsed = observe(input, () => controlGrammar(input, erasedSource(input)));
	if (parsed.status !== "accepted") return undefined;
	const families = new Map(control.families);
	let changed = false;
	traverseEstree(parsed.value, (node) => {
		if (
			node.type !== "StaticBlock" ||
			node.start! < control.start ||
			node.end! > control.end
		)
			return;
		const declared = new Map<string, ESTree.FunctionDeclaration>(
			node.body.flatMap((statement) =>
				statement.type === "FunctionDeclaration" && statement.id !== null
					? [[statement.id.name, statement] as const]
					: [],
			),
		);
		if (declared.size !== 1) return;
		const [binding, declaration] = [...declared][0]!;
		let initializer: number | undefined;
		traverseEstree(node, (child) => {
			if (
				child.type === "ClassExpression" ||
				child.type === "ClassDeclaration" ||
				child.type === "FunctionDeclaration" ||
				child.type === "FunctionExpression" ||
				child.type === "ArrowFunctionExpression"
			)
				return false;
			if (
				child.type === "VariableDeclaration" &&
				child.kind === "var" &&
				child.declarations.length === 1
			) {
				const [{ id, init }] = child.declarations as [ESTree.VariableDeclarator];
				if (
					id.type === "Identifier" &&
					id.name === binding &&
					init !== null &&
					init !== undefined
				)
					initializer = id.start;
			}
		});
		if (initializer === undefined) return;
		for (const [name, family] of control.families) {
			const actual = candidate.families.get(name)?.ir;
			if (actual === undefined) continue;
			const projection = mergeStaticContexts(family.ir, actual, {
				binding,
				block: node.start!,
				declaration: declaration.start!,
				initializer,
			});
			if (projection === undefined) continue;
			const children = new Map<string, NonNullable<ReturnType<typeof families.get>>>();
			for (const childName of projection.children) {
				const child = families.get(childName);
				if (child?.owner !== name) return;
				const replaced = {
					...child.ir,
					bindings: child.ir.bindings.map((key) =>
						key === `${binding}#2` ? binding : key,
					),
				};
				if (
					firstDifference(replaced, candidate.families.get(childName)?.ir) !== undefined
				)
					return;
				children.set(childName, { ...child, ir: replaced });
			}
			for (const [childName, child] of children) families.set(childName, child);
			families.set(name, { ...family, ir: projection.ir });
			changed = true;
		}
	});
	return changed
		? {
				control: { ...control, families },
				exclusions: new Set(["static-block-function-var-cell"]),
			}
		: undefined;
}

function mergeStaticContexts(
	ir: FamilyIr,
	candidate: FamilyIr,
	{
		binding,
		block,
		declaration,
		initializer,
	}: { binding: string; block: number; declaration: number; initializer: number },
) {
	const allocation = (context: number) =>
		runtimeIs(ir, context, "newContext") &&
		ir.position[context] === NO_SOURCE &&
		literalNumber(ir, operandsAt(ir, context)[0]!, 1);
	const initialized = (at: number) =>
		runtimeIs(ir, at, "initializeContext") &&
		ir.position[at] === NO_SOURCE &&
		literalNumber(ir, operandsAt(ir, at)[1]!, 0);
	const base = ir.op.findIndex((_, index) => {
		if (!initialized(index)) return false;
		const [context, , value] = operandsAt(ir, index);
		return (
			allocation(context!) &&
			ir.op[value!] === Op.Undefined &&
			sourceOffsetOf(ir.position[value!]!) === block
		);
	});
	const extra = ir.op.findIndex((_, index) => {
		if (!initialized(index)) return false;
		const [context, , value] = operandsAt(ir, index);
		return (
			allocation(context!) &&
			ir.op[value!] === Op.Closure &&
			sourceOffsetOf(ir.position[value!]!) === declaration
		);
	});
	if (base < 0 || extra <= base) return undefined;
	const [kept] = operandsAt(ir, base);
	const [removedContext, offset, closure] = operandsAt(ir, extra);
	if (
		kept === undefined ||
		removedContext === undefined ||
		offset === undefined ||
		closure === undefined ||
		kept === removedContext
	)
		return undefined;
	const assign = candidate.op.findIndex((_, index) => {
		if (!runtimeIs(candidate, index, "assignContext")) return false;
		const [, slot, value, name] = operandsAt(candidate, index);
		return (
			literalNumber(candidate, slot!, 0) &&
			candidate.op[value!] === Op.Closure &&
			sourceOffsetOf(candidate.position[value!]!) === declaration &&
			candidate.op[name!] === Op.String &&
			candidate.names[candidate.a[name!]!] === binding
		);
	});
	const key = `${binding}#2`;
	const property = ir.names.indexOf(binding);
	if (assign < 0 || property < 0 || ir.bindings.includes(binding)) return undefined;
	const vectors = new Set<number>();
	let sawInitializer = false;
	for (const [index, op] of ir.op.entries()) {
		let usesCell = false;
		forEachValueOperand(ir, index, (value) => {
			usesCell ||= value === removedContext;
		});
		if (!usesCell || index === extra) continue;
		if (
			op === Op.CaptureStore &&
			ir.b[index] === removedContext &&
			ir.bindings[ir.a[index]!] === key
		)
			vectors.add(ir.c[index]!);
		else if (
			runtimeIs(ir, index, "assignContext") &&
			sourceOffsetOf(ir.position[index]!) === initializer
		) {
			const [context, slot, , field] = operandsAt(ir, index);
			if (
				context !== removedContext ||
				!literalNumber(ir, slot!, 0) ||
				ir.op[field!] !== Op.String ||
				ir.names[ir.a[field!]!] !== binding
			)
				return undefined;
			sawInitializer = true;
		} else return undefined;
	}
	if (!sawInitializer || vectors.size === 0) return undefined;
	const graph = toGraph(ir);
	const vectorSlots = new Set([...vectors].map((vector) => ir.a[vector]!));
	const children = new Set<string>();
	for (const [index, op] of ir.op.entries()) {
		if (
			op === Op.CaptureStore &&
			ir.bindings[ir.a[index]!] === key &&
			!vectors.has(ir.c[index]!)
		)
			return undefined;
		if (op === Op.CaptureRead && ir.bindings[ir.a[index]!] === key) return undefined;
		if (op === Op.Captures && vectorSlots.has(ir.a[index]!) && !vectors.has(index))
			return undefined;
		if (op === Op.Closure && vectors.has(ir.b[index]!))
			children.add(ir.closures[ir.a[index]!]!);
	}
	for (const slot of vectorSlots)
		graph.vectors[slot] = ir.vectors[slot]!.map((name) =>
			name === key ? binding : name,
		);
	graph.bindings[ir.bindings.indexOf(key)] = binding;
	const position = NO_SOURCE;
	const label = graph.op.push(Op.String) - 1;
	graph.a.push(property);
	graph.b.push(0);
	graph.c.push(0);
	graph.position.push(position);
	const body = graph.blocks.find((block) => block.includes(extra))!;
	body.splice(body.indexOf(extra), 0, label);
	graph.position[offset] = position;
	graph.position[extra] = position;
	graph.a[extra] = runtime("assignContext");
	graph.b[extra] = graph.operands.length;
	graph.c[extra] = 4;
	graph.operands.push(kept, offset, closure, label);
	const removed = new Set([removedContext, operandsAt(ir, removedContext)[0]!]);
	const projected = projectInstructions(
		ir,
		graph,
		removed,
		new Map([[removedContext, kept]]),
	);
	return firstDifference(projected, candidate) === undefined
		? { ir: candidate, children }
		: undefined;
}

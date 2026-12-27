import type { ESTree } from "meriyah";
import {
	declaredFunction,
	findCells,
	hasBindingInitializer,
} from "../../src/compiler/captured-bindings.ts";
import type { CellNames, LateFunctions } from "../../src/compiler/captured-bindings.ts";
import { traverseEstree } from "../../src/compiler/estree-traversal.ts";
import { planOf } from "../../src/compiler/frontend/closure-plan.ts";
import type {
	Cell,
	ClosurePlan,
	PlanStep,
} from "../../src/compiler/frontend/closure-plan.ts";
import {
	BodyReader,
	Header,
	HirOp,
	isLexical,
	LocalKind,
} from "../../src/compiler/frontend/hir.ts";
import type { FunctionHir } from "../../src/compiler/frontend/hir.ts";
import type { NameTable } from "../../src/compiler/frontend/names.ts";

export type FunctionNode =
	| ESTree.FunctionDeclaration
	| ESTree.FunctionExpression
	| ESTree.ArrowFunctionExpression;

/** A function, or the value of a field, which the new frontend has a function for. */
type Code = Pick<FunctionNode, "params" | "body" | "start">;

/** The plan of a function, apart from its functions in blocks, and those of the ones in it. */
export interface PlanTree extends Omit<ClosurePlan, "hoisted" | "visible"> {
	readonly functions: ReadonlyArray<PlanTree>;
}

/** The plans that the binder has found. */
export function foundPlans({ body, functions }: FunctionHir, names: NameTable): PlanTree {
	const { hoisted: _, visible: _visible, ...plan } = planOf(new BodyReader(body, names));
	return { ...plan, functions: functions.map((each) => foundPlans(each, names)) };
}

/**
 * The same plans from what the production frontend decides for the function of `node`: which
 * bindings have cells and where it makes the functions of declarations.
 */
export function projectedPlans(
	written: FunctionHir,
	names: NameTable,
	node: FunctionNode,
): PlanTree {
	const cells: CellNames = new WeakMap();
	const late: LateFunctions = new WeakMap();
	findCells(node, cells, late);
	return withPlan(node, written, names, cells, late);
}

/** By where they start: the functions that `program` declares at its top level. */
export function topLevelFunctions(
	program: ESTree.Program,
): ReadonlyMap<number, FunctionNode> {
	return new Map(
		program.body.flatMap((statement) => {
			const isExport =
				statement.type === "ExportNamedDeclaration" ||
				statement.type === "ExportDefaultDeclaration";
			const found = isExport ? statement.declaration : statement;
			return found?.type === "FunctionDeclaration"
				? [[found.start!, found] as const]
				: [];
		}),
	);
}

const NO_PLAN: PlanTree = {
	variables: [],
	innerVariables: new Map(),
	steps: [],
	functions: [],
};

function withPlan(
	node: Code,
	{ body, functions }: FunctionHir,
	names: NameTable,
	cells: CellNames,
	late: LateFunctions,
): PlanTree {
	const reader = new BodyReader(body, names);
	const origin = node.start!;
	/** The functions in it, by where they start. */
	const written = new Map<number, Code>();
	const steps: Array<PlanStep> = [];
	/** The operations that make functions, by where those start. */
	const made = new Map<number, number>();
	while (reader.next())
		if (reader.op === HirOp.Function) made.set(reader.position, reader.pc);

	/** The first operation of the code from `start` to `end`, wherever in that it is written. */
	const operationIn = (start: number, end: number): number => {
		reader.seek(-1);
		while (reader.next()) {
			// These are at the start of what they come before.
			if (
				reader.op === HirOp.EndParameters ||
				reader.op === HirOp.StartGenerator ||
				reader.op === HirOp.Static
			)
				continue;
			if (reader.position >= start && reader.position < end) return reader.pc;
		}
		throw new Error(`nothing is written from ${start} to ${end}`);
	};
	const step = ({ start, end }: ESTree.Node, found: Partial<PlanStep>) => {
		const { cells = [], functions = [] } = found;
		if (cells.length + functions.length > 0)
			steps.push({ at: operationIn(start! - origin, end! - origin), cells, functions });
	};
	const isSeparate = node.params.some(hasBindingInitializer);
	const bodyStart = isSeparate ? node.body!.start! - origin : 0;
	const variableScopes = new Set([0, bodyStart]);
	const innerVariables = new Map<number, ReadonlyArray<Cell>>();
	/** The cells that `scope` has for the locals of the scope that starts at `start`. */
	const cellsOf = (scope: object, start: number, isVariable = false): Array<Cell> => {
		const found = cells.get(scope);
		if (found === undefined) return [];
		return declarationOrder(reader, start)
			.filter(
				(slot) =>
					isVariable ===
					(variableScopes.has(start) && !isLexical(reader.localKind(slot))),
			)
			.flatMap((slot) => {
				const captured = found.get(reader.bindingName(slot));
				return captured === undefined ? [] : [{ slot, captured: captured - origin }];
			});
	};
	const visit = (inner: ESTree.Node): void => {
		traverseEstree(inner, (each) => {
			const start = each.start! - origin;
			if (isFunction(each)) {
				written.set(start, each);
				return false;
			}
			if (
				each.type === "ForStatement" ||
				each.type === "ClassDeclaration" ||
				each.type === "ClassExpression"
			)
				step(each, { cells: cellsOf(each, start) });
			if (each.type === "PropertyDefinition" && !each.static) {
				if (each.computed) visit(each.key);
				if (each.value)
					written.set(each.value.start! - origin, {
						params: [],
						body: each.value,
						start: each.value.start!,
					});
				return false;
			}
			if (each.type !== "BlockStatement" && each.type !== "StaticBlock") return true;
			if (each.type === "StaticBlock") {
				variableScopes.add(start);
				keepVariables(cellsOf(each.body, start, true), start);
			}
			visitList(each.body, each, cellsOf(each.body, start));
			return false;
		});
	};
	const keepVariables = (cells: ReadonlyArray<Cell>, start: number) => {
		if (cells.length > 0) innerVariables.set(start, cells);
	};
	const visitList = (
		statements: ReadonlyArray<ESTree.Statement>,
		list: ESTree.Node,
		scope: ReadonlyArray<Cell>,
	) => {
		const declared = new Map(
			statements.flatMap((statement) => {
				const found = declaredFunction(statement);
				return found ? [[found.id!.name, made.get(found.start! - origin)!]] : [];
			}),
		);
		const batches = late.get(statements);
		const batch = (statement: ESTree.Statement | undefined) =>
			Array.from(batches?.get(statement) ?? [], (name) => declared.get(name)!);
		step(list, { cells: scope, functions: batch(undefined) });
		for (const statement of statements) {
			step(statement, { functions: batch(statement) });
			visit(statement);
		}
	};
	for (const param of node.params) visit(param);
	if (node.body!.type === "BlockStatement") {
		const { body: statements } = node.body;
		if (isSeparate) keepVariables(cellsOf(statements, bodyStart, true), bodyStart);
		visitList(statements, node.body, cellsOf(statements, bodyStart));
	} else visit(node.body!);
	const starts = [...made.keys()];
	return {
		variables: cellsOf(node, 0, true),
		innerVariables,
		steps: steps.sort((left, right) => left.at - right.at),
		functions: functions.map((each, index) => {
			const inner = written.get(starts[index]!);
			// Only an implicit constructor isn't written anywhere.
			return inner ? withPlan(inner, each, names, cells, late) : NO_PLAN;
		}),
	};
}

/** The locals of the scope that starts at `start`, in the order in which it declares them. */
function declarationOrder(reader: BodyReader, start: number): Array<number> {
	const parameters = reader.header(Header.parameters);
	const parameterNames = Array.from({ length: parameters }, (_, slot) =>
		reader.bindingName(slot),
	);
	/** Two parameters of one name are the last one, where the first is. */
	const own = [...new Set(parameterNames)].map((name) =>
		parameterNames.lastIndexOf(name),
	);
	const others = Array.from(
		{ length: reader.header(Header.locals) - parameters },
		(_, index) => parameters + index,
	).filter((slot) => reader.localScope(slot) === start);
	const variables = others
		.filter((slot) => reader.localKind(slot) === LocalKind.variable)
		.sort((left, right) => reader.localPosition(left) - reader.localPosition(right));
	return [
		...others.filter((slot) => reader.localKind(slot) === LocalKind.receiver),
		...(start === 0 ? own : []),
		...variables,
		...others.filter((slot) => isLexical(reader.localKind(slot))),
		...others.filter((slot) => reader.localKind(slot) === LocalKind.function),
		...others.filter((slot) => reader.localKind(slot) === LocalKind.blockFunction),
	];
}

function isFunction(node: ESTree.Node): node is FunctionNode {
	return (
		node.type === "FunctionDeclaration" ||
		node.type === "FunctionExpression" ||
		node.type === "ArrowFunctionExpression"
	);
}

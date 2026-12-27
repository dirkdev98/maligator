import type { ESTree } from "meriyah";
import { declaredFunction, findCells } from "../../src/compiler/captured-bindings.ts";
import type { CellNames, LateFunctions } from "../../src/compiler/captured-bindings.ts";
import { traverseEstree } from "../../src/compiler/estree-traversal.ts";
import { NO_CLOSURES } from "../../src/compiler/frontend/closure-plan.ts";
import type {
	Cell,
	PlannedFunction,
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

/**
 * The plans that the new frontend is to compute itself, made from what the production frontend
 * decides: which bindings have cells and where it makes the functions of declarations.
 */

export type FunctionNode =
	| ESTree.FunctionDeclaration
	| ESTree.FunctionExpression
	| ESTree.ArrowFunctionExpression;

/** The function with the plan of one that shares nothing with those in it, in all of them. */
export function unplanned({ body, functions }: FunctionHir): PlannedFunction {
	return { body, functions: functions.map(unplanned), plan: NO_CLOSURES };
}

/** Adds the plans to the function of `node` and to those in it. */
export function planned(
	written: FunctionHir,
	names: NameTable,
	node: FunctionNode,
): PlannedFunction {
	// Without a function in it, nothing uses its bindings but itself.
	if (written.functions.length === 0) return unplanned(written);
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

function withPlan(
	node: FunctionNode,
	{ body, functions }: FunctionHir,
	names: NameTable,
	cells: CellNames,
	late: LateFunctions,
): PlannedFunction {
	const reader = new BodyReader(body, names);
	const origin = node.start!;
	const written: Array<FunctionNode> = [];
	const steps: Array<PlanStep> = [];
	/** The operations that make functions, by where those start. */
	const made = new Map<number, number>();
	while (reader.next())
		if (reader.op === HirOp.Function) made.set(reader.position, reader.pc);

	const step = (at: number, found: Partial<PlanStep>) => {
		const { cells = [], functions = [] } = found;
		if (cells.length + functions.length > 0) steps.push({ at, cells, functions });
	};
	/** The cells that `scope` has for the locals of the scope that starts at `start`. */
	const cellsOf = (scope: object, start: number, isVariable = false): Array<Cell> => {
		const found = cells.get(scope);
		if (found === undefined) return [];
		return declarationOrder(reader, start)
			.filter((slot) => isVariable !== (start !== 0 || isLexical(reader.localKind(slot))))
			.flatMap((slot) => {
				const captured = found.get(reader.bindingName(slot));
				return captured === undefined ? [] : [{ slot, captured: captured - origin }];
			});
	};
	const visit = (inner: ESTree.Node): void => {
		traverseEstree(inner, (each) => {
			if (isFunction(each)) {
				written.push(each);
				return false;
			}
			if (each.type === "ForStatement") {
				const at = each.start! - origin;
				step(at, { cells: cellsOf(each, at) });
			}
			if (each.type !== "BlockStatement") return true;
			const at = each.start! - origin;
			visitList(each.body, at, cellsOf(each.body, at));
			return false;
		});
	};
	const visitList = (
		statements: ReadonlyArray<ESTree.Statement>,
		start: number,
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
		step(start, { cells: scope, functions: batch(undefined) });
		for (const statement of statements) {
			step(statement.start! - origin, { functions: batch(statement) });
			visit(statement);
		}
	};
	if (node.body!.type === "BlockStatement") {
		const { body: statements } = node.body;
		visitList(statements, 0, cellsOf(statements, 0));
	} else visit(node.body!);
	written.sort((left, right) => left.start! - right.start!);
	return {
		body,
		plan: { variables: cellsOf(node, 0, true), steps },
		functions: functions.map((each, index) =>
			withPlan(written[index]!, each, names, cells, late),
		),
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
		...(start === 0 ? own : []),
		...variables,
		...others.filter((slot) => isLexical(reader.localKind(slot))),
		...others.filter((slot) => reader.localKind(slot) === LocalKind.function),
	];
}

function isFunction(node: ESTree.Node): node is FunctionNode {
	return (
		node.type === "FunctionDeclaration" ||
		node.type === "FunctionExpression" ||
		node.type === "ArrowFunctionExpression"
	);
}

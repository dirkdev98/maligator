import { render } from "./program.ts";
import type { Expr, Func, Program, Stmt } from "./program.ts";

/**
 * Delta reduction of a generated program while `fails` keeps holding: it deletes
 * statements in shrinking chunks, replaces compound statements with one of their
 * blocks, drops parameters nothing reads, and replaces expressions with 0, 1 or
 * one of their operands. A candidate that is no longer valid JavaScript fails in
 * Node, which the oracle rejects before anything builds, so the passes need not
 * know which deletions keep `break` inside a loop.
 */
export type Oracle = (candidate: Program) => Promise<boolean>;

export interface Reduction {
	readonly program: Program;
	/** Candidates the oracle judged. */
	readonly checks: number;
	/** Whether the deadline stopped the reduction before a full round changed nothing. */
	readonly timedOut: boolean;
}

type Holder = Record<string | number, unknown>;

interface Slot {
	readonly holder: Holder;
	readonly key: string | number;
}

interface Sites {
	readonly blocks: Array<Array<Stmt>>;
	readonly statements: Array<{ readonly block: Array<Stmt>; readonly index: number }>;
	/** Every replaceable expression, in preorder, so edits only move later slots. */
	readonly slots: Array<Slot>;
}

function childSlots(value: Expr): Array<Slot> {
	const holder = value as unknown as Holder;
	switch (value.kind) {
		case "unary":
			return [{ holder, key: "operand" }];
		case "binary":
			return [
				{ holder, key: "left" },
				{ holder, key: "right" },
			];
		case "conditional":
			return [
				{ holder, key: "test" },
				{ holder, key: "then" },
				{ holder, key: "otherwise" },
			];
		case "call":
			return value.args
				.map((_, key) => ({ holder: value.args as unknown as Holder, key }))
				.slice(value.fixed);
		case "math":
			return value.args.map((_, key) => ({
				holder: value.args as unknown as Holder,
				key,
			}));
		case "element":
			return [{ holder, key: "index" }];
		case "nullable":
			return [{ holder, key: "test" }];
		case "object":
			return value.fields.map((_, key) => ({
				holder: value.fields as unknown as Holder,
				key,
			}));
		case "array":
			return value.items.map((_, key) => ({
				holder: value.items as unknown as Holder,
				key,
			}));
		default:
			return [];
	}
}

const read = (slot: Slot) => slot.holder[slot.key] as Expr;

function collect(program: Program): Sites {
	const sites: Sites = { blocks: [], statements: [], slots: [] };
	const expr = (holder: Holder, key: string | number) => {
		const slot = { holder, key };
		sites.slots.push(slot);
		for (const child of childSlots(read(slot))) expr(child.holder, child.key);
	};
	const block = (statements: Array<Stmt>) => {
		sites.blocks.push(statements);
		statements.forEach((statement, index) => {
			sites.statements.push({ block: statements, index });
			visit(statement);
		});
	};
	const visit = (statement: Stmt) => {
		const holder = statement as unknown as Holder;
		switch (statement.kind) {
			case "declare":
				return expr(holder, "init");
			case "assign":
				if (statement.target.kind === "element")
					expr(statement.target as unknown as Holder, "index");
				return expr(holder, "value");
			case "fold":
			case "push":
			case "print":
				return expr(holder, "value");
			case "rotate":
				return;
			case "if":
				expr(holder, "test");
				block(statement.then);
				if (statement.otherwise) block(statement.otherwise);
				return;
			case "loop":
				return block(statement.body);
			case "jump":
				return expr(holder, "test");
			case "switch":
				expr(holder, "discriminant");
				for (const entry of statement.cases) block(entry.body);
				return;
			case "try":
				block(statement.body);
				if (statement.handler) block(statement.handler.body);
				if (statement.finalizer) block(statement.finalizer);
				return;
			case "throw":
				expr(holder, "test");
				return expr(holder, "value");
			case "return":
				if (statement.test) expr(holder, "test");
				return expr(holder, "value");
			case "closure":
				block(statement.body);
				return expr(holder, "result");
		}
	};
	for (const func of program.functions) {
		if (func.base) expr(func as unknown as Holder, "base");
		block(func.body);
	}
	block(program.main);
	return sites;
}

function calls(program: Program): Array<Extract<Expr, { kind: "call" }>> {
	return collect(program)
		.slots.map(read)
		.filter((value) => value.kind === "call");
}

/** Names `func` reads or writes besides its own declarations' names. */
function namesUsed(func: Func): Set<string> {
	const program: Program = {
		seed: 0,
		size: "small",
		inputs: [],
		fuel: 0,
		functions: [func],
		main: [],
	};
	const names = new Set<string>();
	const sites = collect(program);
	for (const slot of sites.slots) {
		const value = read(slot);
		if (value.kind === "name") names.add(value.name);
	}
	for (const { block, index } of sites.statements) {
		const statement = block[index]!;
		if (statement.kind === "rotate") for (const name of statement.names) names.add(name);
		if (statement.kind === "assign" && statement.target.kind === "name")
			names.add(statement.target.name);
	}
	return names;
}

/** Simpler stand-ins for a statement: one of its blocks, or itself with a part removed. */
function simplerStatements(statement: Stmt): Array<Array<Stmt>> {
	switch (statement.kind) {
		case "if":
			return [
				statement.then,
				...(statement.otherwise
					? [statement.otherwise, [{ ...statement, otherwise: undefined }]]
					: []),
			];
		case "loop":
			return [
				statement.body,
				...(statement.trips > 1 ? [[{ ...statement, trips: 1 }]] : []),
			];
		case "switch":
			return [
				...statement.cases.map((entry) => entry.body),
				...statement.cases.map((_, index) => [
					{ ...statement, cases: statement.cases.filter((__, other) => other !== index) },
				]),
			];
		case "try":
			return [
				statement.body,
				...(statement.finalizer ? [[...statement.body, ...statement.finalizer]] : []),
				...(statement.handler && statement.finalizer
					? [
							[{ ...statement, handler: undefined }],
							[{ ...statement, finalizer: undefined }],
						]
					: []),
			];
		case "rotate":
			return statement.names.length > 2
				? [[{ ...statement, names: statement.names.slice(0, -1) }]]
				: [];
		default:
			return [];
	}
}

function simplerExpressions(value: Expr): Array<Expr> {
	const literal = (number: number): Expr => ({ kind: "literal", value: number });
	if (value.kind === "literal")
		return value.value === 0 || value.value === 1 ? [] : [literal(0), literal(1)];
	return [literal(0), literal(1), ...childSlots(value).map(read)];
}

export async function reduce(
	program: Program,
	fails: Oracle,
	deadline: number,
	log: (message: string) => void = () => {},
): Promise<Reduction> {
	let current = structuredClone(program);
	let currentText = render(current);
	const rejected = new Set<string>();
	let checks = 0;
	let timedOut = false;

	async function attempt(mutate: (clone: Program) => void): Promise<boolean> {
		if (Date.now() > deadline) {
			timedOut = true;
			return false;
		}
		const clone = structuredClone(current);
		mutate(clone);
		const text = render(clone);
		if (text === currentText || rejected.has(text)) return false;
		checks++;
		if (await fails(clone)) {
			current = clone;
			currentText = text;
			return true;
		}
		rejected.add(text);
		return false;
	}

	/** Drops the functions nothing calls: all at once, else one at a time. */
	async function dropUncalled(): Promise<boolean> {
		const called = new Set(calls(current).map((call) => call.callee));
		const uncalled = current.functions.filter((func) => !called.has(func.name));
		if (uncalled.length === 0) return false;
		const drop = (names: ReadonlyArray<string>) => (clone: Program) => {
			clone.functions = clone.functions.filter((func) => !names.includes(func.name));
		};
		if (await attempt(drop(uncalled.map((func) => func.name)))) return true;
		let changed = false;
		for (const func of uncalled) if (await attempt(drop([func.name]))) changed = true;
		return changed;
	}

	async function deleteChunks(): Promise<boolean> {
		let changed = false;
		for (let index = 0; index < collect(current).blocks.length; index++) {
			let chunk = Math.ceil(collect(current).blocks[index]!.length / 2);
			while (chunk >= 1 && !timedOut) {
				let start = 0;
				while (start < collect(current).blocks[index]!.length && !timedOut) {
					const at = start;
					const size = chunk;
					if (
						await attempt((clone) => void collect(clone).blocks[index]!.splice(at, size))
					)
						changed = true;
					else start += chunk;
				}
				if (chunk === 1) break;
				chunk = Math.ceil(chunk / 2);
			}
		}
		return changed;
	}

	async function simplifyStatements(): Promise<boolean> {
		let changed = false;
		for (
			let index = 0;
			index < collect(current).statements.length && !timedOut;
			index++
		) {
			const { block, index: at } = collect(current).statements[index]!;
			for (const replacement of simplerStatements(block[at]!)) {
				const made = await attempt((clone) => {
					const site = collect(clone).statements[index]!;
					site.block.splice(site.index, 1, ...structuredClone(replacement));
				});
				if (made) {
					changed = true;
					break;
				}
			}
		}
		return changed;
	}

	async function dropParameters(): Promise<boolean> {
		let changed = false;
		for (let which = 0; which < current.functions.length && !timedOut; which++) {
			const func = current.functions[which]!;
			const used = namesUsed(func);
			for (
				let param = func.params.length - 1;
				param >= (func.recursive ? 1 : 0);
				param--
			) {
				if (used.has(func.params[param]!)) continue;
				const made = await attempt((clone) => {
					const target = clone.functions[which]!;
					target.params.splice(param, 1);
					for (const call of calls(clone))
						if (call.callee === target.name) call.args.splice(param, 1);
				});
				if (made) changed = true;
			}
		}
		return changed;
	}

	async function simplifyExpressions(): Promise<boolean> {
		let changed = false;
		for (let index = 0; index < collect(current).slots.length && !timedOut; index++) {
			for (const replacement of simplerExpressions(
				read(collect(current).slots[index]!),
			)) {
				const made = await attempt((clone) => {
					const slot = collect(clone).slots[index]!;
					slot.holder[slot.key] = structuredClone(replacement);
				});
				if (made) {
					changed = true;
					break;
				}
			}
		}
		return changed;
	}

	for (let round = 1; !timedOut; round++) {
		let changed = await dropUncalled();
		for (const pass of [
			deleteChunks,
			simplifyStatements,
			dropParameters,
			simplifyExpressions,
		]) {
			if (await pass()) changed = true;
			if (await dropUncalled()) changed = true;
			log(
				`round ${round} ${pass.name}: ${currentText.length} bytes after ${checks} checks`,
			);
		}
		if (!changed) break;
	}
	return { program: current, checks, timedOut };
}

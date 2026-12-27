import { ScriptDeclaration } from "../abi.ts";
import type { EvalScopeLayout } from "../eval-scope.ts";
import {
	appendScriptDeclaration,
	emitEvalBlockFunction,
	emitGlobalEvalDeclarations,
	emitScriptBlockFunction,
	emitScriptCompletion,
	emitScriptDeclarations,
} from "../module-body-emission.ts";
import type { ScriptDeclarationPlan } from "../module-body-emission.ts";
import { emitGlobalWrite } from "../module-names.ts";
import type { ModuleCell } from "../module-names.ts";
import { writeCompletion } from "../protected-regions.ts";
import type { SsaBuilder } from "../ssa.ts";
import { BodyReader, Header, HirOp, isLexical, LocalKind } from "./hir.ts";
import type { ModuleStatement } from "./module-syntax.ts";
import type { ParsedFunction, ParsedProgram } from "./parser.ts";

/** What the code of a direct `eval` can use of the place that calls it. */
export interface EvalContext {
	readonly newTarget?: boolean;
	readonly superProperty?: boolean;
	readonly superCall?: boolean;
	/** The private names of the classes around it, each with its `#`. */
	readonly privateNames?: ReadonlyArray<string>;
	/** Whether that is the initializer of a field or a static block, which have no `arguments`. */
	readonly isInitializer?: boolean;
}

/** What `evalCode` of the options of an analysis says about the text to parse. */
export function evalContext(
	evalCode: true | EvalScopeLayout | undefined,
): EvalContext | undefined {
	if (evalCode === undefined || evalCode === true) return evalCode && {};
	const { newTarget, superHome, superCall, privateNames, classInitializer } = evalCode;
	return {
		newTarget: newTarget !== undefined,
		superProperty: superHome !== undefined,
		superCall: superCall !== undefined,
		privateNames: privateNames?.map(({ name }) => name),
		isInitializer: classInitializer,
	};
}

/** The names of a script that code outside of it has as well, each as the id of a name. */
export interface SharedDeclarations {
	/** In the order of the declarations that count, which is the last one of each name. */
	readonly functions: ReadonlyArray<number>;
	/** Those that no function has. */
	readonly variables: ReadonlyArray<number>;
}

/**
 * The `var`s and functions that the statements of a script declare. They are properties of the
 * global object, or variables of the function that calls `eval`, so the script has no locals for
 * them: a use finds one as it finds any other name from outside. What is left to check here is
 * that nothing lexical has the same name.
 */
export class SharedNames {
	/** By name: where the last statement is that declares it. */
	readonly #positions = new Map<number, number>();
	readonly #functions = new Set<number>();

	declare(name: number, position: number, isFunction: boolean): void {
		this.#positions.set(name, position);
		if (!isFunction) return;
		this.#functions.delete(name);
		this.#functions.add(name);
	}

	/** Whether a scope that starts at `start` and isn't closed yet has a declaration of `name`. */
	isDeclaredSince(name: number, start: number): boolean {
		const position = this.#positions.get(name);
		return position !== undefined && position >= start;
	}

	get declarations(): SharedDeclarations {
		return {
			functions: [...this.#functions],
			variables: [...this.#positions.keys()].filter((name) => !this.#functions.has(name)),
		};
	}
}

/** What a script declares when it starts. */
export interface ScriptDeclarations extends ScriptDeclarationPlan {
	/**
	 * The functions in blocks that sloppy code can also give to a `var` of their name, which
	 * something else may already have.
	 */
	readonly blockFunctions: ReadonlySet<string>;
}

/** The statements and functions of a script, without those that a later function replaces. */
interface ScriptBodyParts {
	readonly statements: ReadonlyArray<ModuleStatement>;
	readonly functions: ReadonlyArray<ParsedFunction>;
	/**
	 * Finds what the script declares. `addCell` takes the cell of each lexical local, and
	 * `nextSlot` gives the slot of a new one.
	 */
	readonly declare: (
		addCell: (local: number, name: string, cell: ModuleCell) => void,
		nextSlot: () => number,
	) => ScriptDeclarations | undefined;
}

export function scriptBody(
	{ program, functions, names }: ParsedProgram,
	isEval: boolean,
): ScriptBodyParts {
	const reader = new BodyReader(program.body, names);
	const { shared } = program;
	const last = new Map<number, ParsedFunction>();
	for (const written of functions) {
		const declared = new BodyReader(written.body, names);
		const name = declared.tableName(declared.header(Header.name));
		last.delete(name);
		last.set(name, written);
	}
	const lastDeclared = new Map<number, ModuleStatement>();
	for (const statement of program.statements) {
		const local = declaredFunction(reader, statement);
		if (local !== undefined) lastDeclared.set(local, statement);
	}
	const ends = new Set(functions.map(({ end }) => end));
	return {
		functions: [...last.values()],
		statements: program.statements.flatMap((statement) => {
			// A function that a script labels isn't among the operations of its body.
			if (statement.from === statement.to)
				return ends.has(statement.end) ? [] : statement;
			const local = declaredFunction(reader, statement);
			if (local === undefined) return statement;
			return lastDeclared.get(local) === statement
				? { ...statement, start: reader.position }
				: [];
		}),
		declare(addCell, nextSlot) {
			if (shared === undefined) return undefined;
			const lexical: Array<ScriptDeclarations["lexical"][number]> = [];
			const blockFunctions = new Set<string>();
			const count = reader.header(Header.locals);
			for (let local = 0; local < count; local++) {
				if (reader.localScope(local) !== 0) continue;
				const name = reader.bindingName(local);
				const kind = reader.localKind(local);
				if (kind === LocalKind.blockFunction) blockFunctions.add(name);
				if (isEval || !isLexical(kind)) continue;
				const constant = kind === LocalKind.const;
				const slot = nextSlot();
				addCell(local, name, {
					kind: "state",
					slot,
					hoisted: false,
					mutable: !constant,
					settled: constant,
				});
				lexical.push({ name, slot, constant });
			}
			const declared = {
				functions: shared.functions.map((name) => names.text(name)),
				vars: shared.variables.map((name) => names.text(name)),
			};
			const known = new Set([...declared.functions, ...declared.vars]);
			const blockVars = [...blockFunctions]
				.filter((name) => !known.has(name))
				.map((name) => ({ name, slot: isEval ? 0 : nextSlot() }));
			return { ...declared, lexical, blockVars, blockFunctions };
		},
	};
}

/** The local of the function that a statement of `eval` is, with `reader` at its declaration. */
function declaredFunction(
	reader: BodyReader,
	{ from, to }: ModuleStatement,
): number | undefined {
	if (from === to) return undefined;
	reader.seek(to - 1);
	return reader.op === HirOp.DeclareFunction && reader.localScope(reader.operand) === 0
		? reader.operand
		: undefined;
}

/** What the lowerer has to know of the body of a script. */
export interface ScriptPlacement {
	/** Where its first statement is. */
	readonly entry: number;
	readonly isEval: boolean;
	/** Whether the program gets the value of its last statement. */
	readonly completes: boolean;
	/** Without any the script shares nothing: strict `eval` is like the body of a function. */
	readonly declarations?: ScriptDeclarations;
}

/** Lowers what the body of a script does besides running its statements. */
export class ScriptBody {
	readonly #builder: SsaBuilder;
	readonly #placement: ScriptPlacement;
	/** For `eval`: what it has declared so far. */
	readonly #declared: Array<number> = [];
	#functions = 0;
	/** For `eval`: an object with the names of functions in blocks that it may give to a `var`. */
	#allowed: number | undefined;
	/** The variable for the value of the script, if that is of use. */
	readonly completion: number | undefined;

	constructor(builder: SsaBuilder, placement: ScriptPlacement) {
		this.#builder = builder;
		this.#placement = placement;
		if (placement.completes) this.completion = builder.newVariable();
		if (placement.isEval) this.complete(undefined, placement.entry);
	}

	/** Whether its `var`s and functions are those of code outside of it. */
	get isShared(): boolean {
		return this.#placement.declarations !== undefined;
	}

	/** Has the script end with `value`, or with undefined, unless something after it has a value. */
	complete(value: number | undefined, position: number): void {
		writeCompletion(this.#builder, this.completion, value, position);
	}

	/** Returns the value of the script, if that is of use. */
	finish(): void {
		emitScriptCompletion(this.#builder, this.completion);
	}

	/** Takes the next function of `eval`, all of which are there before it declares anything. */
	addFunction(value: number): void {
		const { declarations, entry } = this.#placement;
		const name = declarations!.functions[this.#functions++]!;
		appendScriptDeclaration(
			this.#builder,
			this.#declared,
			ScriptDeclaration.function,
			name,
			value,
			entry,
		);
	}

	/** Declares the names of the script, which can fail before any of its statements runs. */
	declare(): void {
		const { declarations, entry, isEval } = this.#placement;
		if (declarations === undefined) return;
		if (isEval)
			this.#allowed = emitGlobalEvalDeclarations(
				this.#builder,
				this.#declared,
				declarations.vars,
				declarations.blockFunctions,
				entry,
			);
		else {
			emitScriptDeclarations(this.#builder, declarations, entry);
			this.complete(undefined, entry);
		}
	}

	/** Gives the function called `name` in a block to the `var` of that name, if it has one. */
	shareBlockFunction(name: string, position: number, read: () => number): void {
		const builder = this.#builder;
		const { declarations, isEval } = this.#placement;
		const { blockFunctions, blockVars } = declarations!;
		if (!blockFunctions.has(name)) return;
		if (isEval)
			emitEvalBlockFunction(
				builder,
				name,
				this.#allowed,
				position,
				() => {
					emitGlobalWrite(builder, name, position, read(), false);
				},
				position,
			);
		else {
			const flag = blockVars.find((each) => each.name === name)?.slot;
			emitScriptBlockFunction(builder, name, flag, read, false, position);
		}
	}
}

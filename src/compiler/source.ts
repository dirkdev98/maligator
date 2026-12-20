import { stripTypeScriptTypes } from "node:module";
import { isParseError, parseModule } from "meriyah";
import type { ESTree } from "meriyah";
import { POSITION_LIMIT } from "./abi.ts";
import type { SourceOrigin } from "./abi.ts";
import { CompileError } from "./diagnostics.ts";
import type { Diagnostic } from "./diagnostics.ts";
import { encodeConstant } from "./facts.ts";
import type { ConstantExpression } from "./facts.ts";
import { familySymbol, MODULE_BODY, resolveSpecifier } from "./graph.ts";
import type { ExportInterface, ModuleRole } from "./graph.ts";
import {
	BINARY_OPERATORS,
	canonicalBytes,
	GlobalRead,
	mayThrow,
	Op,
	positionRow,
} from "./ir.ts";
import type {
	FamilyHeader,
	FamilyIr,
	FamilyKind,
	LiteralProperty,
	OpCode,
	PositionTable,
} from "./ir.ts";
import { optimize } from "./optimize.ts";
import { stageTimer } from "./profile.ts";
import type { StageProfile } from "./profile.ts";
import { SsaBuilder } from "./ssa.ts";
import { verifySsa } from "./verify.ts";

/**
 * Parses one module and lowers its top-level declarations to SSA, optimizes each
 * family on its own and summarizes it. A declaration whose summaries an earlier
 * revision supplies is lowered only once one of its families is emitted; parsing
 * always covers the whole module, so every early error is still reported.
 *
 * The accepted subset: named relative imports of functions and constants, function
 * declarations, module constants with constant initializers, `const`/`let` locals
 * with assignment and update, `if`, `?:`, `&&`, `||`, `while`, `do`/`while`, `for`,
 * `break`, `continue`, `throw`, `try` with `catch`, `finally` or both, arithmetic,
 * bitwise, shift and comparison operators, `typeof`, direct calls, calls of function
 * values, arrow functions over the bindings of the function that creates them, array
 * literals, array destructuring in declarations, `Number(x)`, `process.argv[k]` and
 * `console.log`. Free identifiers read and assign the global object's properties.
 * Properties go through the runtime's object model: object literals with static
 * keys, getters, setters, methods and `__proto__`, `this` in their bodies, reads,
 * writes, compound assignment and updates of `o.name` and `o[key]`, and method calls
 * with their receiver. Anything else is rejected with a diagnostic naming the
 * construct, never compiled into something else.
 *
 * A `.ts` or `.mts` module holds erasable TypeScript: Node's strip mode blanks its
 * types in place, so every offset, and every position a stack trace reports, is
 * the one in the file as written.
 */

export interface AnalyzeOptions {
	/** Digests a family's canonical bytes; the host owns hashing. */
	readonly digest: (bytes: Uint8Array) => string;
	readonly profile?: StageProfile;
	/**
	 * Family summaries of an earlier revision of the module. A declaration whose
	 * identity matches one of theirs takes its summaries from there, and its body is
	 * lowered only when one of its families is emitted.
	 */
	readonly previous?: ReadonlyArray<FamilySummary>;
	/**
	 * Called once the module is parsed and its imports, exports and constants are
	 * known, before any declaration is lowered, so a host can act on them while the
	 * bulk of the work runs.
	 */
	readonly onShape?: (shape: ModuleShape) => void;
}

export interface ImportRecord {
	readonly specifier: string;
	readonly line: number;
	readonly column: number;
	readonly names: ReadonlyArray<string>;
}

/** A module-level `const` with a constant initializer: a fact other families read. */
export interface ModuleConstant {
	readonly name: string;
	readonly exported: boolean;
	readonly line: number;
	readonly column: number;
	/** Declaration order within the module; an initializer may only read earlier constants. */
	readonly ordinal: number;
	/**
	 * Whether the constant is initialized before any function of the program can run.
	 * Only the entry body calls functions, so this is false only for an entry constant
	 * declared after the body's first statement that is not a declaration.
	 */
	readonly early: boolean;
	readonly expression: ConstantExpression;
}

export interface FamilySummary {
	readonly name: string;
	readonly symbol: string;
	readonly kind: FamilyKind;
	/** The family that creates this closure, or null. */
	readonly owner: string | null;
	readonly exported: boolean;
	readonly params: number;
	/**
	 * The digest of what the family's code is generated from: the optimized body's
	 * operations, constants and the names it refers to, and the positions it reports,
	 * counted from its declaration's origin. Positions in the file stay out, so an
	 * edit to a sibling or a declaration inserted before it leaves it unchanged.
	 */
	readonly body: string;
	/**
	 * Identity of the top-level declaration whose lowering produces this family: its
	 * source text, export and the module bindings its names resolve to. An equal
	 * identity lowers to equal summaries, so a later revision reuses them unlowered.
	 */
	readonly declaration: string;
	/** Where the declaration starts in this revision of the file. */
	readonly origin: SourceOrigin;
	/** Import bindings this family calls. */
	readonly consumes: ReadonlyArray<{
		readonly specifier: string;
		readonly imported: string;
	}>;
	/** Module constants this family reads; `specifier` is null for its own module's. */
	readonly reads: ReadonlyArray<{
		readonly specifier: string | null;
		readonly name: string;
	}>;
	/** Closure families this family creates. */
	readonly closures: ReadonlyArray<string>;
	/** In a closure: the owner bindings its optimized body still reads. */
	readonly captures: ReadonlyArray<string>;
	/**
	 * In an owner: its capture vector, one binding per slot, in declaration order.
	 * It is the union of what the owner's closures still read after optimization, so
	 * an edit to one closure can move the slots another one reads.
	 */
	readonly layout: ReadonlyArray<string>;
	readonly operations: number;
	readonly blocks: number;
}

export interface ModuleOutline {
	readonly id: string;
	readonly role: ModuleRole;
	readonly imports: ReadonlyArray<ImportRecord>;
	readonly exports: ReadonlyArray<{
		readonly name: string;
		readonly interface: ExportInterface;
	}>;
	readonly constants: ReadonlyArray<ModuleConstant>;
	readonly families: ReadonlyArray<FamilySummary>;
}

/** What a module offers and needs, known before its declarations are lowered. */
export type ModuleShape = Omit<ModuleOutline, "families">;

export interface AnalyzedModule {
	readonly outline: ModuleOutline;
	readonly text: string;
	/**
	 * The optimized SSA of a family, before facts specialize it. A declaration whose
	 * summaries were reused is lowered on first use and must reproduce them.
	 */
	family(name: string): FamilyIr;
	/** The position table of a family, which its code reports source positions from. */
	positions(name: string): PositionTable;
	/** Where the declaration that lowers a family starts in this revision. */
	origin(name: string): SourceOrigin;
	/** Declarations lowered so far, and the families their lowering produced. */
	readonly work: { readonly declarations: number; readonly families: number };
}

type ModuleBinding =
	| { readonly kind: "import"; readonly specifier: string; readonly imported: string }
	| { readonly kind: "function"; readonly family: string }
	| { readonly kind: "constant"; readonly early: boolean }
	| { readonly kind: "module-lexical" };

interface ModuleContext {
	readonly text: string;
	readonly scope: ReadonlyMap<string, ModuleBinding>;
	readonly reject: (node: ESTree._Node, message: string) => void;
	readonly lowered: Map<
		string,
		{ ir: FamilyIr; lowering: FamilyLowering; exported: boolean }
	>;
}

/** A family summary as lowering produces it, before the outline places it in the file. */
type LoweredSummary = Omit<FamilySummary, "origin">;

/** A top-level declaration and everything its lowering produces. */
interface LoweringUnit {
	readonly name: string;
	readonly identity: string;
	/** Where the declaration starts, which its families' positions count from. */
	readonly origin: SourceOrigin;
	/** The source offsets its statements span. */
	readonly start: number;
	readonly end: number;
	readonly run: (context: ModuleContext) => void;
	summaries: ReadonlyArray<LoweredSummary> | undefined;
	lowered: ReadonlyMap<string, FamilyIr> | undefined;
	positions: ReadonlyMap<string, PositionTable> | undefined;
}

/** A property reference whose object, and computed key, are already evaluated. */
type Member =
	| { readonly kind: "named"; readonly object: number; readonly name: number }
	| { readonly kind: "element"; readonly object: number; readonly key: number };

/**
 * How control reaches a `finally` block, which it resumes once the block completes
 * normally: a break or continue target `k` has code `jump + k`.
 */
const Completion = { normal: 0, return: 1, throw: 2, jump: 3 } as const;

/** A break or continue target, and the protections in force where its loop starts. */
interface JumpTarget {
	readonly block: number;
	readonly depth: number;
}

/**
 * A handler of the code a `try` statement protects. Operations that may throw
 * there enter `landing` through exceptional edges, and it takes the pending
 * exception; a `throw` statement jumps to `entry` with its value directly.
 */
type Protection = CatchProtection | FinallyProtection;

interface CatchProtection {
	readonly kind: "catch";
	readonly landing: number;
	/** The catch clause, entered with the thrown value in variable `thrown`. */
	readonly entry: number;
	readonly thrown: number;
}

interface FinallyProtection {
	readonly kind: "finally";
	readonly landing: number;
	/** The finally block, entered with a `Completion` code and, for a return or throw, its value. */
	readonly entry: number;
	readonly completion: number;
	readonly value: number;
	/** The codes that enter it. */
	readonly codes: Set<number>;
	readonly targets: Array<JumpTarget>;
}

interface Binding {
	readonly name: string;
	readonly variable: number;
	/** Unique within the declaring family; names its capture slot. */
	readonly key: string;
	readonly kind: "const" | "let" | "param";
	initialized: boolean;
	captured: boolean;
}

/**
 * Globals whose uses lowering turns into dedicated operations, `Number(x)`,
 * `console.log(...)` and `process.argv[k]`, which hold only while the program never
 * replaces them, so it may not assign them.
 */
const LOWERED_GLOBALS = new Set(["Number", "process", "console"]);

/**
 * Global value properties that are neither writable nor configurable, so reading
 * one always yields its initial value.
 */
const IMMUTABLE_GLOBALS: Readonly<Record<string, number | undefined>> = {
	undefined: undefined,
	NaN: Number.NaN,
	Infinity: Number.POSITIVE_INFINITY,
};

const UNARY: Readonly<Record<string, OpCode>> = {
	"-": Op.Neg,
	"+": Op.ToNumber,
	"!": Op.Not,
	"~": Op.BitNot,
	typeof: Op.TypeOf,
};

const COMPOUND: Readonly<Record<string, OpCode>> = Object.fromEntries(
	Object.entries(BINARY_OPERATORS)
		.filter(([, op]) => op <= Op.ShiftRightUnsigned)
		.map(([operator, op]) => [`${operator}=`, op]),
);

type ConstantDeclarator = ESTree.VariableDeclarator & {
	readonly id: ESTree.Identifier;
	readonly init: ESTree.Expression;
};

export function analyzeModule(
	id: string,
	role: ModuleRole,
	input: string,
	options: AnalyzeOptions,
): AnalyzedModule {
	const text = isTypeScript(id) ? stripTypes(id, input) : input;
	const diagnostics: Array<Diagnostic> = [];
	const reject = (node: ESTree._Node, message: string): void => {
		diagnostics.push({
			file: id,
			line: node.loc?.start.line ?? 0,
			column: (node.loc?.start.column ?? 0) + 1,
			message,
		});
	};

	const lap = stageTimer(options.profile);
	let program: ESTree.Program;
	try {
		// `lexical` reports the redeclaration early errors, which Node raises as well.
		program = parseModule(text, { loc: true, ranges: true, lexical: true });
	} catch (error) {
		if (isParseError(error)) {
			throw new CompileError([
				{
					file: id,
					line: error.loc.start.line,
					column: error.loc.start.column + 1,
					message: `syntax error: ${nodeSyntaxMessage(error.description)}`,
				},
			]);
		}
		throw error;
	}

	lap("parse");
	const lines = lineStarts(text);
	const scope = new Map<string, ModuleBinding>();
	const imports: Array<ImportRecord> = [];
	const functions: Array<{ node: ESTree.FunctionDeclaration; exported: boolean }> = [];
	const constantDeclarators: Array<{ node: ConstantDeclarator; exported: boolean }> = [];
	const body: Array<ESTree.Statement> = [];

	for (const statement of program.body) {
		if (statement.type === "ImportDeclaration") collectImport(statement);
		const declaration = declarationOf(statement);
		if (declaration?.type === "FunctionDeclaration" && declaration.id) {
			scope.set(declaration.id.name, { kind: "function", family: declaration.id.name });
		} else if (declaration?.type === "VariableDeclaration") {
			for (const declarator of declaration.declarations)
				for (const name of boundNames(declarator.id))
					scope.set(name, { kind: "module-lexical" });
		}
	}
	// Whether an initializer is constant depends on the other constants, so decide to
	// a fixed point: a `const` is a module constant once every name it reads is one.
	const candidates: Array<ConstantDeclarator> = [];
	for (const statement of program.body) {
		const declaration = declarationOf(statement);
		if (declaration?.type !== "VariableDeclaration" || declaration.kind !== "const")
			continue;
		for (const declarator of declaration.declarations) {
			if (declarator.id.type === "Identifier" && declarator.init !== null)
				candidates.push(declarator as ConstantDeclarator);
		}
	}
	const constantNames = new Set<string>();
	const isConstantName = (name: string) => constantNames.has(name);
	for (let changed = true; changed;) {
		changed = false;
		for (const declarator of candidates) {
			if (constantNames.has(declarator.id.name)) continue;
			if (constantExpression(declarator.init, isConstantName)) {
				constantNames.add(declarator.id.name);
				changed = true;
			}
		}
	}
	const isConstantDeclaration = (statement: ESTree.Node | null) =>
		statement?.type === "VariableDeclaration" &&
		statement.kind === "const" &&
		statement.declarations.every(
			(declarator) =>
				declarator.id.type === "Identifier" && constantNames.has(declarator.id.name),
		);
	const firstEffect =
		role === "entry"
			? (program.body.find((statement) => {
					const declaration = declarationOf(statement);
					return (
						statement.type !== "ImportDeclaration" &&
						declaration?.type !== "FunctionDeclaration" &&
						!isConstantDeclaration(declaration)
					);
				})?.start ?? Number.POSITIVE_INFINITY)
			: Number.POSITIVE_INFINITY;
	for (const declarator of candidates) {
		if (constantNames.has(declarator.id.name)) {
			scope.set(declarator.id.name, {
				kind: "constant",
				early: (declarator.start ?? 0) < firstEffect,
			});
		}
	}

	for (const statement of program.body) {
		switch (statement.type) {
			case "ImportDeclaration":
				break;
			case "ExportNamedDeclaration": {
				const declaration = statement.declaration;
				if (statement.source === null && declaration?.type === "FunctionDeclaration") {
					collectFunction(declaration, true);
				} else if (
					statement.source === null &&
					declaration?.type === "VariableDeclaration"
				) {
					collectDeclaration(declaration, true);
				} else {
					reject(
						statement,
						"unsupported export form: only `export function` and `export const` declarations",
					);
				}
				break;
			}
			case "FunctionDeclaration":
				collectFunction(statement, false);
				break;
			case "VariableDeclaration":
				collectDeclaration(statement, false);
				break;
			case "ExportDefaultDeclaration":
			case "ExportAllDeclaration":
				reject(statement, `unsupported ${statement.type}`);
				break;
			default:
				if (role === "dependency") {
					reject(
						statement,
						`unsupported top-level ${statement.type} in a dependency module: only imports, function declarations and constants`,
					);
				} else body.push(statement);
		}
	}
	if (diagnostics.length > 0) throw new CompileError(diagnostics);

	const exports: Array<{ name: string; interface: ExportInterface }> = [];
	for (const { node, exported } of functions) {
		if (!exported) continue;
		exports.push({
			name: node.id!.name,
			interface: { kind: "function", symbol: familySymbol(id, role, node.id!.name) },
		});
	}
	const constants: Array<ModuleConstant> = constantDeclarators.map(
		({ node, exported }, ordinal) => ({
			name: node.id.name,
			exported,
			line: node.loc?.start.line ?? 0,
			column: (node.loc?.start.column ?? 0) + 1,
			ordinal,
			early: (node.start ?? 0) < firstEffect,
			expression: constantExpression(node.init, isConstantName)!,
		}),
	);
	if (constants.some((constant) => constant.exported)) {
		// Positions only place diagnostics, so moving a declaration keeps importers valid.
		const definitions = options.digest(
			new TextEncoder().encode(
				JSON.stringify(
					constants.map(({ line: _line, column: _column, ...definition }) => definition),
				),
			),
		);
		for (const constant of constants) {
			if (constant.exported)
				exports.push({
					name: constant.name,
					interface: { kind: "constant", definitions },
				});
		}
	}

	// One unit per top-level declaration, its closures included, listed in the order
	// a complete lowering lists their families: the entry body first, then functions.
	const units: Array<LoweringUnit> = [];
	if (role === "entry") {
		units.push(
			loweringUnit(MODULE_BODY, "module", false, body, (context) =>
				new FamilyLowering(
					context,
					{
						name: MODULE_BODY,
						kind: "module",
						params: 0,
						functionName: "",
						functionLength: 0,
					},
					null,
				).lowerModuleBody(body),
			),
		);
	}
	for (const { node, exported } of functions) {
		const name = node.id!.name;
		units.push(
			loweringUnit(name, "function", exported, [node], (context) =>
				new FamilyLowering(
					context,
					{
						name,
						kind: "function",
						params: node.params.length,
						functionName: name,
						functionLength: expectedArgumentCount(node.params),
					},
					null,
				).lowerFunction(node, exported),
			),
		);
	}
	lap("identify");
	options.onShape?.({ id, role, imports, exports, constants });

	// Origins are where this revision places the declarations, never reused.
	const previous = new Map<string, Array<LoweredSummary>>();
	for (const { origin: _origin, ...summary } of options.previous ?? []) {
		const group = previous.get(summary.declaration);
		if (group) group.push(summary);
		else previous.set(summary.declaration, [summary]);
	}
	const work = { declarations: 0, families: 0 };
	const unitOf = new Map<string, LoweringUnit>();
	for (const unit of units) {
		const reused = previous.get(unit.identity);
		if (reused) unit.summaries = reused;
	}
	lower(
		units.filter((unit) => unit.summaries === undefined),
		lap,
	);
	for (const unit of units)
		for (const summary of unit.summaries!) unitOf.set(summary.name, unit);

	return {
		outline: {
			id,
			role,
			imports,
			exports,
			constants,
			families: units.flatMap((unit) =>
				unit.summaries!.map((summary) => ({ ...summary, origin: unit.origin })),
			),
		},
		text,
		work,
		family,
		positions(name: string): PositionTable {
			family(name);
			return unitOf.get(name)!.positions!.get(name)!;
		},
		origin(name: string): SourceOrigin {
			const unit = unitOf.get(name);
			if (!unit) throw new Error(`${id} has no family ${name}`);
			return unit.origin;
		},
	};

	function family(name: string): FamilyIr {
		const unit = unitOf.get(name);
		if (!unit) throw new Error(`${id} has no family ${name}`);
		if (unit.lowered === undefined) {
			const reused = unit.summaries;
			lower([unit], stageTimer(options.profile));
			// The reused summaries chose this family's record key, so the body about to
			// be emitted must be the one they describe.
			if (JSON.stringify(unit.summaries) !== JSON.stringify(reused))
				throw new Error(
					`${id}: declaration ${unit.name} no longer lowers to the summaries recorded for it`,
				);
		}
		return unit.lowered!.get(name)!;
	}

	/**
	 * What lowering a declaration reads: its source text and export, and the module
	 * binding of every name it mentions, a name with no module binding included, since
	 * declaring that name later changes what the body refers to.
	 */
	function loweringUnit(
		name: string,
		kind: FamilyKind,
		exported: boolean,
		nodes: ReadonlyArray<ESTree.Node>,
		run: (context: ModuleContext) => void,
	): LoweringUnit {
		const names = new Set<string>();
		const slices = nodes.map((node) => {
			if (node.start === undefined || node.end === undefined)
				throw new Error(`${id}: ${node.type} has no source range`);
			collectNames(node, names);
			return text.slice(node.start, node.end);
		});
		const bindings = [...names].sort().map((bound) => [bound, scope.get(bound) ?? null]);
		const start = nodes[0]?.start ?? 0;
		const origin = locate(lines, start);
		// Positions count from the first statement, so where the later statements of a
		// unit start relative to it is part of what its lowering reads.
		const layout = nodes.slice(1).map((node) => relativePosition(origin, node.start!));
		const identity = options.digest(
			encoder.encode(
				JSON.stringify([id, role, kind, name, exported, slices, layout, bindings]),
			),
		);
		return {
			name,
			identity,
			origin,
			start,
			end: nodes[nodes.length - 1]?.end ?? start,
			run,
			summaries: undefined,
			lowered: undefined,
			positions: undefined,
		};
	}

	/**
	 * A source offset as a position table row: the lines after `origin`, then the
	 * 1-based column, counted from the origin's column on the origin's own line.
	 */
	function relativePosition(origin: SourceOrigin, offset: number): [number, number] {
		const { line, column } = locate(lines, offset);
		const delta = line - origin.line;
		return [delta, (delta === 0 ? column - origin.column : column) + 1];
	}

	/**
	 * The positions a family's code can report: where each operation that may throw
	 * sits in its declaration. A position beyond what a table row holds is left out,
	 * so the code reports none there.
	 */
	function positionTable(ir: FamilyIr, unit: LoweringUnit): PositionTable {
		const offsets = new Set<number>();
		for (let index = 0; index < ir.length; index++) {
			const offset = ir.position[index]!;
			if (mayThrow(ir.op[index]!) && offset >= unit.start && offset < unit.end)
				offsets.add(offset);
		}
		const kept: Array<number> = [];
		const rows: Array<number> = [];
		for (const offset of [...offsets].sort((left, right) => left - right)) {
			const [line, column] = relativePosition(unit.origin, offset);
			if (line > POSITION_LIMIT || column > POSITION_LIMIT) continue;
			kept.push(offset);
			rows.push(line, column);
		}
		return { offsets: Int32Array.from(kept), rows: Int32Array.from(rows) };
	}

	/**
	 * Lowers declarations to optimized SSA and summarizes their families. Every
	 * declaration is lowered before diagnostics are thrown, so one pass reports them all.
	 */
	function lower(batch: ReadonlyArray<LoweringUnit>, lap: (stage: string) => void): void {
		if (batch.length === 0) return;
		const contexts = batch.map((unit) => {
			const context: ModuleContext = { text, scope, reject, lowered: new Map() };
			unit.run(context);
			work.declarations++;
			work.families += context.lowered.size;
			return context;
		});
		if (diagnostics.length > 0) throw new CompileError(diagnostics);
		lap("ssa");
		batch.forEach((unit, index) => {
			const { summaries, lowered, positions } = optimizeUnit(contexts[index]!, unit, lap);
			unit.summaries = summaries;
			unit.lowered = lowered;
			unit.positions = positions;
		});
		lap("summarize");
	}

	/**
	 * Optimizes each family of one declaration on its own; an owner's capture vector
	 * then holds what its surviving closures still read.
	 */
	function optimizeUnit(
		context: ModuleContext,
		unit: LoweringUnit,
		lap: (stage: string) => void,
	): {
		summaries: Array<LoweredSummary>;
		lowered: Map<string, FamilyIr>;
		positions: Map<string, PositionTable>;
	} {
		const optimized = new Map<string, FamilyIr>();
		for (const [name, { ir }] of context.lowered) {
			lap("ssa");
			verifySsa(ir);
			lap("verify");
			const result = optimize(ir);
			lap("optimize");
			verifySsa(result);
			lap("verify");
			optimized.set(name, result);
		}
		const created = new Set<string>();
		for (const ir of optimized.values()) {
			for (let index = 0; index < ir.length; index++)
				if (ir.op[index] === Op.Closure) created.add(ir.closures[ir.a[index]!]!);
		}
		const summaries: Array<LoweredSummary> = [];
		const positions = new Map<string, PositionTable>();
		for (const [name, { lowering, exported }] of context.lowered) {
			const ir = optimized.get(name)!;
			if (ir.kind === "closure" && !created.has(name)) {
				// Optimization removed every creation site, so the family has nothing to emit.
				optimized.delete(name);
				continue;
			}
			const captured = new Set<string>();
			for (const closure of lowering.closures) {
				const child = optimized.get(closure);
				if (child && created.has(closure))
					for (const key of capturesOf(child)) captured.add(key);
			}
			const layout = [...captured].sort(
				(left, right) => lowering.ordinalOf(left) - lowering.ordinalOf(right),
			);
			const table = positionTable(ir, unit);
			positions.set(name, table);
			summaries.push(
				summarize(
					ir,
					exported,
					lowering.owner,
					capturesOf(ir),
					layout,
					unit.identity,
					table,
				),
			);
		}
		return { summaries, lowered: optimized, positions };
	}

	function collectImport(statement: ESTree.ImportDeclaration): void {
		const specifier = String(statement.source.value);
		if (resolveSpecifier(id, specifier) === undefined) {
			reject(
				statement.source,
				`unsupported import specifier ${JSON.stringify(specifier)}: only relative .js, .mjs, .ts or .mts paths`,
			);
			return;
		}
		if ((statement.attributes?.length ?? 0) > 0) {
			reject(statement, "unsupported import attributes");
			return;
		}
		const names: Array<string> = [];
		for (const clause of statement.specifiers) {
			if (clause.type !== "ImportSpecifier" || clause.imported.type !== "Identifier") {
				reject(clause, `unsupported ${clause.type}: only named imports`);
				continue;
			}
			names.push(clause.imported.name);
			scope.set(clause.local.name, {
				kind: "import",
				specifier,
				imported: clause.imported.name,
			});
		}
		const existing = imports.findIndex((record) => record.specifier === specifier);
		if (existing === -1) {
			imports.push({
				specifier,
				line: statement.loc?.start.line ?? 0,
				column: (statement.loc?.start.column ?? 0) + 1,
				names,
			});
		} else {
			const record = imports[existing]!;
			imports[existing] = { ...record, names: [...record.names, ...names] };
		}
	}

	function collectFunction(node: ESTree.FunctionDeclaration, exported: boolean): void {
		if (node.async || node.generator) {
			reject(node, `unsupported ${node.async ? "async" : "generator"} function`);
			return;
		}
		functions.push({ node, exported });
	}

	function collectDeclaration(
		declaration: ESTree.VariableDeclaration,
		exported: boolean,
	): void {
		if (isConstantDeclaration(declaration)) {
			for (const declarator of declaration.declarations)
				constantDeclarators.push({ node: declarator as ConstantDeclarator, exported });
			// The entry body still evaluates its constants, so its own reads stay local.
			if (role === "entry") body.push(declaration);
			return;
		}
		if (exported || role === "dependency") {
			reject(
				declaration,
				`unsupported ${exported ? "exported " : ""}module-level \`${declaration.kind}\`: only \`const\` bindings with constant initializers`,
			);
			return;
		}
		body.push(declaration);
	}

	/**
	 * The constant expression of an initializer, or undefined when it is not one.
	 * `isConstant` says which same-module names are constants so far.
	 */
	function constantExpression(
		node: ESTree.Expression,
		isConstant: (name: string) => boolean,
	): ConstantExpression | undefined {
		switch (node.type) {
			case "Literal":
				if (typeof node.value === "number" || typeof node.value === "boolean")
					return { kind: "literal", value: encodeConstant(node.value) };
				return undefined;
			case "Identifier": {
				const binding = scope.get(node.name);
				if (binding?.kind === "import")
					return { kind: "read", specifier: binding.specifier, name: binding.imported };
				if (
					(binding?.kind === "module-lexical" || binding?.kind === "constant") &&
					isConstant(node.name)
				)
					return { kind: "read", specifier: null, name: node.name };
				if (binding === undefined && Object.hasOwn(IMMUTABLE_GLOBALS, node.name))
					return { kind: "literal", value: encodeConstant(IMMUTABLE_GLOBALS[node.name]) };
				return undefined;
			}
			case "UnaryExpression": {
				if (
					node.operator !== "-" &&
					node.operator !== "+" &&
					node.operator !== "!" &&
					node.operator !== "~"
				)
					return undefined;
				const argument = constantExpression(node.argument, isConstant);
				return argument && { kind: "unary", operator: node.operator, argument };
			}
			case "BinaryExpression": {
				if (
					!Object.hasOwn(BINARY_OPERATORS, node.operator) ||
					node.left.type === "PrivateIdentifier"
				)
					return undefined;
				const left = constantExpression(node.left, isConstant);
				const right = constantExpression(node.right, isConstant);
				return left && right && { kind: "binary", operator: node.operator, left, right };
			}
			case "ConditionalExpression": {
				const test = constantExpression(node.test, isConstant);
				const then = constantExpression(node.consequent, isConstant);
				const otherwise = constantExpression(node.alternate, isConstant);
				return (
					test && then && otherwise && { kind: "conditional", test, then, otherwise }
				);
			}
			default:
				return undefined;
		}
	}

	function summarize(
		ir: FamilyIr,
		exported: boolean,
		owner: string | null,
		captures: ReadonlyArray<string>,
		layout: ReadonlyArray<string>,
		declaration: string,
		positions: PositionTable,
	): LoweredSummary {
		const consumes: Array<{ specifier: string; imported: string }> = [];
		const reads: Array<{ specifier: string | null; name: string }> = [];
		const closures: Array<string> = [];
		const seen = new Set<string>();
		const first = (key: string) => {
			if (seen.has(key)) return false;
			seen.add(key);
			return true;
		};
		for (let index = 0; index < ir.length; index++) {
			const op = ir.op[index]!;
			const a = ir.a[index]!;
			if (op === Op.Call) {
				const callee = ir.callees[a]!;
				if (callee.kind === "import" && first(`call ${a}`))
					consumes.push({ specifier: callee.specifier, imported: callee.imported });
			} else if (op === Op.ConstantRead && first(`read ${a}`)) {
				reads.push(ir.constantRefs[a]!);
			} else if (op === Op.Closure && first(`closure ${a}`)) {
				closures.push(ir.closures[a]!);
			}
		}
		return {
			name: ir.name,
			symbol: familySymbol(id, role, ir.name),
			kind: ir.kind,
			owner,
			exported,
			params: ir.params,
			body: options.digest(codeInputs(ir, positions)),
			declaration,
			consumes,
			reads,
			closures,
			captures,
			layout,
			operations: ir.length,
			blocks: ir.blocks,
		};
	}
}

/**
 * A family's canonical body followed by its position table and the row each
 * operation that may throw reports, which together decide its code.
 */
function codeInputs(ir: FamilyIr, table: PositionTable): Uint8Array {
	const canonical = canonicalBytes(ir);
	const reported: Array<number> = [];
	for (let index = 0; index < ir.length; index++)
		if (mayThrow(ir.op[index]!)) reported.push(positionRow(table, ir.position[index]!));
	const words = Int32Array.from([table.rows.length, ...table.rows, ...reported]);
	const bytes = new Uint8Array(canonical.length + words.byteLength);
	bytes.set(canonical);
	bytes.set(new Uint8Array(words.buffer), canonical.length);
	return bytes;
}

/** Whether a module holds TypeScript, which Node decides by the file extension alone. */
export function isTypeScript(id: string): boolean {
	return id.endsWith(".ts") || id.endsWith(".mts");
}

/**
 * The module with its TypeScript types blanked out, as Node runs a `.ts` file.
 * Syntax that strip mode cannot erase, such as an enum or a parameter property, is
 * rejected where it starts. Decorators pass through unchanged, so parsing rejects them.
 */
function stripTypes(id: string, text: string): string {
	try {
		return stripTypeScriptTypes(text, { mode: "strip" });
	} catch (error) {
		const code = (error as { code?: unknown }).code;
		if (
			code !== "ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX" &&
			code !== "ERR_INVALID_TYPESCRIPT_SYNTAX"
		)
			throw error;
		const { message, stack = "" } = error as Error;
		const { line, column } = stripErrorPosition(stack);
		throw new CompileError([
			{
				file: id,
				line,
				column,
				message:
					code === "ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX"
						? `unsupported TypeScript syntax: ${message}`
						: `syntax error: ${message}`,
			},
		]);
	}
}

/**
 * Where a strip error points. Node reports it only in the code frame that leads the
 * error's stack, `:<line>` then the source and a line of carets under the
 * construct, so the start of the file stands in when that frame is missing.
 */
function stripErrorPosition(stack: string): { line: number; column: number } {
	const frame = stack.split("\n");
	const line = /:(\d+)$/.exec(frame[0] ?? "");
	const carets = frame.findIndex((entry) => /^\s*\^+\s*$/.test(entry));
	if (line === null || carets < 0) return { line: 1, column: 1 };
	return { line: Number(line[1]), column: frame[carets]!.indexOf("^") + 1 };
}

/** Meriyah's early-error descriptions in the words V8 uses, where they differ. */
function nodeSyntaxMessage(description: string): string {
	const redeclared =
		/^Duplicate binding '(.*)'$/.exec(description) ??
		/^'(.*)' shadowed a catch clause binding$/.exec(description) ??
		/^'(.*)' has already been declared$/.exec(description);
	if (redeclared) return `Identifier '${redeclared[1]}' has already been declared`;
	const exported = /^Cannot export a duplicate name '(.*)'$/.exec(description);
	if (exported) return `Duplicate export of '${exported[1]}'`;
	return description;
}

/**
 * The offset of the next token at or after `from`, past whitespace, comments and,
 * when `parens` is set, the closing parentheses of a parenthesized operand. It must
 * be `token`, unless that is empty. Lowering places operators, element accesses and
 * calls there, where V8 does.
 */
function tokenAt(text: string, from: number, token: string, parens: boolean): number {
	let at = from;
	while (at < text.length) {
		const code = text.charCodeAt(at);
		if (code === 0x2f && text.charCodeAt(at + 1) === 0x2f) {
			at += 2;
			while (at < text.length && !isLineTerminator(text.charCodeAt(at))) at++;
		} else if (code === 0x2f && text.charCodeAt(at + 1) === 0x2a) {
			const end = text.indexOf("*/", at + 2);
			at = end < 0 ? text.length : end + 2;
		} else if ((parens && code === 0x29) || /\s/.test(text[at]!)) at++;
		else break;
	}
	if (!text.startsWith(token, at))
		throw new Error(
			`expected \`${token}\` at offset ${at}, found ${JSON.stringify(text.slice(at, at + 8))}`,
		);
	return at;
}

function isLineTerminator(code: number): boolean {
	return code === 0x0a || code === 0x0d || code === 0x2028 || code === 0x2029;
}

/** Where each line of `text` starts, by ECMAScript's line terminators, as V8 counts lines. */
function lineStarts(text: string): Int32Array {
	const starts = [0];
	for (let at = 0; at < text.length; at++) {
		const code = text.charCodeAt(at);
		if (!isLineTerminator(code)) continue;
		if (code === 0x0d && text.charCodeAt(at + 1) === 0x0a) at++;
		starts.push(at + 1);
	}
	return Int32Array.from(starts);
}

/** The 1-based line and 0-based UTF-16 column of a source offset. */
function locate(starts: Int32Array, offset: number): SourceOrigin {
	let low = 0;
	let high = starts.length;
	while (high - low > 1) {
		const middle = (low + high) >>> 1;
		if (starts[middle]! <= offset) low = middle;
		else high = middle;
	}
	return { line: low + 1, column: offset - starts[low]! };
}

function declarationOf(
	statement: ESTree.Statement | ESTree.ModuleDeclaration,
): ESTree.Node | null {
	return statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
}

const encoder = new TextEncoder();

/** Adds the name of every identifier in a syntax tree, whatever role it plays there. */
function collectNames(node: unknown, names: Set<string>): void {
	if (Array.isArray(node)) {
		for (const child of node) collectNames(child, names);
		return;
	}
	if (node === null || typeof node !== "object") return;
	const fields = node as Record<string, unknown>;
	if (fields.type === "Identifier" && typeof fields.name === "string")
		names.add(fields.name);
	for (const key in fields) {
		if (key === "loc") continue;
		const value = fields[key];
		if (value !== null && typeof value === "object") collectNames(value, names);
	}
}

/** Adds every name the closures inside a syntax tree mention, besides static property names. */
function closureNames(node: unknown, names: Set<string>, inClosure = false): void {
	if (Array.isArray(node)) {
		for (const child of node) closureNames(child, names, inClosure);
		return;
	}
	if (node === null || typeof node !== "object") return;
	const fields = node as Record<string, unknown>;
	const type = fields.type;
	if (type === "ArrowFunctionExpression" || type === "FunctionExpression")
		inClosure = true;
	if (inClosure && type === "Identifier" && typeof fields.name === "string")
		names.add(fields.name);
	const staticName =
		fields.computed === false
			? type === "MemberExpression"
				? "property"
				: type === "Property"
					? "key"
					: undefined
			: undefined;
	for (const key in fields) {
		if (key === "loc" || key === staticName) continue;
		const value = fields[key];
		if (value !== null && typeof value === "object")
			closureNames(value, names, inClosure);
	}
}

function capturesOf(ir: FamilyIr): Array<string> {
	const read = new Set<string>();
	for (let index = 0; index < ir.length; index++)
		if (ir.op[index] === Op.CaptureRead) read.add(ir.bindings[ir.a[index]!]!);
	return [...read];
}

/** Lowers one family: the entry body, a function declaration or an arrow function. */
class FamilyLowering {
	readonly builder: SsaBuilder;
	readonly name: string;
	readonly kind: FamilyKind;
	readonly owner: string | null;
	/** Closure families this family creates, in creation order. */
	readonly closures: Array<string> = [];
	/** In a closure: the owner bindings it reads. */
	readonly captures = new Set<Binding>();
	readonly #context: ModuleContext;
	readonly #outer: FamilyLowering | undefined;
	readonly #scopes: Array<Map<string, Binding>> = [];
	readonly #loops: Array<{
		readonly breakTarget: number;
		readonly continueTarget: number;
		readonly depth: number;
	}> = [];
	/** The `try` statements protecting the code being lowered, innermost last. */
	readonly #protections: Array<Protection> = [];
	readonly #ordinals = new Map<string, number>();
	/** Declarations per source name; a shadowing declaration gets a numbered key. */
	readonly #declarations = new Map<string, number>();
	/**
	 * Whether `this` is the call's receiver: true in methods, getters and setters.
	 * Elsewhere `this` is undefined: the module body's, a strict function's called
	 * without a receiver, which is the only way the subset calls a declaration, and
	 * an arrow's, which is lexical and owned by one of those.
	 */
	readonly #receiver: boolean;
	#arrows = 0;
	/** The family's capture vector, created at entry once something needs it. */
	#vector: number | undefined;
	/**
	 * The bindings of `for (let ...)` loops that closures in the loop's head read,
	 * each with the variable holding its iteration's capture vector.
	 */
	readonly #iterationVectors = new Map<Binding, number>();

	constructor(
		context: ModuleContext,
		header: FamilyHeader,
		outer: FamilyLowering | null,
		receiver = false,
	) {
		this.#context = context;
		this.name = header.name;
		this.kind = header.kind;
		this.owner = outer?.name ?? null;
		this.#outer = outer ?? undefined;
		this.#receiver = receiver;
		this.builder = new SsaBuilder(header);
	}

	ordinalOf(key: string): number {
		const ordinal = this.#ordinals.get(key);
		if (ordinal === undefined) throw new Error(`${this.name} has no binding ${key}`);
		return ordinal;
	}

	lowerModuleBody(statements: ReadonlyArray<ESTree.Statement>): void {
		this.#scopes.push(new Map());
		this.#statements(statements);
		this.#finish(false);
	}

	lowerFunction(node: ESTree.FunctionDeclaration, exported: boolean): void {
		this.#scopes.push(new Map());
		this.#parameters(node.params);
		this.#scopes.push(new Map());
		this.#statements(node.body?.body ?? []);
		this.#finish(exported);
	}

	#lowerClosure(node: ESTree.ArrowFunctionExpression | ESTree.FunctionExpression): void {
		this.#scopes.push(new Map());
		this.#parameters(node.params);
		if (node.body?.type === "BlockStatement") {
			this.#scopes.push(new Map());
			this.#statements(node.body.body);
		} else if (node.body) {
			const value = this.#expression(node.body);
			this.builder.emit(Op.Return, node.body.start ?? 0, value);
		}
		this.#finish(false);
	}

	#reject(node: ESTree._Node, message: string): number {
		this.#context.reject(node, message);
		// Lowering continues so one pass reports every diagnostic; the module is
		// rejected before any of this code is emitted.
		return this.builder.emit(Op.Undefined, node.start ?? 0);
	}

	#finish(exported: boolean): void {
		if (!this.builder.terminated)
			this.builder.emit(Op.Return, 0, this.builder.emit(Op.Undefined, 0));
		this.#context.lowered.set(this.name, {
			ir: this.builder.finish(),
			lowering: this,
			exported,
		});
	}

	/**
	 * Every parameter is in scope, uninitialized, before the first default runs, and
	 * each is initialized in order. Arguments are read up front, in the entry block.
	 */
	#parameters(params: ReadonlyArray<ESTree.Parameter>): void {
		const formals = params.map((param, index) => {
			const target = param.type === "AssignmentPattern" ? param.left : param;
			if (target.type !== "Identifier") {
				this.#reject(target, `unsupported parameter form ${target.type}`);
				return undefined;
			}
			const position = param.start ?? 0;
			return {
				binding: this.#declare(target.name, "param"),
				argument: this.builder.emit(Op.Param, position, index),
				initializer: param.type === "AssignmentPattern" ? param.right : undefined,
				position,
			};
		});
		for (const formal of formals) {
			if (formal === undefined) continue;
			const { binding, argument, initializer, position } = formal;
			const value = initializer
				? this.#withDefault(argument, initializer, binding.name, position)
				: argument;
			binding.initialized = true;
			this.#assign(binding, value);
		}
	}

	/**
	 * `value`, or the default `initializer` when `value` is undefined. An anonymous
	 * function as the default takes `name`, the binding it initializes.
	 */
	#withDefault(
		value: number,
		initializer: ESTree.Expression,
		name: string,
		position: number,
	): number {
		const builder = this.builder;
		const result = builder.newVariable();
		builder.write(result, value);
		const missing = builder.emit(
			Op.StrictEq,
			position,
			value,
			builder.emit(Op.Undefined, position),
		);
		const fill = builder.newBlock();
		const join = builder.newBlock();
		builder.branch(missing, fill, join, position);
		builder.seal(fill);
		builder.switchTo(fill);
		builder.write(result, this.#expression(initializer, name));
		builder.jump(join, position);
		builder.seal(join);
		builder.switchTo(join);
		return builder.read(result, position);
	}

	#declare(name: string, kind: Binding["kind"]): Binding {
		const declared = (this.#declarations.get(name) ?? 0) + 1;
		this.#declarations.set(name, declared);
		const key = declared === 1 ? name : `${name}#${declared}`;
		const binding: Binding = {
			name,
			variable: this.builder.newVariable(),
			key,
			kind,
			initialized: false,
			captured: false,
		};
		this.#ordinals.set(key, this.#ordinals.size);
		this.#scopes[this.#scopes.length - 1]!.set(name, binding);
		return binding;
	}

	#lookup(name: string): Binding | undefined {
		for (let index = this.#scopes.length - 1; index >= 0; index--) {
			const binding = this.#scopes[index]!.get(name);
			if (binding) return binding;
		}
		return undefined;
	}

	/** A binding of the family that creates this closure. */
	#outerBinding(name: string): Binding | undefined {
		return this.#outer === undefined ? undefined : this.#outer.#lookup(name);
	}

	/** Whether `name` resolves to no local, captured or module binding. */
	#isGlobal(name: string): boolean {
		return (
			this.#lookup(name) === undefined &&
			this.#outerBinding(name) === undefined &&
			!this.#context.scope.has(name)
		);
	}

	#block(statements: ReadonlyArray<ESTree.Statement>): void {
		this.#scopes.push(new Map());
		this.#statements(statements);
		this.#scopes.pop();
	}

	#statements(statements: ReadonlyArray<ESTree.Statement>): void {
		// Lexical declarations are in scope, but uninitialized, from the start of their block.
		for (const statement of statements) {
			if (statement.type !== "VariableDeclaration") continue;
			if (statement.kind !== "const" && statement.kind !== "let") continue;
			for (const declarator of statement.declarations)
				for (const name of boundNames(declarator.id)) this.#declare(name, statement.kind);
		}
		for (const statement of statements) this.#statement(statement);
	}

	#statement(statement: ESTree.Statement): void {
		const builder = this.builder;
		const position = statement.start ?? 0;
		switch (statement.type) {
			case "EmptyStatement":
				return;
			case "ExpressionStatement":
				this.#expression(statement.expression);
				return;
			case "BlockStatement":
				this.#block(statement.body);
				return;
			case "ReturnStatement": {
				if (this.kind === "module") {
					this.#reject(statement, "unsupported `return` at module level");
					return;
				}
				const value = statement.argument
					? this.#expression(statement.argument)
					: builder.emit(Op.Undefined, position);
				this.#return(value, position);
				return;
			}
			case "ThrowStatement":
				this.#throw(this.#expression(statement.argument), position);
				return;
			case "TryStatement":
				this.#try(statement);
				return;
			case "VariableDeclaration":
				this.#declaration(statement);
				return;
			case "IfStatement": {
				const condition = this.#expression(statement.test);
				const then = builder.newBlock();
				const otherwise = builder.newBlock();
				const join = statement.alternate ? builder.newBlock() : otherwise;
				builder.branch(condition, then, otherwise, position);
				builder.seal(then);
				builder.switchTo(then);
				this.#nested(statement.consequent);
				builder.jump(join, position);
				if (statement.alternate) {
					builder.seal(otherwise);
					builder.switchTo(otherwise);
					this.#nested(statement.alternate);
					builder.jump(join, position);
				}
				builder.seal(join);
				builder.switchTo(join);
				return;
			}
			case "WhileStatement": {
				this.#captureAhead([statement.test]);
				const header = builder.newBlock();
				const body = builder.newBlock();
				const exit = builder.newBlock();
				builder.jump(header, position);
				builder.switchTo(header);
				builder.branch(this.#expression(statement.test), body, exit, position);
				builder.seal(body);
				builder.switchTo(body);
				this.#loopBody(statement.body, exit, header);
				builder.jump(header, position);
				builder.seal(header);
				builder.seal(exit);
				builder.switchTo(exit);
				return;
			}
			case "DoWhileStatement": {
				this.#captureAhead([statement.test]);
				const body = builder.newBlock();
				const test = builder.newBlock();
				const exit = builder.newBlock();
				builder.jump(body, position);
				builder.switchTo(body);
				this.#loopBody(statement.body, exit, test);
				builder.jump(test, position);
				builder.seal(test);
				builder.switchTo(test);
				builder.branch(this.#expression(statement.test), body, exit, position);
				builder.seal(body);
				builder.seal(exit);
				builder.switchTo(exit);
				return;
			}
			case "ForStatement": {
				this.#scopes.push(new Map());
				const { init, test, update: step } = statement;
				const lets: Array<Binding> = [];
				if (
					init?.type === "VariableDeclaration" &&
					(init.kind === "let" || init.kind === "const")
				) {
					for (const declarator of init.declarations) {
						for (const name of boundNames(declarator.id)) {
							const binding = this.#declare(name, init.kind);
							if (init.kind === "let") lets.push(binding);
						}
					}
				}
				const repeated = this.#captureAhead([test, step]);
				const named = new Set<string>();
				closureNames(init, named);
				// CreatePerIterationEnvironment: after the initializer and before each
				// update, the loop's `let` bindings move to fresh copies, so a closure in the
				// head sees the copies of the iteration it was created in. Every write and
				// closure creation publishes to the current vector, so a new iteration's
				// vector starts empty.
				const copied = lets.filter(
					(binding) => repeated.has(binding) || named.has(binding.name),
				);
				let iteration: number | undefined;
				const nextIteration = () => {
					if (iteration !== undefined)
						builder.write(iteration, builder.emit(Op.Captures, position));
				};
				if (copied.length > 0) {
					iteration = builder.newVariable();
					for (const binding of copied) this.#iterationVectors.set(binding, iteration);
					nextIteration();
				}
				if (init?.type === "VariableDeclaration") this.#declaration(init);
				else if (init) this.#expression(init);
				nextIteration();
				const header = builder.newBlock();
				const body = builder.newBlock();
				const update = builder.newBlock();
				const exit = builder.newBlock();
				builder.jump(header, position);
				builder.switchTo(header);
				if (test) builder.branch(this.#expression(test), body, exit, position);
				else builder.jump(body, position);
				builder.seal(body);
				builder.switchTo(body);
				this.#loopBody(statement.body, exit, update);
				builder.jump(update, position);
				builder.seal(update);
				builder.switchTo(update);
				nextIteration();
				if (step) this.#expression(step);
				builder.jump(header, position);
				builder.seal(header);
				builder.seal(exit);
				builder.switchTo(exit);
				for (const binding of copied) this.#iterationVectors.delete(binding);
				this.#scopes.pop();
				return;
			}
			case "BreakStatement":
			case "ContinueStatement": {
				if (statement.label) {
					this.#reject(statement, `unsupported labeled ${statement.type}`);
					return;
				}
				const loop = this.#loops[this.#loops.length - 1];
				if (!loop) {
					this.#reject(statement, `unsupported ${statement.type} outside a loop`);
					return;
				}
				this.#jumpTo(
					{
						block:
							statement.type === "BreakStatement"
								? loop.breakTarget
								: loop.continueTarget,
						depth: loop.depth,
					},
					position,
				);
				return;
			}
			case "FunctionDeclaration":
				this.#reject(statement, "unsupported nested function declaration");
				return;
			default:
				this.#reject(statement, `unsupported statement ${statement.type}`);
		}
	}

	/** The body of `if` or a loop: a statement in its own block scope. */
	#nested(statement: ESTree.Statement): void {
		if (statement.type === "BlockStatement") this.#block(statement.body);
		else if (statement.type === "VariableDeclaration")
			this.#reject(statement, "unsupported lexical declaration as a single statement");
		else this.#statement(statement);
	}

	#loopBody(
		statement: ESTree.Statement,
		breakTarget: number,
		continueTarget: number,
	): void {
		this.#loops.push({ breakTarget, continueTarget, depth: this.#protections.length });
		this.#nested(statement);
		this.#loops.pop();
	}

	/**
	 * `try` with its catch clause, finally block or both. The finally block is
	 * lowered once: every way into it sets a completion code, and after the block
	 * completes normally a dispatch on that code resumes the return, throw, break or
	 * continue it interrupted, from the finally's own position, so further finally
	 * blocks on the way run in turn. An abrupt finally block never reaches the
	 * dispatch, so its own completion replaces the one it interrupted.
	 */
	#try(node: ESTree.TryStatement): void {
		const builder = this.builder;
		const position = node.start ?? 0;
		const { handler, finalizer } = node;
		const param = handler?.param ?? null;
		if (param !== null && param.type !== "Identifier") {
			this.#reject(param, `unsupported catch binding pattern ${param.type}`);
			return;
		}
		const cleanup: FinallyProtection | undefined = finalizer
			? {
					kind: "finally",
					landing: builder.newBlock(),
					entry: builder.newBlock(),
					completion: builder.newVariable(),
					value: builder.newVariable(),
					codes: new Set(),
					targets: [],
				}
			: undefined;
		const rescue: CatchProtection | undefined = handler
			? {
					kind: "catch",
					landing: builder.newBlock(),
					entry: builder.newBlock(),
					thrown: builder.newVariable(),
				}
			: undefined;
		const after = builder.newBlock();
		if (cleanup) this.#protections.push(cleanup);
		if (rescue) this.#protections.push(rescue);
		// The entry block takes operations placed at the function's start, so protected
		// code starts a block of its own.
		const body = builder.newBlock();
		builder.jump(body, position);
		builder.seal(body);
		builder.switchTo(body);
		builder.protect(this.#protections.at(-1)!.landing);
		this.#block(node.block.body);
		this.#leave(cleanup, after, position);
		if (handler && rescue) {
			this.#protections.pop();
			builder.protect(this.#protections.at(-1)?.landing);
			this.#land(rescue, position);
			builder.seal(rescue.entry);
			builder.switchTo(rescue.entry);
			this.#scopes.push(new Map());
			if (param !== null) {
				this.#declare(param.name, "let");
				this.#initialize(param.name, builder.read(rescue.thrown, position));
			}
			this.#block(handler.body.body);
			this.#scopes.pop();
			this.#leave(cleanup, after, position);
		}
		if (finalizer && cleanup) {
			this.#protections.pop();
			builder.protect(this.#protections.at(-1)?.landing);
			this.#land(cleanup, position);
			builder.seal(cleanup.entry);
			builder.switchTo(cleanup.entry);
			this.#block(finalizer.body);
			this.#dispatch(cleanup, after, position);
		}
		builder.seal(after);
		builder.switchTo(after);
	}

	/** Completes a protected block or catch clause normally. */
	#leave(cleanup: FinallyProtection | undefined, after: number, position: number): void {
		if (cleanup) this.#complete(cleanup, Completion.normal, undefined, position);
		else this.builder.jump(after, position);
	}

	/** Lowers a handler's landing, once every exceptional edge into it exists. */
	#land(protection: Protection, position: number): void {
		const builder = this.builder;
		builder.seal(protection.landing);
		if (!builder.entered(protection.landing)) return;
		builder.switchTo(protection.landing);
		this.#complete(
			protection,
			Completion.throw,
			builder.emit(Op.Exception, position),
			position,
		);
	}

	/** Enters a handler with a completion, from the current block. */
	#complete(
		protection: Protection,
		code: number,
		value: number | undefined,
		position: number,
	): void {
		const builder = this.builder;
		if (builder.terminated) return;
		if (protection.kind === "catch") {
			if (code !== Completion.throw || value === undefined)
				throw new Error(`${this.name}: a catch clause entered without an exception`);
			builder.write(protection.thrown, value);
		} else {
			builder.write(protection.completion, builder.number(code, position));
			if (value !== undefined) builder.write(protection.value, value);
			protection.codes.add(code);
		}
		builder.jump(protection.entry, position);
	}

	/** After a finally block that completed normally: resumes what entered it. */
	#dispatch(cleanup: FinallyProtection, after: number, position: number): void {
		const builder = this.builder;
		if (builder.terminated) return;
		const codes = [...cleanup.codes].sort((left, right) => left - right);
		const normal = codes[0] === Completion.normal;
		const arms = normal ? codes.slice(1) : codes;
		const completion = arms.length > 0 ? builder.read(cleanup.completion, position) : -1;
		arms.forEach((code, at) => {
			if (!normal && at === arms.length - 1) {
				this.#resume(cleanup, code, position);
				return;
			}
			const taken = builder.newBlock();
			const rest = builder.newBlock();
			const matches = builder.emit(
				Op.StrictEq,
				position,
				completion,
				builder.number(code, position),
			);
			builder.branch(matches, taken, rest, position);
			builder.seal(taken);
			builder.switchTo(taken);
			this.#resume(cleanup, code, position);
			builder.seal(rest);
			builder.switchTo(rest);
		});
		if (normal) builder.jump(after, position);
	}

	#resume(cleanup: FinallyProtection, code: number, position: number): void {
		const builder = this.builder;
		if (code === Completion.return)
			this.#return(builder.read(cleanup.value, position), position);
		else if (code === Completion.throw)
			this.#throw(builder.read(cleanup.value, position), position);
		else this.#jumpTo(cleanup.targets[code - Completion.jump]!, position);
	}

	/** `return value`, through every finally block on the way out. */
	#return(value: number, position: number): void {
		for (let at = this.#protections.length - 1; at >= 0; at--) {
			const protection = this.#protections[at]!;
			if (protection.kind === "finally") {
				this.#complete(protection, Completion.return, value, position);
				return;
			}
		}
		this.builder.emit(Op.Return, position, value);
	}

	/** `throw value`: to the innermost handler, or out of the function. */
	#throw(value: number, position: number): void {
		const protection = this.#protections.at(-1);
		if (protection) this.#complete(protection, Completion.throw, value, position);
		else this.builder.emit(Op.Throw, position, value);
	}

	/** A break or continue, through every finally block between it and its loop. */
	#jumpTo(target: JumpTarget, position: number): void {
		for (let at = this.#protections.length - 1; at >= target.depth; at--) {
			const protection = this.#protections[at]!;
			if (protection.kind !== "finally") continue;
			let index = protection.targets.findIndex((entry) => entry.block === target.block);
			if (index < 0) index = protection.targets.push(target) - 1;
			this.#complete(protection, Completion.jump + index, undefined, position);
			return;
		}
		this.builder.jump(target.block, position);
	}

	#declaration(statement: ESTree.VariableDeclaration): void {
		if (statement.kind !== "const" && statement.kind !== "let") {
			this.#reject(statement, `unsupported \`${statement.kind}\` declaration`);
			return;
		}
		for (const declarator of statement.declarations) {
			const { id: target, init } = declarator;
			if (target.type === "Identifier") {
				const value = init
					? this.#expression(init, target.name)
					: this.builder.emit(Op.Undefined, declarator.start ?? 0);
				this.#initialize(target.name, value);
			} else if (target.type === "ArrayPattern" && init) {
				const value = this.#expression(init);
				// V8 iterates at the token after `=`, a parenthesis included.
				const equals = tokenAt(this.#context.text, target.end ?? 0, "=", false);
				this.#destructure(
					target,
					value,
					tokenAt(this.#context.text, equals + 1, "", false),
				);
			} else {
				this.#reject(target, `unsupported binding pattern ${target.type}`);
			}
		}
	}

	#destructure(pattern: ESTree.ArrayPattern, value: number, at: number): void {
		const names: Array<{
			name: string;
			index: number;
			initializer: ESTree.Expression | undefined;
		}> = [];
		pattern.elements.forEach((element, index) => {
			if (element === null) return;
			const target = element.type === "AssignmentPattern" ? element.left : element;
			if (target.type !== "Identifier") {
				this.#reject(target, `unsupported destructuring element ${target.type}`);
				return;
			}
			const initializer =
				element.type === "AssignmentPattern" ? element.right : undefined;
			if (initializer && !this.#iterationBlind(initializer)) {
				this.#reject(
					initializer,
					"unsupported destructuring default: only number and boolean literals, bindings and arrow functions",
				);
				return;
			}
			names.push({ name: target.name, index, initializer });
		});
		const position = pattern.start ?? 0;
		const result = this.builder.emit(
			Op.Destructure,
			at,
			value,
			0,
			pattern.elements.length,
		);
		for (const { name, index, initializer } of names) {
			const element = this.builder.emit(Op.Element, position, result, index);
			this.#initialize(
				name,
				initializer ? this.#withDefault(element, initializer, name, position) : element,
			);
		}
	}

	/**
	 * Whether a destructuring default may run after the whole iteration. `Destructure`
	 * steps and closes the iterator before any default runs, where the specification
	 * runs each default between steps. That is unobservable when the default runs no
	 * code and reads nothing the iterator's code can change: the subset never lets
	 * other code assign a local, captured or module binding.
	 */
	#iterationBlind(node: ESTree.Expression): boolean {
		switch (node.type) {
			case "Literal":
			case "ArrowFunctionExpression":
				return true;
			case "UnaryExpression":
				return node.argument.type === "Literal";
			case "Identifier":
				return (
					node.name === "undefined" ||
					this.#lookup(node.name) !== undefined ||
					this.#outerBinding(node.name) !== undefined ||
					this.#context.scope.has(node.name)
				);
			default:
				return false;
		}
	}

	#initialize(name: string, value: number): void {
		const binding = this.#lookup(name);
		if (!binding) throw new Error(`${this.name}: \`${name}\` was not declared`);
		binding.initialized = true;
		this.#assign(binding, value);
	}

	#assign(binding: Binding, value: number): void {
		this.builder.write(binding.variable, value);
		if (binding.captured) this.#publish(binding, value);
	}

	#publish(binding: Binding, value: number, vector = this.#vectorOf(binding)): void {
		this.builder.emit(
			Op.CaptureStore,
			0,
			this.builder.binding(binding.key),
			value,
			vector,
		);
	}

	/** The capture vector holding `binding` here: its iteration's, or the family's. */
	#vectorOf(binding: Binding): number {
		const iteration = this.#iterationVectors.get(binding);
		return iteration === undefined
			? this.#familyVector()
			: this.builder.read(iteration, 0);
	}

	#familyVector(): number {
		this.#vector ??= this.builder.atEntry(Op.Captures, 0);
		return this.#vector;
	}

	/**
	 * Marks the bindings that closures in `nodes` may read as captured before the
	 * loop that evaluates `nodes` is lowered: the loop runs code lowered before such a
	 * closure again once the closure exists, so every write must publish. Any name a
	 * closure mentions counts, which may mark a binding no closure reads.
	 */
	#captureAhead(nodes: ReadonlyArray<ESTree.Node | null | undefined>): Set<Binding> {
		const names = new Set<string>();
		for (const node of nodes) closureNames(node, names);
		const captured = new Set<Binding>();
		for (const name of names) {
			const binding = this.#lookup(name);
			if (binding === undefined) continue;
			binding.captured = true;
			captured.add(binding);
		}
		return captured;
	}

	#expression(
		node: ESTree.Expression | ESTree.SpreadElement | ESTree.PrivateIdentifier,
		bindingName?: string,
	): number {
		const builder = this.builder;
		const position = node.start ?? 0;
		switch (node.type) {
			case "Literal":
				if (typeof node.value === "number") return builder.number(node.value, position);
				if (typeof node.value === "boolean")
					return builder.emit(Op.Boolean, position, node.value ? 1 : 0);
				return this.#reject(node, `unsupported ${literalKind(node)} literal`);
			case "Identifier":
				return this.#identifier(node);
			case "UnaryExpression": {
				const op = UNARY[node.operator];
				if (op === undefined)
					return this.#reject(node, `unsupported unary operator \`${node.operator}\``);
				// `typeof` of an unresolvable reference reads undefined instead of throwing.
				const operand =
					op === Op.TypeOf &&
					node.argument.type === "Identifier" &&
					this.#isGlobal(node.argument.name)
						? this.#global(node.argument, GlobalRead.typeof)
						: this.#expression(node.argument);
				return builder.emit(op, position, operand);
			}
			case "BinaryExpression": {
				const op = BINARY_OPERATORS[node.operator];
				if (op === undefined)
					return this.#reject(node, `unsupported binary operator \`${node.operator}\``);
				const left = this.#expression(node.left);
				const right = this.#expression(node.right);
				return builder.emit(op, this.#token(node.left.end, node.operator), left, right);
			}
			case "LogicalExpression": {
				if (node.operator === "??")
					return this.#reject(node, "unsupported operator `??`");
				const result = builder.newVariable();
				const left = this.#expression(node.left);
				builder.write(result, left);
				const right = builder.newBlock();
				const join = builder.newBlock();
				if (node.operator === "&&") builder.branch(left, right, join, position);
				else builder.branch(left, join, right, position);
				builder.seal(right);
				builder.switchTo(right);
				builder.write(result, this.#expression(node.right));
				builder.jump(join, position);
				builder.seal(join);
				builder.switchTo(join);
				return builder.read(result, position);
			}
			case "ConditionalExpression": {
				const result = builder.newVariable();
				const condition = this.#expression(node.test);
				const then = builder.newBlock();
				const otherwise = builder.newBlock();
				const join = builder.newBlock();
				builder.branch(condition, then, otherwise, position);
				builder.seal(then);
				builder.seal(otherwise);
				builder.switchTo(then);
				builder.write(result, this.#expression(node.consequent));
				builder.jump(join, position);
				builder.switchTo(otherwise);
				builder.write(result, this.#expression(node.alternate));
				builder.jump(join, position);
				builder.seal(join);
				builder.switchTo(join);
				return builder.read(result, position);
			}
			case "AssignmentExpression":
				return this.#assignment(node);
			case "UpdateExpression":
				return this.#update(node);
			case "CallExpression":
				return this.#call(node);
			case "MemberExpression": {
				const index = this.#processArgvIndex(node);
				if (index !== undefined) return builder.emit(Op.ProcessArgv, position, index);
				const member = this.#member(node);
				return member
					? this.#get(member, this.#positionOf(node))
					: builder.emit(Op.Undefined, position);
			}
			case "ObjectExpression":
				return this.#object(node);
			case "ThisExpression":
				return builder.emit(this.#receiver ? Op.This : Op.Undefined, position);
			case "ArrayExpression": {
				const values: Array<number> = [];
				for (const element of node.elements) {
					if (element === null || element.type === "SpreadElement")
						return this.#reject(
							element ?? node,
							"unsupported array hole or spread element",
						);
					values.push(this.#expression(element));
				}
				return builder.emit(
					Op.Array,
					position,
					0,
					builder.operandList(values),
					values.length,
				);
			}
			case "ArrowFunctionExpression":
				return this.#arrow(node, bindingName);
			default:
				return this.#reject(node, `unsupported expression ${node.type}`);
		}
	}

	#identifier(node: ESTree.Identifier): number {
		const builder = this.builder;
		const position = node.start ?? 0;
		const local = this.#lookup(node.name);
		if (local) {
			if (!local.initialized)
				return this.#reject(
					node,
					`unsupported read of \`${node.name}\` before its declaration`,
				);
			return builder.read(local.variable, position);
		}
		const outer = this.#outerBinding(node.name);
		if (outer) {
			if (!outer.initialized)
				return this.#reject(
					node,
					`unsupported capture of \`${node.name}\` before its declaration`,
				);
			this.captures.add(outer);
			return builder.emit(Op.CaptureRead, position, builder.binding(outer.key));
		}
		const binding = this.#context.scope.get(node.name);
		switch (binding?.kind) {
			case "import":
				// Reading an imported function as a value is rejected once facts say it is one.
				return builder.emit(
					Op.ConstantRead,
					position,
					builder.constantRef({ specifier: binding.specifier, name: binding.imported }),
				);
			case "constant":
				if (!binding.early) {
					return this.#reject(
						node,
						`unsupported read of \`${node.name}\` in a function: the module body may call it before \`${node.name}\` is initialized`,
					);
				}
				return builder.emit(
					Op.ConstantRead,
					position,
					builder.constantRef({ specifier: null, name: node.name }),
				);
			case "module-lexical":
				return this.#reject(
					node,
					`unsupported read of module binding \`${node.name}\` in a function`,
				);
			case "function":
				return this.#reject(
					node,
					`unsupported use of function \`${node.name}\` as a value`,
				);
			default:
				return this.#global(node, GlobalRead.strict);
		}
	}

	/** A free identifier: a property of the global object. */
	#global(node: ESTree.Identifier, mode: number): number {
		const position = node.start ?? 0;
		if (Object.hasOwn(IMMUTABLE_GLOBALS, node.name)) {
			const value = IMMUTABLE_GLOBALS[node.name];
			return value === undefined
				? this.builder.emit(Op.Undefined, position)
				: this.builder.number(value, position);
		}
		return this.builder.emit(
			Op.Global,
			position,
			this.builder.propertyName(node.name),
			mode,
		);
	}

	/**
	 * Assigns a free identifier, which strict code may do only while the global
	 * object has the property.
	 */
	#assignGlobal(node: ESTree.Identifier, value: number, position: number): void {
		this.builder.emit(
			Op.SetGlobal,
			position,
			this.builder.propertyName(node.name),
			0,
			value,
		);
	}

	#assignment(node: ESTree.AssignmentExpression): number {
		const position = node.start ?? 0;
		if (node.left.type === "MemberExpression")
			return this.#memberAssignment(node, node.left);
		if (node.left.type !== "Identifier")
			return this.#reject(node.left, `unsupported assignment target ${node.left.type}`);
		const op = node.operator === "=" ? undefined : COMPOUND[node.operator];
		if (node.operator !== "=" && op === undefined)
			return this.#reject(node, `unsupported assignment operator \`${node.operator}\``);
		if (this.#isGlobal(node.left.name)) {
			if (!this.#globalAssignable(node.left))
				return this.builder.emit(Op.Undefined, position);
			// The reference is resolved once, at the store: the right side runs before the
			// global object is asked whether it has the name.
			const value =
				op === undefined
					? this.#expression(node.right, node.left.name)
					: this.builder.emit(
							op,
							position,
							this.#global(node.left, GlobalRead.strict),
							this.#expression(node.right),
						);
			this.#assignGlobal(node.left, value, position);
			return value;
		}
		const binding = this.#assignable(node.left);
		if (!binding) return this.builder.emit(Op.Undefined, position);
		let value: number;
		if (op === undefined) value = this.#expression(node.right, node.left.name);
		else {
			const current = this.builder.read(binding.variable, position);
			value = this.builder.emit(op, position, current, this.#expression(node.right));
		}
		this.#assign(binding, value);
		return value;
	}

	/** Whether a free identifier may be assigned; rejects it otherwise. */
	#globalAssignable(node: ESTree.Identifier): boolean {
		if (!LOWERED_GLOBALS.has(node.name)) return true;
		this.#reject(
			node,
			`unsupported assignment to global \`${node.name}\`, whose uses compile to dedicated operations`,
		);
		return false;
	}

	#update(node: ESTree.UpdateExpression): number {
		const position = node.start ?? 0;
		if (node.argument.type === "MemberExpression")
			return this.#memberUpdate(node, node.argument);
		if (node.argument.type !== "Identifier")
			return this.#reject(
				node.argument,
				`unsupported update target ${node.argument.type}`,
			);
		const global = this.#isGlobal(node.argument.name);
		if (global && !this.#globalAssignable(node.argument))
			return this.builder.emit(Op.Undefined, position);
		const binding = global ? undefined : this.#assignable(node.argument);
		if (!global && !binding) return this.builder.emit(Op.Undefined, position);
		const current = binding
			? this.builder.read(binding.variable, position)
			: this.#global(node.argument, GlobalRead.strict);
		// TODO: `x++` applies ToNumeric, which keeps a BigInt; ToNumber throws for one instead.
		const old = this.builder.emit(Op.ToNumber, position, current);
		const value = this.builder.emit(
			node.operator === "++" ? Op.Add : Op.Sub,
			position,
			old,
			this.builder.number(1, position),
		);
		if (binding) this.#assign(binding, value);
		else this.#assignGlobal(node.argument, value, position);
		return node.prefix ? value : old;
	}

	#assignable(node: ESTree.Identifier): Binding | undefined {
		const binding = this.#lookup(node.name);
		if (!binding) {
			this.#reject(
				node,
				this.#outerBinding(node.name)
					? `unsupported assignment to captured binding \`${node.name}\``
					: `unsupported assignment to module binding \`${node.name}\``,
			);
			return undefined;
		}
		if (binding.kind === "const") {
			this.#reject(node, `unsupported assignment to constant \`${node.name}\``);
			return undefined;
		}
		if (!binding.initialized) {
			this.#reject(
				node,
				`unsupported assignment to \`${node.name}\` before its declaration`,
			);
			return undefined;
		}
		return binding;
	}

	/** `name` is the name NamedEvaluation gives the arrow, if any. */
	#arrow(node: ESTree.ArrowFunctionExpression, name: string | undefined): number {
		if (node.async) return this.#reject(node, "unsupported async arrow function");
		return this.#closure(node, name ?? `<arrow ${++this.#arrows}>`, name ?? "", false);
	}

	/** A method, getter or setter of an object literal: a closure whose `this` is its receiver. */
	#method(node: ESTree.FunctionExpression, name: string): number {
		if (node.async || node.generator)
			return this.#reject(
				node,
				`unsupported ${node.async ? "async" : "generator"} method`,
			);
		return this.#closure(node, `<${name}>`, name, true);
	}

	/** `label` names the family; `functionName` is the function object's `name`. */
	#closure(
		node: ESTree.ArrowFunctionExpression | ESTree.FunctionExpression,
		label: string,
		functionName: string,
		receiver: boolean,
	): number {
		if (this.kind === "closure")
			return this.#reject(node, "unsupported closure inside a closure");
		// Only a `for` head gets per-iteration capture vectors; a closure in a loop body
		// would need them for the body's own bindings too.
		if (this.#loops.length > 0)
			return this.#reject(node, "unsupported closure inside a loop");
		const base = `${this.name}/${label}`;
		let name = base;
		for (let suffix = 2; this.closures.includes(name); suffix++)
			name = `${base}#${suffix}`;
		this.closures.push(name);
		const child = new FamilyLowering(
			this.#context,
			{
				name,
				kind: "closure",
				params: node.params.length,
				functionName,
				functionLength: expectedArgumentCount(node.params),
			},
			this,
			receiver,
		);
		child.#lowerClosure(node);
		const position = node.start ?? 0;
		// A closure over a binding its loop copies per iteration takes that iteration's
		// vector. Each of its other bindings then needs a copy there too, which only
		// stays current for a binding that never changes.
		const copied = [...child.captures].find((binding) =>
			this.#iterationVectors.has(binding),
		);
		const changing =
			copied &&
			[...child.captures].find(
				(binding) => !this.#iterationVectors.has(binding) && binding.kind !== "const",
			);
		if (copied && changing)
			return this.#reject(
				node,
				`unsupported closure in a loop head over both \`${copied.name}\`, which each iteration copies, and \`${changing.name}\`, which is not a \`const\``,
			);
		const vector = copied ? this.#vectorOf(copied) : this.#familyVector();
		// From here on the vector holds each captured binding's current value.
		for (const binding of child.captures) {
			binding.captured = true;
			this.#publish(binding, this.builder.read(binding.variable, position), vector);
		}
		return this.builder.emit(Op.Closure, position, this.builder.closure(name), vector);
	}

	#call(node: ESTree.CallExpression): number {
		const builder = this.builder;
		const position = this.#positionOf(node);
		if (node.optional) return this.#reject(node, "unsupported optional call");
		const spread = node.arguments.find((argument) => argument.type === "SpreadElement");
		if (spread) return this.#reject(spread, "unsupported spread argument");
		const { callee } = node;
		const argumentsOf = () =>
			node.arguments.map((argument) => this.#expression(argument));
		const call = (op: OpCode, a: number) => {
			const values = argumentsOf();
			return builder.emit(op, position, a, builder.operandList(values), values.length);
		};
		if (
			callee.type === "Identifier" &&
			!this.#lookup(callee.name) &&
			!this.#outerBinding(callee.name)
		) {
			const binding = this.#context.scope.get(callee.name);
			if (binding?.kind === "import") {
				return call(
					Op.Call,
					builder.callee({
						kind: "import",
						specifier: binding.specifier,
						imported: binding.imported,
					}),
				);
			}
			if (binding?.kind === "function")
				return call(Op.Call, builder.callee({ kind: "local", family: binding.family }));
			if (binding?.kind === "constant")
				return this.#reject(callee, `unsupported call of constant \`${callee.name}\``);
			if (binding === undefined && callee.name === "Number") {
				const [first] = argumentsOf();
				return first === undefined
					? builder.number(0, position)
					: builder.emit(Op.ToNumber, position, first);
			}
		}
		if (
			callee.type === "MemberExpression" &&
			!callee.computed &&
			!callee.optional &&
			callee.object.type === "Identifier" &&
			callee.object.name === "console" &&
			this.#isGlobal("console") &&
			callee.property.type === "Identifier" &&
			callee.property.name === "log"
		) {
			return call(Op.ConsoleLog, 0);
		}
		if (
			callee.type === "MemberExpression" &&
			this.#processArgvIndex(callee) === undefined
		) {
			// The callee is read from its object before the arguments are evaluated, and
			// the object is the receiver.
			const member = this.#member(callee);
			if (!member) return builder.emit(Op.Undefined, position);
			const method = this.#get(member, this.#positionOf(callee));
			const values = argumentsOf();
			return builder.emit(
				Op.CallMethod,
				position,
				method,
				builder.operandList([member.object, ...values]),
				values.length + 1,
			);
		}
		if (callee.type === "Identifier" || callee.type === "CallExpression")
			return call(Op.CallValue, this.#expression(callee));
		return this.#reject(
			callee,
			"unsupported call target: only declared functions, function values, methods, `Number` and `console.log`",
		);
	}

	/** Evaluates a member expression's object, then its computed key. */
	#member(node: ESTree.MemberExpression): Member | undefined {
		if (node.optional) {
			this.#reject(node, "unsupported optional chaining");
			return undefined;
		}
		if (node.object.type === "Super") {
			this.#reject(node.object, "unsupported `super` property");
			return undefined;
		}
		const { property } = node;
		if (property.type === "PrivateIdentifier") {
			this.#reject(property, "unsupported private name");
			return undefined;
		}
		const object = this.#expression(node.object);
		if (node.computed)
			return { kind: "element", object, key: this.#expression(property) };
		const { name } = property as ESTree.Identifier;
		if (name === "__proto__") {
			this.#reject(property, "unsupported `__proto__` accessor");
			return undefined;
		}
		return { kind: "named", object, name: this.builder.propertyName(name) };
	}

	#get(member: Member, position: number): number {
		return member.kind === "named"
			? this.builder.emit(Op.GetNamed, position, member.object, member.name)
			: this.builder.emit(Op.GetElement, position, member.object, member.key);
	}

	#set(member: Member, value: number, position: number): void {
		if (member.kind === "named")
			this.builder.emit(Op.SetNamed, position, member.object, member.name, value);
		else this.builder.emit(Op.SetElement, position, member.object, member.key, value);
	}

	/**
	 * A read-modify-write converts a computed key once, after the object passed the
	 * null check, as GetValue does; the read and the write then share the key.
	 */
	#readModifyWrite(member: Member, position: number): Member {
		if (member.kind === "named") return member;
		const key = this.builder.emit(Op.PropertyKey, position, member.object, member.key);
		return { ...member, key };
	}

	#memberAssignment(
		node: ESTree.AssignmentExpression,
		target: ESTree.MemberExpression,
	): number {
		const position = node.start ?? 0;
		let op: OpCode | undefined;
		if (node.operator !== "=") {
			op = COMPOUND[node.operator];
			if (op === undefined)
				return this.#reject(node, `unsupported assignment operator \`${node.operator}\``);
		}
		let member = this.#member(target);
		if (!member) return this.builder.emit(Op.Undefined, position);
		let value: number;
		if (op === undefined) value = this.#expression(node.right);
		else {
			const read = this.#readPosition(target);
			member = this.#readModifyWrite(member, read);
			const current = this.#get(member, read);
			value = this.builder.emit(op, read, current, this.#expression(node.right));
		}
		this.#set(member, value, this.#token(target.end, node.operator));
		return value;
	}

	#memberUpdate(node: ESTree.UpdateExpression, target: ESTree.MemberExpression): number {
		const position = node.start ?? 0;
		const read = this.#member(target);
		if (!read) return this.builder.emit(Op.Undefined, position);
		// V8 reads a prefix update of a named property at the operator, every other
		// update where it reads a compound assignment's target.
		const at = node.prefix && !target.computed ? position : this.#readPosition(target);
		const member = this.#readModifyWrite(read, at);
		const old = this.builder.emit(Op.ToNumber, at, this.#get(member, at));
		const value = this.builder.emit(
			node.operator === "++" ? Op.Add : Op.Sub,
			at,
			old,
			this.builder.number(1, at),
		);
		const write = !node.prefix
			? this.#token(target.end, node.operator)
			: target.computed
				? this.#token(target.property.end, "]")
				: (target.property.start ?? 0);
		this.#set(member, value, write);
		return node.prefix ? value : old;
	}

	/**
	 * Where V8 places an expression's evaluation in a stack trace: a property access
	 * at its name or its `[`, a call at its callee's name or its `(`, anything else
	 * at its start.
	 */
	#positionOf(node: ESTree.Expression | ESTree.Super): number {
		switch (node.type) {
			case "MemberExpression":
				return node.computed
					? this.#token(node.object.end, "[")
					: (node.property.start ?? 0);
			case "CallExpression": {
				const { callee } = node;
				if (callee.type === "Identifier") return callee.start ?? 0;
				if (callee.type === "MemberExpression" && !callee.computed)
					return callee.property.start ?? 0;
				return this.#token(callee.end, "(");
			}
			default:
				return node.start ?? 0;
		}
	}

	/** Where V8 reads the target of a compound assignment or update: its key or object. */
	#readPosition(target: ESTree.MemberExpression): number {
		return target.computed
			? this.#positionOf(target.property as ESTree.Expression)
			: this.#positionOf(target.object);
	}

	/** The offset of `token`, the next token at or after `from` past closing parentheses. */
	#token(from: number | undefined, token: string): number {
		return tokenAt(this.#context.text, from ?? 0, token, true);
	}

	/**
	 * An object literal. Its values are evaluated first and the object is built in
	 * one step afterwards, which nothing can observe: no value expression can reach
	 * the object before the literal completes.
	 */
	#object(node: ESTree.ObjectExpression): number {
		const builder = this.builder;
		const position = node.start ?? 0;
		const properties: Array<LiteralProperty> = [];
		const values: Array<number> = [];
		for (const property of node.properties) {
			if (property.type !== "Property")
				return this.#reject(
					property,
					`unsupported ${property.type} in an object literal`,
				);
			if (property.computed)
				return this.#reject(property.key, "unsupported computed property name");
			const name = this.#propertyName(property.key);
			if (name === undefined) return builder.emit(Op.Undefined, position);
			const { value } = property;
			if (property.kind === "get" || property.kind === "set" || property.method) {
				if (name === "__proto__")
					return this.#reject(property.key, "unsupported `__proto__` method or accessor");
				const kind =
					property.kind === "get"
						? "getter"
						: property.kind === "set"
							? "setter"
							: "data";
				values.push(
					this.#method(
						value as ESTree.FunctionExpression,
						property.kind === "init" ? name : `${property.kind} ${name}`,
					),
				);
				properties.push({ kind, name });
				continue;
			}
			if (
				value.type === "AssignmentPattern" ||
				value.type === "ArrayPattern" ||
				value.type === "ObjectPattern" ||
				value.type === "RestElement"
			)
				return this.#reject(value, `unsupported ${value.type} in an object literal`);
			if (name === "__proto__") {
				// Only the non-shorthand form sets the prototype; the shorthand defines a property.
				if (property.shorthand)
					return this.#reject(property, "unsupported shorthand `__proto__` property");
				values.push(this.#expression(value));
				properties.push({ kind: "prototype", name: "" });
				continue;
			}
			values.push(this.#expression(value, name));
			properties.push({ kind: "data", name });
		}
		return builder.emit(
			Op.Object,
			position,
			builder.literal(properties),
			builder.operandList(values),
			values.length,
		);
	}

	/**
	 * A static property name. Array-index names are rejected: the runtime stores
	 * them as index keys, which a name row does not describe. A name row holds UTF-8,
	 * which cannot carry a lone surrogate.
	 */
	#propertyName(key: ESTree.Expression | ESTree.PrivateIdentifier): string | undefined {
		let name: string;
		if (key.type === "Identifier") name = key.name;
		else if (key.type === "Literal" && typeof key.value === "string") name = key.value;
		else if (key.type === "Literal" && typeof key.value === "number")
			name = String(key.value);
		else {
			this.#reject(key, `unsupported property key ${key.type}`);
			return undefined;
		}
		const index = Number(name);
		if (
			String(index) === name &&
			Number.isInteger(index) &&
			index >= 0 &&
			index < 2 ** 32 - 1
		) {
			this.#reject(key, `unsupported array-index key \`${name}\` in an object literal`);
			return undefined;
		}
		if (!name.isWellFormed()) {
			this.#reject(key, "unsupported property key with a lone surrogate");
			return undefined;
		}
		return name;
	}

	#processArgvIndex(node: ESTree.MemberExpression): number | undefined {
		const { object, property } = node;
		if (!node.computed || node.optional || property.type !== "Literal") return undefined;
		const index = property.value;
		if (
			typeof index !== "number" ||
			!Number.isInteger(index) ||
			index < 0 ||
			index > 0x7fff_ffff
		)
			return undefined;
		const isArgv =
			object.type === "MemberExpression" &&
			!object.computed &&
			!object.optional &&
			object.object.type === "Identifier" &&
			object.object.name === "process" &&
			this.#isGlobal("process") &&
			object.property.type === "Identifier" &&
			object.property.name === "argv";
		return isArgv ? index : undefined;
	}
}

function boundNames(pattern: ESTree.BindingPattern | ESTree.Pattern): Array<string> {
	if (pattern.type === "Identifier") return [pattern.name];
	if (pattern.type === "AssignmentPattern") return boundNames(pattern.left);
	if (pattern.type === "ArrayPattern")
		return pattern.elements.flatMap((element) => (element ? boundNames(element) : []));
	return [];
}

/** ExpectedArgumentCount: a function's `length`, the parameters before the first default. */
function expectedArgumentCount(params: ReadonlyArray<ESTree.Parameter>): number {
	const first = params.findIndex(
		(param) => param.type === "AssignmentPattern" || param.type === "RestElement",
	);
	return first === -1 ? params.length : first;
}

function literalKind(node: ESTree.Literal): string {
	if (node.value === null) return "null";
	if (node.value instanceof RegExp) return "regular expression";
	return typeof node.value;
}

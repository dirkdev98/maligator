import { isParseError, parseModule } from "meriyah";
import type { ESTree } from "meriyah";
import { CompileError } from "./diagnostics.ts";
import type { Diagnostic } from "./diagnostics.ts";
import { familySymbol, MODULE_BODY, resolveSpecifier } from "./graph.ts";
import type { ExportInterface, ModuleRole } from "./graph.ts";
import { IrBuilder, Op } from "./ir.ts";
import type { CalleeRef, FamilyIr } from "./ir.ts";

/**
 * Parses one module and lowers every function family it declares. The accepted
 * subset is deliberately small: named relative imports, exported or private
 * function declarations, `const`/`let` without reassignment, number literals,
 * `+`, `*`, direct calls, `Number(x)`, `process.argv[k]` and `console.log`.
 * Anything else is rejected with a diagnostic naming the construct and its location,
 * never silently compiled into something else.
 */

export interface ImportRecord {
	readonly specifier: string;
	readonly line: number;
	readonly column: number;
	readonly names: ReadonlyArray<string>;
}

export interface FamilySummary {
	readonly name: string;
	readonly symbol: string;
	readonly exported: boolean;
	readonly params: number;
	/** Import bindings this family calls; their interfaces are the facts it consumes. */
	readonly consumes: ReadonlyArray<{
		readonly specifier: string;
		readonly imported: string;
	}>;
	readonly localCalls: ReadonlyArray<string>;
	readonly helpers: ReadonlyArray<string>;
	readonly operations: number;
}

export interface ModuleOutline {
	readonly id: string;
	readonly role: ModuleRole;
	readonly imports: ReadonlyArray<ImportRecord>;
	readonly exports: ReadonlyArray<{
		readonly name: string;
		readonly interface: ExportInterface;
	}>;
	readonly families: ReadonlyArray<FamilySummary>;
}

export interface AnalyzedModule {
	readonly outline: ModuleOutline;
	readonly families: ReadonlyMap<string, FamilyIr>;
	readonly text: string;
}

/** The runtime helper each operation may call; see the runtime pack contract. */
export const HELPERS = {
	add: "_mal_poc_add",
	mul: "_mal_poc_mul",
	toNumber: "_mal_poc_to_number",
	processArgv: "_mal_poc_process_argv",
	consoleLog: "_mal_poc_console_log",
	exceptionPending: "_mal_poc_exception_pending",
} as const;

type ModuleBinding =
	| { readonly kind: "import"; readonly specifier: string; readonly imported: string }
	| { readonly kind: "function"; readonly family: string }
	| { readonly kind: "module-lexical" };

type LocalBinding =
	| { readonly kind: "value"; readonly value: number }
	| { readonly kind: "tdz" };

const GLOBALS = new Set(["Number", "process", "console", "undefined"]);

export function analyzeModule(
	id: string,
	role: ModuleRole,
	text: string,
): AnalyzedModule {
	const diagnostics: Array<Diagnostic> = [];
	const at = (node: ESTree._Node, message: string): Diagnostic => ({
		file: id,
		line: node.loc?.start.line ?? 0,
		column: (node.loc?.start.column ?? 0) + 1,
		message,
	});
	const reject = (node: ESTree._Node, message: string): void => {
		diagnostics.push(at(node, message));
	};

	let program: ESTree.Program;
	try {
		program = parseModule(text, { loc: true, ranges: true });
	} catch (error) {
		if (isParseError(error)) {
			throw new CompileError([
				{
					file: id,
					line: error.loc.start.line,
					column: error.loc.start.column + 1,
					message: `syntax error: ${error.description}`,
				},
			]);
		}
		throw error;
	}

	const imports: Array<ImportRecord> = [];
	const moduleScope = new Map<string, ModuleBinding>();
	const functions: Array<{ node: ESTree.FunctionDeclaration; exported: boolean }> = [];
	const bodyStatements: Array<ESTree.Statement> = [];

	for (const statement of program.body) {
		switch (statement.type) {
			case "ImportDeclaration":
				collectImport(statement);
				break;
			case "ExportNamedDeclaration":
				if (
					statement.declaration?.type === "FunctionDeclaration" &&
					statement.source === null
				) {
					collectFunction(statement.declaration, true);
				} else {
					reject(
						statement,
						"unsupported export form: only `export function` declarations",
					);
				}
				break;
			case "FunctionDeclaration":
				collectFunction(statement, false);
				break;
			case "ExportDefaultDeclaration":
			case "ExportAllDeclaration":
				reject(statement, `unsupported ${statement.type}`);
				break;
			default:
				if (role === "dependency") {
					reject(
						statement,
						`unsupported top-level ${statement.type} in a dependency module: only imports and function declarations`,
					);
				} else {
					bodyStatements.push(statement);
					if (statement.type === "VariableDeclaration") {
						for (const declarator of statement.declarations) {
							if (declarator.id.type === "Identifier") {
								moduleScope.set(declarator.id.name, { kind: "module-lexical" });
							}
						}
					}
				}
		}
	}
	if (diagnostics.length > 0) throw new CompileError(diagnostics);

	const lowered = new Map<string, FamilyIr>();
	const summaries: Array<FamilySummary> = [];
	const exports: Array<{ name: string; interface: ExportInterface }> = [];

	if (role === "entry") {
		const builder = new IrBuilder(MODULE_BODY, 0);
		lowerBody(builder, new Map(), bodyStatements, true);
		finish(builder, false);
	}
	for (const { node, exported } of functions) {
		const name = node.id!.name;
		const builder = new IrBuilder(name, node.params.length);
		const scope = new Map<string, LocalBinding>();
		node.params.forEach((param, index) => {
			const value = builder.emit(Op.Param, param.start ?? 0, index);
			if (param.type === "Identifier") scope.set(param.name, { kind: "value", value });
		});
		lowerBody(builder, scope, node.body?.body ?? [], false);
		finish(builder, exported);
		if (exported) {
			exports.push({
				name,
				interface: { kind: "function", symbol: familySymbol(id, role, name) },
			});
		}
	}
	if (diagnostics.length > 0) throw new CompileError(diagnostics);

	return {
		outline: { id, role, imports, exports, families: summaries },
		families: lowered,
		text,
	};

	function collectImport(statement: ESTree.ImportDeclaration): void {
		const specifier = String(statement.source.value);
		if (resolveSpecifier(id, specifier) === undefined) {
			reject(
				statement.source,
				`unsupported import specifier ${JSON.stringify(specifier)}: only relative .js or .mjs paths`,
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
			moduleScope.set(clause.local.name, {
				kind: "import",
				specifier,
				imported: clause.imported.name,
			});
		}
		const existing = imports.findIndex((record) => record.specifier === specifier);
		const record: ImportRecord = {
			specifier,
			line: statement.loc?.start.line ?? 0,
			column: (statement.loc?.start.column ?? 0) + 1,
			names: existing === -1 ? names : [...imports[existing]!.names, ...names],
		};
		if (existing === -1) imports.push(record);
		else imports[existing] = record;
	}

	function collectFunction(node: ESTree.FunctionDeclaration, exported: boolean): void {
		if (node.async || node.generator) {
			reject(node, `unsupported ${node.async ? "async" : "generator"} function`);
			return;
		}
		for (const param of node.params) {
			if (param.type !== "Identifier")
				reject(param, `unsupported parameter form ${param.type}`);
		}
		functions.push({ node, exported });
		moduleScope.set(node.id!.name, { kind: "function", family: node.id!.name });
	}

	function finish(builder: IrBuilder, exported: boolean): void {
		if (!builder.terminated) {
			builder.emit(Op.Return, 0, builder.emit(Op.Undefined, 0));
		}
		const ir = builder.seal();
		lowered.set(ir.name, ir);
		summaries.push(summarize(ir, exported));
	}

	function summarize(ir: FamilyIr, exported: boolean): FamilySummary {
		const helpers = new Set<string>();
		for (let index = 0; index < ir.length; index++) {
			for (const helper of helpersOf(ir.op[index]!)) helpers.add(helper);
		}
		const consumes: Array<{ specifier: string; imported: string }> = [];
		const localCalls: Array<string> = [];
		for (const callee of ir.callees) {
			if (callee.kind === "import") {
				consumes.push({ specifier: callee.specifier, imported: callee.imported });
			} else localCalls.push(callee.family);
		}
		return {
			name: ir.name,
			symbol: familySymbol(id, role, ir.name),
			exported,
			params: ir.params,
			consumes,
			localCalls,
			helpers: [...helpers].sort(),
			operations: ir.length,
		};
	}

	function lowerBody(
		builder: IrBuilder,
		scope: Map<string, LocalBinding>,
		statements: ReadonlyArray<ESTree.Statement>,
		isModuleBody: boolean,
	): void {
		// Lexical declarations are visible, but uninitialized, from the start of the block.
		for (const statement of statements) {
			if (statement.type !== "VariableDeclaration") continue;
			for (const declarator of statement.declarations) {
				if (declarator.id.type === "Identifier")
					scope.set(declarator.id.name, { kind: "tdz" });
			}
		}
		for (const statement of statements) {
			if (builder.terminated) {
				reject(statement, "unsupported unreachable statement after return");
				return;
			}
			lowerStatement(statement);
		}

		function lowerStatement(statement: ESTree.Statement): void {
			switch (statement.type) {
				case "EmptyStatement":
					return;
				case "ExpressionStatement":
					expression(statement.expression);
					return;
				case "ReturnStatement": {
					const value = statement.argument
						? expression(statement.argument)
						: builder.emit(Op.Undefined, statement.start ?? 0);
					builder.emit(Op.Return, statement.start ?? 0, value);
					return;
				}
				case "VariableDeclaration": {
					if (statement.kind !== "const" && statement.kind !== "let") {
						reject(statement, `unsupported \`${statement.kind}\` declaration`);
						return;
					}
					for (const declarator of statement.declarations) {
						if (declarator.id.type !== "Identifier") {
							reject(declarator.id, `unsupported binding pattern ${declarator.id.type}`);
							continue;
						}
						const value = declarator.init
							? expression(declarator.init)
							: builder.emit(Op.Undefined, declarator.start ?? 0);
						scope.set(declarator.id.name, { kind: "value", value });
					}
					return;
				}
				default:
					reject(statement, `unsupported statement ${statement.type}`);
			}
		}

		function expression(
			node: ESTree.Expression | ESTree.SpreadElement | ESTree.Super,
		): number {
			const position = node.start ?? 0;
			switch (node.type) {
				case "Literal":
					if (typeof node.value === "number") return builder.number(node.value, position);
					reject(node, `unsupported ${literalKind(node)} literal`);
					return poison();
				case "UnaryExpression":
					if (
						node.operator === "-" &&
						node.argument.type === "Literal" &&
						typeof node.argument.value === "number"
					) {
						return builder.number(-node.argument.value, position);
					}
					reject(node, `unsupported unary operator \`${node.operator}\``);
					return poison();
				case "Identifier":
					return identifier(node);
				case "BinaryExpression": {
					if (node.operator !== "+" && node.operator !== "*") {
						reject(node, `unsupported binary operator \`${node.operator}\``);
						return poison();
					}
					if (node.left.type === "PrivateIdentifier") {
						reject(node.left, "unsupported private name");
						return poison();
					}
					const left = expression(node.left);
					const right = expression(node.right);
					return builder.emit(
						node.operator === "+" ? Op.Add : Op.Mul,
						position,
						left,
						right,
					);
				}
				case "CallExpression":
					return call(node);
				case "MemberExpression": {
					const index = processArgvIndex(node);
					if (index !== undefined) return builder.emit(Op.ProcessArgv, position, index);
					reject(node, "unsupported member expression: only `process.argv[<integer>]`");
					return poison();
				}
				default:
					reject(node, `unsupported expression ${node.type}`);
					return poison();
			}
		}

		function identifier(node: ESTree.Identifier): number {
			const local = scope.get(node.name);
			if (local?.kind === "value") return local.value;
			if (local?.kind === "tdz") {
				reject(node, `unsupported read of \`${node.name}\` before its declaration`);
				return poison();
			}
			const binding = moduleScope.get(node.name);
			if (binding?.kind === "module-lexical" && !isModuleBody) {
				reject(
					node,
					`unsupported capture of module binding \`${node.name}\` in a function`,
				);
				return poison();
			}
			if (binding?.kind === "import" || binding?.kind === "function") {
				reject(node, `unsupported use of function \`${node.name}\` as a value`);
				return poison();
			}
			if (binding === undefined && node.name === "undefined") {
				return builder.emit(Op.Undefined, node.start ?? 0);
			}
			reject(
				node,
				GLOBALS.has(node.name)
					? `unsupported use of global \`${node.name}\` as a value`
					: `unsupported reference to unknown binding \`${node.name}\``,
			);
			return poison();
		}

		function call(node: ESTree.CallExpression): number {
			const position = node.start ?? 0;
			if (node.optional) {
				reject(node, "unsupported optional call");
				return poison();
			}
			const spread = node.arguments.find((argument) => argument.type === "SpreadElement");
			if (spread) {
				reject(spread, "unsupported spread argument");
				return poison();
			}
			const { callee } = node;
			if (callee.type === "Identifier" && !scope.has(callee.name)) {
				const binding = moduleScope.get(callee.name);
				let ref: CalleeRef | undefined;
				if (binding?.kind === "import") {
					ref = {
						kind: "import",
						specifier: binding.specifier,
						imported: binding.imported,
					};
				} else if (binding?.kind === "function") {
					ref = { kind: "local", family: binding.family };
				}
				if (ref) {
					const args = node.arguments.map((argument) => expression(argument));
					return builder.emit(
						Op.Call,
						position,
						builder.callee(ref),
						builder.operandList(args),
						args.length,
					);
				}
				if (binding === undefined && callee.name === "Number") {
					const [first] = node.arguments.map((argument) => expression(argument));
					return first === undefined
						? builder.number(0, position)
						: builder.emit(Op.ToNumber, position, first);
				}
			}
			if (
				callee.type === "MemberExpression" &&
				!callee.computed &&
				!callee.optional &&
				isGlobal(callee.object, "console") &&
				callee.property.type === "Identifier" &&
				callee.property.name === "log"
			) {
				const args = node.arguments.map((argument) => expression(argument));
				return builder.emit(
					Op.ConsoleLog,
					position,
					0,
					builder.operandList(args),
					args.length,
				);
			}
			reject(
				callee,
				"unsupported call target: only declared functions, `Number` and `console.log`",
			);
			return poison();
		}

		function processArgvIndex(node: ESTree.MemberExpression): number | undefined {
			const { object, property } = node;
			if (!node.computed || node.optional || property.type !== "Literal")
				return undefined;
			if (typeof property.value !== "number" || !Number.isInteger(property.value))
				return undefined;
			if (property.value < 0 || property.value > 0x7fff_ffff) return undefined;
			if (
				object.type !== "MemberExpression" ||
				object.computed ||
				object.optional ||
				!isGlobal(object.object, "process") ||
				object.property.type !== "Identifier" ||
				object.property.name !== "argv"
			) {
				return undefined;
			}
			return property.value;
		}

		function isGlobal(node: ESTree.Expression | ESTree.Super, name: string): boolean {
			return (
				node.type === "Identifier" &&
				node.name === name &&
				!scope.has(name) &&
				!moduleScope.has(name)
			);
		}

		// Keeps lowering going after a rejected construct so one pass reports every
		// diagnostic; the module is rejected before any of this code is emitted.
		function poison(): number {
			return builder.terminated ? 0 : builder.emit(Op.Undefined, 0);
		}
	}
}

function literalKind(node: ESTree.Literal): string {
	if (node.value === null) return "null";
	if (node.value instanceof RegExp) return "regular expression";
	return typeof node.value;
}

function helpersOf(op: number): ReadonlyArray<string> {
	switch (op) {
		case Op.Add:
			return [HELPERS.add, HELPERS.exceptionPending];
		case Op.Mul:
			return [HELPERS.mul, HELPERS.exceptionPending];
		case Op.ToNumber:
			return [HELPERS.toNumber, HELPERS.exceptionPending];
		case Op.ProcessArgv:
			return [HELPERS.processArgv, HELPERS.exceptionPending];
		case Op.ConsoleLog:
			return [HELPERS.consoleLog, HELPERS.exceptionPending];
		case Op.Call:
			return [HELPERS.exceptionPending];
		default:
			return [];
	}
}

import { existsSync, readdirSync, readFileSync } from "node:fs";
import * as path from "node:path";
import type ts from "typescript-v6-api";
import type { LinuxPackTarget, PrimordialPolicy } from "../src/driver/pack.ts";
import { walkDirectoryTree } from "../src/file-tree.ts";
import { FIXTURE_PRIMORDIALS } from "../src/test-harness-defaults.ts";
import { primordialInventoryConfig } from "./primordial-inventory-config.ts";

export interface NativeTestPackVariant {
	readonly primordials: PrimordialPolicy;
	readonly realmsEnabled?: boolean;
	readonly runtimeCompiler?: boolean;
	readonly profileEnabled?: boolean;
	readonly perfStats?: boolean;
}

const repositoryRoot = path.resolve(import.meta.dirname, "..");
const driverSupport = path.join(repositoryRoot, "tests/poc/support.ts");

function nativeTestFiles(filters: ReadonlyArray<string>): Array<string> {
	const directories = [
		path.join(repositoryRoot, "tests/native"),
		...readdirSync(path.join(repositoryRoot, "packages"), { withFileTypes: true })
			.filter((entry) => entry.isDirectory())
			.map((entry) => path.join(repositoryRoot, "packages", entry.name, "tests/native"))
			.filter((directory) => existsSync(directory)),
	];
	const files: Array<string> = [];
	for (const directory of directories) {
		walkDirectoryTree(directory, ({ dirent, fullPath }) => {
			if (!dirent.isFile() || !fullPath.endsWith(".test.ts")) return;
			const absolute = fullPath.toLowerCase();
			if (
				filters.length === 0 ||
				filters.some(
					(filter) =>
						absolute.includes(filter) || absolute.startsWith(path.resolve(filter)),
				)
			) {
				files.push(fullPath);
			}
		});
	}
	return files;
}

function localDeclaration(syntax: typeof ts, identifier: ts.Identifier) {
	const declares = (name: ts.BindingName): boolean =>
		syntax.isIdentifier(name)
			? name.text === identifier.text
			: name.elements.some(
					(element) => syntax.isBindingElement(element) && declares(element.name),
				);
	for (let scope: ts.Node | undefined = identifier.parent; scope; scope = scope.parent) {
		if (
			syntax.isFunctionLike(scope) &&
			scope.parameters.some(({ name }) => declares(name))
		)
			return undefined;
		if (!syntax.isBlock(scope) && !syntax.isSourceFile(scope)) continue;
		for (const statement of scope.statements) {
			if (
				syntax.isFunctionDeclaration(statement) &&
				statement.name?.text === identifier.text
			)
				return statement;
			if (!syntax.isVariableStatement(statement)) continue;
			for (const declaration of statement.declarationList.declarations) {
				if (declares(declaration.name)) return declaration;
			}
		}
	}
	return undefined;
}

const unknown = Symbol("unknown");
type Value =
	| typeof unknown
	| undefined
	| null
	| boolean
	| number
	| string
	| Array<Value>
	| Properties
	| Callable
	| HarnessCall;
type Properties = Map<string | typeof unknown, Value>;
type Bindings = ReadonlyMap<string, Value>;
type FunctionNode = ts.ArrowFunction | ts.FunctionExpression | ts.FunctionDeclaration;
interface Callable {
	node: FunctionNode;
	bindings: Bindings;
}
interface HarnessCall {
	harness: string;
	configArgument?: number;
}

function isCallable(value: Value): value is Callable {
	return value !== null && typeof value === "object" && "node" in value;
}
function isHarnessCall(value: Value): value is HarnessCall {
	return value !== null && typeof value === "object" && "harness" in value;
}

const harnessCalls = new Set([
	"buildBackendPairFromOneProgramImage",
	"buildMeasuredFixture",
	"buildNativeBinary",
	"buildNativeBinaryResult",
]);

function property(value: Value, name: string): Value {
	if (value instanceof Map) return value.has(name) ? value.get(name) : value.get(unknown);
	if (Array.isArray(value)) return value[Number(name)];
	return value === unknown ? unknown : undefined;
}

function defaultValue(value: Value, fallback: Value): Value {
	return value === undefined ? fallback : value;
}

function variantOf(options: Value, harness: string): NativeTestPackVariant | undefined {
	if (harness === "prepareHostEvalPack") {
		const primordials = defaultValue(options, "locked");
		return primordials === "locked" || primordials === "mutable"
			? { primordials, realmsEnabled: true, runtimeCompiler: true }
			: undefined;
	}
	const preparesPack = harness === "hostPack" || harness === "prepareHostPack";
	const config = property(options, "config");
	const engine = property(config, "engine");
	const primordials = preparesPack
		? defaultValue(property(options, "primordials"), "locked")
		: config === undefined
			? FIXTURE_PRIMORDIALS
			: defaultValue(property(engine, "primordials"), "locked");
	const evalPolicy = preparesPack
		? property(options, "runtimeCompiler")
		: config === undefined
			? property(options, "evalEnabled")
			: property(engine, "eval");
	const realms =
		config === undefined
			? property(options, "realmsEnabled")
			: property(engine, "realms");
	const profiling = property(options, "profileEnabled");
	const counters = property(property(options, "environment"), "MAL_PERF_STATS");
	if (
		(primordials !== "mutable" && primordials !== "locked") ||
		evalPolicy === unknown ||
		(realms === unknown && evalPolicy !== true) ||
		profiling === unknown ||
		counters === unknown
	) {
		return undefined;
	}
	return {
		primordials,
		...(evalPolicy === true || realms === true ? { realmsEnabled: true } : {}),
		...(evalPolicy === true ? { runtimeCompiler: true } : {}),
		...(profiling === true ? { profileEnabled: true } : {}),
		...(typeof counters === "string" && counters !== "" && counters !== "0"
			? { perfStats: true }
			: {}),
	};
}

function collectEngineVariants(
	syntax: typeof ts,
	file: string,
	source: string,
	add: (variant: NativeTestPackVariant, isolated: boolean) => void,
	hostTarget?: LinuxPackTarget,
): Array<string> {
	const tree = syntax.createSourceFile(file, source, syntax.ScriptTarget.Latest, true);
	const imports = new Map<string, Value>();
	for (const statement of tree.statements) {
		if (
			!syntax.isImportDeclaration(statement) ||
			!syntax.isStringLiteral(statement.moduleSpecifier)
		)
			continue;
		const module = statement.moduleSpecifier.text;
		const support = path.resolve(path.dirname(file), module) === driverSupport;
		const named = statement.importClause?.namedBindings;
		if (!named || statement.importClause?.phaseModifier === syntax.SyntaxKind.TypeKeyword)
			continue;
		if (module.endsWith("/test-harness.ts") && syntax.isNamespaceImport(named)) {
			imports.set(
				named.name.text,
				new Map([...harnessCalls].map((harness) => [harness, { harness }])),
			);
		} else if (syntax.isNamedImports(named)) {
			for (const { name, propertyName } of named.elements) {
				const harness = (propertyName ?? name).text;
				if (module.endsWith("/test-harness.ts") && harnessCalls.has(harness)) {
					imports.set(name.text, { harness });
				} else if (
					support &&
					["hostPack", "prepareHostEvalPack", "prepareHostPack"].includes(harness)
				) {
					imports.set(name.text, { harness });
				} else if (support && harness === "hostTarget" && hostTarget !== undefined) {
					imports.set(name.text, hostTarget);
				} else if (
					module.endsWith("/primordial-binding-guards.ts") &&
					harness === "buildGuardPair"
				) {
					// The shared helper forwards its fourth argument as the fixture config.
					imports.set(name.text, { harness, configArgument: 3 });
				}
			}
		}
	}
	const unresolved = new Set<string>();
	const deferred = new Map<FunctionNode, Bindings>();
	const visited = new Set<FunctionNode>();
	const active = new Set<FunctionNode>();
	const isCallback = (node: ts.Node): node is ts.ArrowFunction | ts.FunctionExpression =>
		syntax.isArrowFunction(node) || syntax.isFunctionExpression(node);
	function bind(name: ts.BindingName, value: Value, bindings: Map<string, Value>): void {
		if (syntax.isIdentifier(name)) {
			bindings.set(name.text, value);
			return;
		}
		for (const [index, element] of name.elements.entries()) {
			if (!syntax.isBindingElement(element)) continue;
			const key = syntax.isArrayBindingPattern(name)
				? String(index)
				: (element.propertyName?.getText(tree) ?? element.name.getText(tree));
			bind(element.name, property(value, key), bindings);
		}
	}
	function callbackBindings(
		callback: ts.SignatureDeclaration,
		values: ReadonlyArray<Value> | undefined,
		parent: Bindings,
	): Bindings {
		const bindings = new Map(parent);
		for (const [index, parameter] of callback.parameters.entries()) {
			const value = values === undefined ? unknown : values[index];
			bind(
				parameter.name,
				value === undefined && parameter.initializer
					? evaluate(parameter.initializer, bindings)
					: value,
				bindings,
			);
		}
		return bindings;
	}

	function evaluate(node: ts.Expression | undefined, bindings: Bindings): Value {
		if (node === undefined) return undefined;
		if (
			syntax.isAsExpression(node) ||
			syntax.isSatisfiesExpression(node) ||
			syntax.isParenthesizedExpression(node) ||
			syntax.isNonNullExpression(node)
		)
			return evaluate(node.expression, bindings);
		if (syntax.isStringLiteralLike(node)) return node.text;
		if (syntax.isNumericLiteral(node)) return Number(node.text);
		switch (node.kind) {
			case syntax.SyntaxKind.TrueKeyword:
				return true;
			case syntax.SyntaxKind.FalseKeyword:
				return false;
			case syntax.SyntaxKind.NullKeyword:
				return null;
		}
		if (syntax.isIdentifier(node)) {
			if (node.text === "undefined") return undefined;
			const declaration = localDeclaration(syntax, node);
			if (declaration && syntax.isFunctionDeclaration(declaration)) {
				return { node: declaration, bindings };
			}
			if (declaration) {
				const { initializer, name, parent } = declaration;
				if (
					!initializer ||
					initializer.end >= node.getStart() ||
					(parent.flags & syntax.NodeFlags.Const) === 0
				)
					return unknown;
				const value = evaluate(initializer, bindings);
				if (syntax.isIdentifier(name)) return value;
				const locals = new Map<string, Value>();
				bind(name, value, locals);
				return locals.get(node.text);
			}
			return bindings.has(node.text) ? bindings.get(node.text) : unknown;
		}
		if (syntax.isPropertyAccessExpression(node)) {
			// Test launchers remove the ambient pack flags before running the suite.
			if (node.getText(tree) === "process.env")
				return new Map<string | typeof unknown, Value>([
					[unknown, unknown],
					["MAL_PERF_STATS", undefined],
				]);
			return property(evaluate(node.expression, bindings), node.name.text);
		}
		if (syntax.isElementAccessExpression(node)) {
			const key = evaluate(node.argumentExpression, bindings);
			return typeof key === "string" || typeof key === "number"
				? property(evaluate(node.expression, bindings), String(key))
				: unknown;
		}
		if (syntax.isConditionalExpression(node)) {
			const condition = evaluate(node.condition, bindings);
			if (condition === unknown) return unknown;
			return evaluate(condition ? node.whenTrue : node.whenFalse, bindings);
		}
		if (
			syntax.isPrefixUnaryExpression(node) &&
			node.operator === syntax.SyntaxKind.ExclamationToken
		) {
			const value = evaluate(node.operand, bindings);
			return value === unknown ? unknown : !value;
		}
		if (syntax.isBinaryExpression(node)) {
			const left = evaluate(node.left, bindings);
			if (left === unknown) return unknown;
			const operator = node.operatorToken.kind;
			if (operator === syntax.SyntaxKind.QuestionQuestionToken)
				return left ?? evaluate(node.right, bindings);
			if (operator === syntax.SyntaxKind.AmpersandAmpersandToken)
				return left && evaluate(node.right, bindings);
			if (operator === syntax.SyntaxKind.BarBarToken)
				return left || evaluate(node.right, bindings);
			const right = evaluate(node.right, bindings);
			if (right === unknown) return unknown;
			if (operator === syntax.SyntaxKind.EqualsEqualsEqualsToken) return left === right;
			if (operator === syntax.SyntaxKind.ExclamationEqualsEqualsToken)
				return left !== right;
		}
		if (syntax.isArrayLiteralExpression(node)) {
			const values: Array<Value> = [];
			for (const element of node.elements) {
				if (syntax.isSpreadElement(element)) {
					let expression = element.expression;
					while (syntax.isParenthesizedExpression(expression))
						expression = expression.expression;
					let spread = evaluate(expression, bindings);
					// A runtime predicate can gate table rows, but both branches
					// must be planned when neither depends on that predicate.
					if (spread === unknown && syntax.isConditionalExpression(expression)) {
						const whenTrue = evaluate(expression.whenTrue, bindings);
						const whenFalse = evaluate(expression.whenFalse, bindings);
						if (Array.isArray(whenTrue) && Array.isArray(whenFalse))
							spread = [...whenTrue, ...whenFalse];
					}
					if (!Array.isArray(spread)) return unknown;
					values.push(...spread);
				} else {
					values.push(evaluate(element, bindings));
				}
			}
			return values;
		}
		if (syntax.isObjectLiteralExpression(node)) {
			const properties: Properties = new Map();
			for (const field of node.properties) {
				if (syntax.isSpreadAssignment(field)) {
					const spread = evaluate(field.expression, bindings);
					if (spread === unknown || (spread instanceof Map && spread.has(unknown))) {
						properties.clear();
						properties.set(unknown, unknown);
					}
					if (spread instanceof Map) {
						for (const [key, value] of spread) properties.set(key, value);
					}
				} else if (syntax.isShorthandPropertyAssignment(field)) {
					properties.set(field.name.text, evaluate(field.name, bindings));
				} else if (syntax.isPropertyAssignment(field)) {
					if (syntax.isComputedPropertyName(field.name)) {
						const key = evaluate(field.name.expression, bindings);
						if (typeof key === "string")
							properties.set(key, evaluate(field.initializer, bindings));
						else {
							properties.clear();
							properties.set(unknown, unknown);
						}
					} else {
						properties.set(
							field.name.getText(tree).replace(/^["']|["']$/g, ""),
							evaluate(field.initializer, bindings),
						);
					}
				}
			}
			return properties;
		}
		if (isCallback(node)) return { node, bindings };
		if (!syntax.isCallExpression(node)) return unknown;
		const callee = node.expression;
		if (syntax.isIdentifier(callee)) {
			const first = () => evaluate(node.arguments[0], bindings);
			switch (callee.text) {
				case "resolveBuildConfig":
					return first();
				case "preparedNativeEvalConfig":
					return new Map([
						[
							"engine",
							new Map<string, Value>([
								[
									"primordials",
									defaultValue(property(first(), "primordials"), "mutable"),
								],
								["eval", true],
							]),
						],
					]);
				case "defaultProductEvalConfig":
					return new Map([["engine", new Map([["eval", true]])]]);
				case "owningArgumentForwardingEvalConfig":
					return new Map([
						[
							"engine",
							new Map<string, Value>([
								["primordials", first()],
								["eval", true],
							]),
						],
					]);
			}
		}
		if (syntax.isPropertyAccessExpression(callee)) {
			const method = callee.name.text;
			const callback = node.arguments[0];
			if (
				callee.expression.getText(tree) === "Object" &&
				["entries", "keys", "values"].includes(method)
			) {
				const table = evaluate(callback, bindings);
				if (!(table instanceof Map) || table.has(unknown)) return unknown;
				return [...table].map(([key, value]) => {
					if (typeof key !== "string") return unknown;
					if (method === "entries") return [key, value];
					return method === "keys" ? key : value;
				});
			}
			if (method === "test" && syntax.isRegularExpressionLiteral(callee.expression)) {
				const value = evaluate(callback, bindings);
				const literal = callee.expression.text;
				const end = literal.lastIndexOf("/");
				if (typeof value === "string")
					return new RegExp(literal.slice(1, end), literal.slice(end + 1)).test(value);
			}
			if (
				(method === "map" || method === "flatMap") &&
				callback &&
				isCallback(callback) &&
				syntax.isExpression(callback.body)
			) {
				const values = evaluate(callee.expression, bindings);
				if (!Array.isArray(values)) return unknown;
				return values.flatMap((value, index) => {
					const result = evaluate(
						callback.body as ts.Expression,
						callbackBindings(callback, [value, index, values], bindings),
					);
					return method === "flatMap" && Array.isArray(result) ? result : [result];
				});
			}
		}
		const callable = evaluate(callee, bindings);
		if (isCallable(callable) && !active.has(callable.node)) {
			const { body } = callable.node;
			const expression =
				body &&
				(syntax.isExpression(body)
					? body
					: body.statements.find(syntax.isReturnStatement)?.expression);
			if (expression !== undefined) {
				const local = callbackBindings(
					callable.node,
					node.arguments.map((arg) => evaluate(arg, bindings)),
					callable.bindings,
				);
				active.add(callable.node);
				try {
					return evaluate(expression, local);
				} finally {
					active.delete(callable.node);
				}
			}
		}
		return unknown;
	}

	function visitFunction(
		callable: Callable,
		values: ReadonlyArray<Value> | undefined,
	): void {
		const { node, bindings } = callable;
		if (!node.body || active.has(node)) return;
		visited.add(node);
		active.add(node);
		visit(node.body, callbackBindings(node, values, bindings));
		active.delete(node);
	}

	function visit(node: ts.Node, bindings: Bindings): void {
		if (syntax.isFunctionDeclaration(node) || isCallback(node)) {
			deferred.set(node, bindings);
			return;
		}
		if (
			syntax.isForOfStatement(node) &&
			syntax.isVariableDeclarationList(node.initializer)
		) {
			visit(node.expression, bindings);
			const name = node.initializer.declarations[0]?.name;
			if (name !== undefined) {
				const table = evaluate(node.expression, bindings);
				const values: Array<Value> = Array.isArray(table) ? table : [unknown];
				for (const value of values) {
					const iteration = new Map(bindings);
					bind(name, value, iteration);
					visit(node.statement, iteration);
				}
				return;
			}
		}
		if (syntax.isCallExpression(node)) {
			const callee = node.expression;
			// A known host guard keeps platform-specific hooks out of the Linux plan.
			if (
				hostTarget !== undefined &&
				syntax.isCallExpression(callee) &&
				syntax.isPropertyAccessExpression(callee.expression) &&
				["skipIf", "runIf"].includes(callee.expression.name.text)
			) {
				const method = callee.expression.name.text;
				const condition = evaluate(callee.arguments[0], bindings);
				if (
					(method === "skipIf" && condition === true) ||
					(method === "runIf" && condition === false)
				)
					return;
			}
			const called = evaluate(callee, bindings);
			if (isHarnessCall(called)) {
				const options: Value =
					called.configArgument === undefined
						? evaluate(node.arguments[0], bindings)
						: new Map<string, Value>([
								["config", evaluate(node.arguments[called.configArgument], bindings)],
							]);
				const variant = variantOf(options, called.harness);
				if (variant === undefined) {
					const { line } = tree.getLineAndCharacterOfPosition(node.getStart(tree));
					unresolved.add(
						`${path.relative(repositoryRoot, file)}:${line + 1} (${called.harness})`,
					);
				} else {
					add(
						variant,
						called.harness === "prepareHostPack" &&
							property(options, "store") !== undefined,
					);
				}
			}
			if (isCallable(called)) {
				visitFunction(
					called,
					node.arguments.map((arg) => evaluate(arg, bindings)),
				);
			}
			const each =
				syntax.isCallExpression(callee) &&
				syntax.isPropertyAccessExpression(callee.expression) &&
				callee.expression.name.text === "each";
			const map =
				syntax.isPropertyAccessExpression(callee) &&
				["map", "flatMap", "forEach"].includes(callee.name.text);
			for (const [index, argument] of node.arguments.entries()) {
				const callback =
					isCallback(argument) || (each && index === 1) || (map && index === 0)
						? evaluate(argument, bindings)
						: undefined;
				if (!isCallable(callback)) {
					visit(argument, bindings);
					continue;
				}
				let rows: Array<Array<Value>> | undefined;
				if (each) {
					const table = evaluate(callee.arguments[0], bindings);
					if (Array.isArray(table))
						rows = table.map((row) => (Array.isArray(row) ? row : [row]));
				}
				if (index === 0 && map) {
					const values = evaluate(callee.expression, bindings);
					if (Array.isArray(values))
						rows = values.map((value, index) => [value, index, values]);
				}
				for (const row of rows ?? [undefined]) visitFunction(callback, row);
			}
			visit(callee, bindings);
			return;
		}
		syntax.forEachChild(node, (child) => visit(child, bindings));
	}
	if (imports.size !== 0) visit(tree, imports);
	for (const [node, bindings] of deferred) {
		if (!visited.has(node)) visitFunction({ node, bindings }, undefined);
	}
	return [...unresolved];
}

interface FixturePackRequirements {
	variants: Array<NativeTestPackVariant>;
	isolated: Array<NativeTestPackVariant>;
	unresolved: Array<string>;
}

export function createNativeTestPackSelector() {
	const requirements = new Map<string, FixturePackRequirements>();
	return {
		variants: (files: ReadonlyArray<string>) =>
			selectNativeTestPackFiles(files, requirements),
		driverFiles: (files: ReadonlyArray<string>, hostTarget: LinuxPackTarget) =>
			fixturePackRequirements(files, requirements, hostTarget),
	};
}

export async function nativeTestPackVariants(
	args: ReadonlyArray<string>,
): Promise<Array<NativeTestPackVariant>> {
	const { parseCLI } = await import("vitest/node");
	const { filter } = parseCLI(["vitest", ...args]);
	const files = nativeTestFiles(
		filter.map((value) => value.replace(/:\d.*$/, "").toLowerCase()),
	);
	return selectNativeTestPackFiles(files, new Map());
}

async function fixturePackRequirements(
	files: ReadonlyArray<string>,
	requirements: Map<string, FixturePackRequirements>,
	hostTarget?: LinuxPackTarget,
) {
	const { default: syntax } = await import("typescript-v6-api");
	const selected = [...new Set(files.map((file) => path.resolve(repositoryRoot, file)))];
	const result = selected.map((file) => {
		const key = `${hostTarget ?? ""}\0${file}`;
		let requirement = requirements.get(key);
		if (requirement === undefined) {
			const variants = new Map<string, NativeTestPackVariant>();
			const isolated = new Map<string, NativeTestPackVariant>();
			const add = (variant: NativeTestPackVariant, privateStore = false) => {
				(privateStore ? isolated : variants).set(nativeTestPackKey(variant), variant);
			};
			if (
				file ===
				path.join(
					repositoryRoot,
					"tests/native/primordial-binding-guard-realm-writers.test.ts",
				)
			) {
				// Its imported test builder enables realms on a mutable runtime.
				add({ primordials: "mutable", realmsEnabled: true });
			}
			if (
				file === path.join(repositoryRoot, "tests/native/primordial-inventory.test.ts")
			) {
				// This test requests the profiling format by invoking a separate CLI.
				const { engine } = primordialInventoryConfig("diagnostic");
				add({
					primordials: engine.primordials,
					realmsEnabled: engine.realms || engine.eval === true,
					runtimeCompiler: engine.eval === true,
					profileEnabled: true,
					perfStats: true,
				});
			}
			const unresolved = collectEngineVariants(
				syntax,
				file,
				readFileSync(file, "utf8"),
				add,
				hostTarget,
			);
			requirement = {
				variants: [...variants.values()],
				isolated: [...isolated.values()],
				unresolved,
			};
			requirements.set(key, requirement);
		}
		return { file: path.relative(repositoryRoot, file), ...requirement };
	});
	const unresolved = result.flatMap((entry) => entry.unresolved);
	if (unresolved.length > 0) {
		throw new Error(`Unresolved native fixture pack options:\n${unresolved.join("\n")}`);
	}
	return result;
}

async function selectNativeTestPackFiles(
	files: ReadonlyArray<string>,
	requirements: Map<string, FixturePackRequirements>,
): Promise<Array<NativeTestPackVariant>> {
	const variants = new Map<string, NativeTestPackVariant>();
	const add = (variant: NativeTestPackVariant) => {
		variants.set(nativeTestPackKey(variant), variant);
	};
	add({ primordials: "locked" });
	add({ primordials: "mutable" });
	for (const entry of await fixturePackRequirements(files, requirements)) {
		for (const variant of [...entry.variants, ...entry.isolated]) add(variant);
	}
	return [...variants.keys()].sort().map((key) => variants.get(key)!);
}

export function nativeTestPackKey(variant: NativeTestPackVariant): string {
	return [
		variant.primordials,
		Number(variant.realmsEnabled === true),
		Number(variant.runtimeCompiler === true),
		Number(variant.profileEnabled === true),
		Number(variant.perfStats === true),
	].join("/");
}

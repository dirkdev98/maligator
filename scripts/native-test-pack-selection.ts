import { existsSync, readdirSync, readFileSync } from "node:fs";
import * as path from "node:path";
import type ts from "typescript-v6-api";
import type { PrimordialPolicy } from "../src/driver/pack.ts";
import { walkDirectoryTree } from "../src/file-tree.ts";

export interface NativeTestPackVariant {
	readonly primordials: PrimordialPolicy;
	readonly realmsEnabled?: boolean;
	readonly runtimeCompiler?: boolean;
	readonly profileEnabled?: boolean;
	readonly perfStats?: boolean;
}

// Parameterized profiling flags travel through callbacks and helpers beyond the literal scan.
const profilePacks: ReadonlyArray<{
	variant: NativeTestPackVariant;
	files: ReadonlyArray<string>;
}> = [
	{
		variant: { primordials: "locked", profileEnabled: true },
		files: [
			"native-entry-retention.test.ts",
			"native-reachability-entries.test.ts",
			"operator-completion-effects.test.ts",
			"primitive-conversion-unions.test.ts",
			"string-comparison-facts.test.ts",
		],
	},
	{
		variant: { primordials: "mutable", profileEnabled: true },
		files: [
			"gc-idle-completion.test.ts",
			"guarded-call-roots.test.ts",
			"operator-completion-effects.test.ts",
			"profile.test.ts",
			"safepoint-contract.test.ts",
		],
	},
	{
		variant: { primordials: "locked", profileEnabled: true, perfStats: true },
		files: [
			"closure-state-sharing.test.ts",
			"number-predicate-observations.test.ts",
			"switch-selector-facts.test.ts",
		],
	},
	{
		variant: { primordials: "mutable", profileEnabled: true, perfStats: true },
		files: ["array-kind-observations.test.ts"],
	},
];

function nativeTestFiles(filters: ReadonlyArray<string>): Array<string> {
	const root = path.resolve(import.meta.dirname, "..");
	const directories = [
		path.join(root, "tests/native"),
		...readdirSync(path.join(root, "packages"), { withFileTypes: true })
			.filter((entry) => entry.isDirectory())
			.map((entry) => path.join(root, "packages", entry.name, "tests/native"))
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

function constantInitializer(syntax: typeof ts, identifier: ts.Identifier) {
	for (let scope: ts.Node | undefined = identifier.parent; scope; scope = scope.parent) {
		if (
			syntax.isFunctionLike(scope) &&
			scope.parameters.some(
				({ name }) => syntax.isIdentifier(name) && name.text === identifier.text,
			)
		)
			return undefined;
		if (!syntax.isBlock(scope) && !syntax.isSourceFile(scope)) continue;
		for (const statement of scope.statements) {
			if (!syntax.isVariableStatement(statement)) continue;
			for (const { name, initializer } of statement.declarationList.declarations) {
				if (!syntax.isIdentifier(name) || name.text !== identifier.text) continue;
				return initializer &&
					initializer.end < identifier.getStart() &&
					(statement.declarationList.flags & syntax.NodeFlags.Const) !== 0
					? initializer
					: undefined;
			}
		}
	}
	return undefined;
}

/** Match explicit engine settings and include both choices of dynamic settings. */
function collectEngineVariants(
	syntax: typeof ts,
	file: string,
	source: string,
	add: (variant: NativeTestPackVariant) => void,
): void {
	const tree = syntax.createSourceFile(file, source, syntax.ScriptTarget.Latest, true);
	function propertiesOf(node: ts.Expression | undefined): Map<string, ts.Expression> {
		const properties = new Map<string, ts.Expression>();
		if (node === undefined) return properties;
		if (syntax.isIdentifier(node)) return propertiesOf(constantInitializer(syntax, node));
		if (syntax.isPropertyAccessExpression(node))
			return propertiesOf(propertiesOf(node.expression).get(node.name.text));
		if (!syntax.isObjectLiteralExpression(node)) return properties;
		for (const property of node.properties) {
			if (syntax.isSpreadAssignment(property)) {
				for (const [name, value] of propertiesOf(property.expression))
					properties.set(name, value);
			} else if (syntax.isPropertyAssignment(property)) {
				properties.set(
					property.name.getText(tree).replace(/^["']|["']$/g, ""),
					property.initializer,
				);
			} else if (syntax.isShorthandPropertyAssignment(property)) {
				properties.set(property.name.text, property.name);
			}
		}
		return properties;
	}
	const visit = (node: ts.Node): void => {
		if (syntax.isObjectLiteralExpression(node)) {
			const properties = propertiesOf(node);
			const counters = propertiesOf(properties.get("environment")).get("MAL_PERF_STATS");
			const perfStats =
				counters !== undefined &&
				syntax.isStringLiteral(counters) &&
				counters.text === "1";
			let options = properties;
			let defaultPrimordials: PrimordialPolicy =
				properties.has("evalEnabled") || properties.has("realmsEnabled") || perfStats
					? "mutable"
					: "locked";
			let evalConfig = false;
			const config = properties.get("config");
			if (
				config &&
				syntax.isCallExpression(config) &&
				syntax.isIdentifier(config.expression)
			) {
				const name = config.expression.text;
				if (name === "resolveBuildConfig") {
					options = propertiesOf(propertiesOf(config.arguments[0]).get("engine"));
					defaultPrimordials = "locked";
				} else if (
					name === "preparedNativeEvalConfig" ||
					name === "defaultProductEvalConfig"
				) {
					options = propertiesOf(config.arguments[0]);
					defaultPrimordials = name === "preparedNativeEvalConfig" ? "mutable" : "locked";
					evalConfig = true;
				} else if (name === "owningArgumentForwardingEvalConfig" && config.arguments[0]) {
					options = new Map([["primordials", config.arguments[0]]]);
					evalConfig = true;
				}
			}
			const evalPolicy = options.get("eval") ?? options.get("evalEnabled");
			const realms = options.get("realms") ?? options.get("realmsEnabled");
			const engine = options.get("primordials");
			const primordials: ReadonlyArray<PrimordialPolicy> =
				engine === undefined
					? [defaultPrimordials]
					: syntax.isStringLiteral(engine) &&
						  (engine.text === "locked" || engine.text === "mutable")
						? [engine.text]
						: ["locked", "mutable"];
			const mayCompile =
				evalConfig ||
				(evalPolicy !== undefined &&
					evalPolicy.kind !== syntax.SyntaxKind.FalseKeyword &&
					!syntax.isStringLiteral(evalPolicy));
			const mayUseRealms =
				realms !== undefined && realms.kind !== syntax.SyntaxKind.FalseKeyword;
			const needsCompiler =
				evalConfig || evalPolicy?.kind === syntax.SyntaxKind.TrueKeyword;
			const stats = perfStats ? { perfStats: true } : {};
			for (const policy of primordials) {
				if (mayUseRealms && !needsCompiler) {
					add({ primordials: policy, realmsEnabled: true, ...stats });
				}
				if (mayCompile) {
					add({
						primordials: policy,
						realmsEnabled: true,
						runtimeCompiler: true,
						...stats,
					});
				}
				if (
					perfStats &&
					!needsCompiler &&
					realms?.kind !== syntax.SyntaxKind.TrueKeyword
				) {
					add({ primordials: policy, perfStats: true });
				}
			}
		}
		syntax.forEachChild(node, visit);
	};
	visit(tree);
}

export async function nativeTestPackVariants(
	args: ReadonlyArray<string>,
): Promise<Array<NativeTestPackVariant>> {
	const { parseCLI } = await import("vitest/node");
	const { filter } = parseCLI(["vitest", ...args]);
	const files = nativeTestFiles(
		filter.map((value) => value.replace(/:\d.*$/, "").toLowerCase()),
	);
	const variants = new Map<string, NativeTestPackVariant>();
	const add = (variant: NativeTestPackVariant) => {
		const key = [
			variant.primordials,
			Number(variant.realmsEnabled === true),
			Number(variant.runtimeCompiler === true),
			Number(variant.profileEnabled === true),
			Number(variant.perfStats === true),
		].join("/");
		variants.set(key, variant);
	};
	add({ primordials: "locked" });
	add({ primordials: "mutable" });
	const filenames = new Set(files.map((file) => path.basename(file)));
	for (const { variant, files } of profilePacks) {
		if (files.some((file) => filenames.has(file))) add(variant);
	}
	const { default: syntax } = await import("typescript-v6-api");
	for (const file of files) {
		collectEngineVariants(syntax, file, readFileSync(file, "utf8"), add);
	}
	return [...variants.keys()].sort().map((key) => variants.get(key)!);
}

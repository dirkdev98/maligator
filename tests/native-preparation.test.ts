import { spawnSync } from "node:child_process";
import type * as childProcess from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import * as path from "node:path";
import ts from "typescript-v6-api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TestProject } from "vitest/node";
import { buildDerivationFromConfig } from "../src/build-config.ts";
import type { ResolvedBuildConfig } from "../src/build-config.ts";
import { normalizeNativeFeatures, perfStatsDefines } from "../src/build-flags.ts";
import { resolveNativeBuildContext } from "../src/native-build-context.ts";
import type { NativeBuildContextOptions } from "../src/native-build-context.ts";
import { ensureNativeArtifacts } from "../src/runtime-build.ts";
import type { BuildOptions } from "../src/test-harness.ts";
import {
	defaultProductEvalConfig,
	owningArgumentForwardingEvalConfig,
	preparedNativeEvalConfig,
} from "./helpers/native-eval-config.ts";
import { setup } from "./native/setup.ts";

vi.mock("../src/native-build-context.ts", () => ({
	resolveNativeBuildContext: vi.fn((options: NativeBuildContextOptions) => options),
}));
vi.mock("../src/runtime-build.ts", () => ({ ensureNativeArtifacts: vi.fn() }));
vi.mock("node:child_process", async (importOriginal) => ({
	...(await importOriginal<typeof childProcess>()),
	spawnSync: vi.fn(() => ({ status: 0, signal: null, stdout: "ready\n", stderr: "" })),
}));

function selectedProject(...files: Array<string>): TestProject {
	return {
		vitest: {
			state: {
				getPaths: () => files.map((file) => path.resolve("tests/native", file)),
				getFilepaths: () => [],
			},
		},
	} as unknown as TestProject;
}

function preparedContexts(): Array<NativeBuildContextOptions> {
	return vi.mocked(resolveNativeBuildContext).mock.calls.map(([options]) => options!);
}

const nativeTestSources = readdirSync("tests/native", {
	recursive: true,
	encoding: "utf8",
})
	.filter((file) => file.endsWith(".test.ts"))
	.sort()
	.map((file) =>
		ts.createSourceFile(
			file,
			readFileSync(path.join("tests/native", file), "utf8"),
			ts.ScriptTarget.Latest,
			true,
		),
	);

function implicitInstrumentedConsumers(): Array<{ file: string }> {
	const overrides = new Set<keyof BuildOptions>([
		"config",
		"evalEnabled",
		"realmsEnabled",
		"intlEnabled",
		"intlFeatures",
		"regexpEnabled",
		"temporalEnabled",
		"profileEnabled",
		"production",
		"compilerBake",
		"cacheDirectory",
	]);
	const builders = new Map([
		["buildNativeBinary", 0],
		["buildNativeBinaryResult", 0],
		["buildNativeProgramImage", 1],
		["buildNativeProgramImageResult", 1],
		["buildBackendPairFromOneProgramImage", 0],
	]);
	const consumers: Array<{ file: string }> = [];
	for (const source of nativeTestSources) {
		const imported = new Map<string, number>();
		for (const statement of source.statements) {
			if (
				!ts.isImportDeclaration(statement) ||
				!ts.isStringLiteral(statement.moduleSpecifier) ||
				!statement.moduleSpecifier.text.endsWith("/test-harness.ts")
			)
				continue;
			const bindings = statement.importClause?.namedBindings;
			if (bindings === undefined || !ts.isNamedImports(bindings)) continue;
			for (const binding of bindings.elements) {
				const index = builders.get((binding.propertyName ?? binding.name).text);
				if (index !== undefined) imported.set(binding.name.text, index);
			}
		}
		let usesInstrumentation = false;
		// Importing native modules would execute their process and temporary-directory setup.
		const visit = (expression: ts.Node): void => {
			if (ts.isCallExpression(expression) && ts.isIdentifier(expression.expression)) {
				const index = imported.get(expression.expression.text);
				const options = index === undefined ? undefined : expression.arguments[index];
				if (options !== undefined && ts.isObjectLiteralExpression(options)) {
					const properties = new Map<string, ts.Expression>();
					let implicit = true;
					for (const property of options.properties) {
						if (
							(ts.isPropertyAssignment(property) ||
								ts.isShorthandPropertyAssignment(property)) &&
							(ts.isIdentifier(property.name) || ts.isStringLiteral(property.name))
						) {
							const name = property.name.text;
							if (overrides.has(name as keyof BuildOptions)) implicit = false;
							properties.set(
								name,
								ts.isPropertyAssignment(property) ? property.initializer : property.name,
							);
						} else {
							implicit = false;
						}
					}
					const environment = properties.get("environment");
					if (
						implicit &&
						environment !== undefined &&
						ts.isObjectLiteralExpression(environment) &&
						environment.properties.some(
							(property, index) =>
								!environment.properties.slice(index + 1).some(ts.isSpreadAssignment) &&
								ts.isPropertyAssignment(property) &&
								(ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) &&
								property.name.text === "MAL_PERF_STATS" &&
								ts.isStringLiteral(property.initializer) &&
								property.initializer.text === "1",
						)
					)
						usesInstrumentation = true;
				}
			}
			ts.forEachChild(expression, visit);
		};
		visit(source);
		if (usesInstrumentation) consumers.push({ file: source.fileName });
	}
	return consumers;
}

function option(object: ts.Node | undefined, name: string): ts.Expression | undefined {
	if (object === undefined || !ts.isObjectLiteralExpression(object)) return undefined;
	const property = object.properties.findLast(
		(property) =>
			property.name !== undefined &&
			ts.isIdentifier(property.name) &&
			property.name.text === name,
	);
	if (property === undefined) return undefined;
	if (ts.isPropertyAssignment(property)) return property.initializer;
	if (ts.isShorthandPropertyAssignment(property)) return property.name;
	return undefined;
}

function primordialsRequested(
	value: ts.Expression | undefined,
): Array<"mutable" | "locked"> {
	if (value === undefined) return ["mutable"];
	if (ts.isStringLiteral(value) && (value.text === "mutable" || value.text === "locked"))
		return [value.text];
	return ["mutable", "locked"];
}

function realmsRequested(value: ts.Expression | undefined): Array<boolean> {
	if (value === undefined || value.kind === ts.SyntaxKind.TrueKeyword) return [true];
	if (value.kind === ts.SyntaxKind.FalseKeyword) return [false];
	return [false, true];
}

function enclosingBuildEnvironment(node: ts.Node): ts.Expression | undefined {
	for (let parent = node.parent; parent !== undefined; parent = parent.parent) {
		if (
			ts.isPropertyAssignment(parent) &&
			ts.isIdentifier(parent.name) &&
			parent.name.text === "config"
		)
			return option(parent.parent, "environment");
	}
	return undefined;
}

function declaredEvalConsumers() {
	const helpers = new Map<
		string,
		(call: ts.CallExpression) => Array<ResolvedBuildConfig>
	>([
		["defaultProductEvalConfig", () => [defaultProductEvalConfig()]],
		[
			"owningArgumentForwardingEvalConfig",
			(call) =>
				primordialsRequested(call.arguments[0]).map(owningArgumentForwardingEvalConfig),
		],
		[
			"preparedNativeEvalConfig",
			(call) => {
				const profile = call.arguments[0];
				return primordialsRequested(option(profile, "primordials")).flatMap(
					(primordials) =>
						realmsRequested(option(profile, "realms")).map((realms) =>
							preparedNativeEvalConfig({ primordials, realms }),
						),
				);
			},
		],
	]);
	return nativeTestSources.flatMap((source) => {
		const imported = new Map<
			string,
			(call: ts.CallExpression) => Array<ResolvedBuildConfig>
		>();
		for (const statement of source.statements) {
			if (
				!ts.isImportDeclaration(statement) ||
				!ts.isStringLiteral(statement.moduleSpecifier) ||
				!statement.moduleSpecifier.text.endsWith("/native-eval-config.ts")
			)
				continue;
			const bindings = statement.importClause?.namedBindings;
			if (bindings === undefined || !ts.isNamedImports(bindings)) continue;
			for (const binding of bindings.elements) {
				const helper = helpers.get((binding.propertyName ?? binding.name).text);
				if (helper !== undefined) imported.set(binding.name.text, helper);
			}
		}
		if (imported.size === 0) return [];
		const expected = new Map<string, Array<string>>();
		const visit = (node: ts.Node): void => {
			if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
				const configs = imported.get(node.expression.text)?.(node) ?? [];
				const stats = option(enclosingBuildEnvironment(node), "MAL_PERF_STATS");
				for (const config of configs) {
					const defines = [
						...buildDerivationFromConfig(config).features.cDefines,
						...(stats !== undefined && ts.isStringLiteral(stats) && stats.text === "1"
							? ["-DMAL_PERF_STATS=1"]
							: []),
					];
					expected.set(defines.join(" "), defines);
				}
			}
			ts.forEachChild(node, visit);
		};
		visit(source);
		return expected.size === 0
			? []
			: [{ file: source.fileName, expected: [...expected.values()] }];
	});
}

describe("native runtime preparation", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		vi.stubEnv("MAL_NATIVE_PREWARM", undefined);
		vi.stubEnv("MAL_PERF_STATS", undefined);
		vi.stubEnv("MAL_PREPARATION_BUILD_JOBS", "4");
		vi.stubEnv("MAL_BUILD_JOBS", "2");
		vi.stubEnv("CARGO_BUILD_JOBS", "2");
	});

	afterEach(() => vi.unstubAllEnvs());

	it.each(implicitInstrumentedConsumers())(
		"prepares the selected instrumented profile for $file before hooks",
		({ file }) => {
			setup(selectedProject(file));
			const contexts = preparedContexts().filter(
				(context) =>
					context.features?.primordialsLocked === false &&
					context.features.realmsEnabled === true,
			);
			expect(contexts).toHaveLength(2);
			expect(contexts.map((context) => perfStatsDefines(context.environment))).toEqual([
				[],
				["-DMAL_PERF_STATS=1"],
			]);
			for (const [index, context] of contexts.entries()) {
				expect(context.features).toMatchObject({
					evalEnabled: true,
					realmsEnabled: true,
					intlEnabled: true,
					temporalEnabled: true,
					usesHost: true,
					profileEnabled: false,
				});
				expect(context.environment).toMatchObject({
					MAL_BUILD_JOBS: "4",
					CARGO_BUILD_JOBS: "4",
				});
				expect(ensureNativeArtifacts).toHaveBeenNthCalledWith(index + 1, context);
			}
		},
	);

	it.each(declaredEvalConsumers())(
		"prepares the declared eval flavors for $file",
		({ file, expected }) => {
			setup(selectedProject(file));
			const prepared = preparedContexts().flatMap((context) =>
				context.features?.evalEnabled === true && !context.production
					? [
							[
								...normalizeNativeFeatures(context.features).cDefines,
								...perfStatsDefines(context.environment),
							],
						]
					: [],
			);
			for (const defines of expected) expect(prepared).toContainEqual(defines);
		},
	);

	it("prepares the instrumented archive once for multiple selected consumers", () => {
		setup(selectedProject("map-get-set-cache.test.ts", "collection-direct.test.ts"));
		expect(ensureNativeArtifacts).toHaveBeenCalledTimes(2);
	});

	it.each([
		{ file: "realms-disabled.test.ts", locked: false, realms: false },
		{ file: "primitive-numeric.test.ts", locked: false, realms: false },
		{ file: "shadow-realm.test.ts", locked: false, realms: false },
		{ file: "development-fragments.test.ts", locked: true, realms: false },
		{ file: "regexp-normalize-retention.test.ts", locked: true, realms: false },
		{ file: "static-values-baseline.test.ts", locked: true, realms: true },
	])(
		"prepares the requested development eval archive for $file",
		({ file, locked, realms }) => {
			setup(selectedProject(file));
			expect(preparedContexts().map((context) => context.features)).toContainEqual(
				expect.objectContaining({
					evalEnabled: true,
					realmsEnabled: realms,
					primordialsLocked: locked,
				}),
			);
		},
	);

	it("prepares each realms-off eval archive once for fixtures with the same native inputs", () => {
		setup(
			selectedProject(
				"primitive-numeric.test.ts",
				"development-fragments.test.ts",
				"regexp-normalize-retention.test.ts",
				"owning-argument-forwarding.test.ts",
			),
		);
		const realmsOff = preparedContexts().filter(
			(context) =>
				context.features?.evalEnabled === true &&
				context.features.realmsEnabled === false,
		);
		expect(realmsOff.map((context) => context.features?.primordialsLocked)).toEqual([
			false,
			true,
		]);
	});

	it.each(["arguments-forwarding.test.ts", "arguments-alias.test.ts"])(
		"prepares locked instrumentation before %s hooks",
		(file) => {
			setup(selectedProject(file));
			const locked = preparedContexts().filter(
				(context) => context.features?.primordialsLocked === true,
			);
			expect(locked).toHaveLength(1);
			expect(locked[0]?.features).toMatchObject({
				usesHost: true,
			});
			expect(perfStatsDefines(locked[0]?.environment)).toEqual(["-DMAL_PERF_STATS=1"]);
			expect(ensureNativeArtifacts).toHaveBeenCalledWith(locked[0]);
		},
	);

	it.each([
		"gc.test.ts",
		"object-spread-shaped.test.ts",
		"profile.test.ts",
		"interpreter-dense-array.test.ts",
		"worker-pool-private-ref.test.ts",
		"worker-child-signals.test.ts",
	])("keeps %s outside default instrumented preparation", (file) => {
		setup(selectedProject(file));
		const contexts = preparedContexts();
		expect(contexts).toHaveLength(1);
		expect(contexts.map((context) => perfStatsDefines(context.environment))).toEqual([
			[],
		]);
	});

	it("does not change the inherited runtime mode or worker allocation", () => {
		vi.stubEnv("MAL_UBSAN", "1");
		const inherited = { ...process.env };
		setup(selectedProject("map-get-set-cache.test.ts"));
		expect(process.env).toEqual(inherited);
		const [ordinary, instrumented] = preparedContexts();
		expect(ordinary!.environment).not.toBe(instrumented!.environment);
		expect(ordinary!.environment?.MAL_PERF_STATS).toBeUndefined();
		expect(instrumented!.environment?.MAL_PERF_STATS).toBe("1");
		for (const context of [ordinary!, instrumented!]) {
			expect(context.environment?.MAL_UBSAN).toBe("1");
		}
	});

	it("retains inherited performance instrumentation without duplicate preparation", () => {
		vi.stubEnv("MAL_PERF_STATS", "1");
		setup(selectedProject("map-get-set-cache.test.ts"));
		const contexts = preparedContexts();
		expect(contexts).toHaveLength(1);
		expect(contexts.map((context) => perfStatsDefines(context.environment))).toEqual([
			["-DMAL_PERF_STATS=1"],
		]);
	});

	it("preserves the inherited build budget when no preparation override is set", () => {
		vi.stubEnv("MAL_PREPARATION_BUILD_JOBS", undefined);
		setup(selectedProject("map-get-set-cache.test.ts"));
		for (const context of preparedContexts()) {
			expect(context.environment).toMatchObject({
				MAL_BUILD_JOBS: "2",
				CARGO_BUILD_JOBS: "2",
			});
		}
	});

	it("prepares the shared maligator run runtime once for CLI tests on the shared cache", () => {
		setup(selectedProject("development-runner.test.ts", "cli-driver.test.ts"));
		const runs = vi
			.mocked(spawnSync)
			.mock.calls.filter(([, args]) => args?.includes("run") === true);
		expect(runs).toHaveLength(1);
	});

	it("honors disabled prewarming even when an instrumented fixture is selected", () => {
		vi.stubEnv("MAL_NATIVE_PREWARM", "0");
		setup(selectedProject("map-get-set-cache.test.ts"));
		expect(resolveNativeBuildContext).not.toHaveBeenCalled();
		expect(ensureNativeArtifacts).not.toHaveBeenCalled();
	});
});

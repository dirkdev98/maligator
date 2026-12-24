import { INTL_SERVICE_FEATURES } from "../contracts/runtime/intl-services.ts";
import { resolveBuildConfig } from "./build-config-values.ts";
import type { ResolvedBuildConfig } from "./build-config-values.ts";
export { resolveBuildConfig } from "./build-config-values.ts";
export type { ResolvedBuildConfig } from "./build-config-values.ts";
import { existsSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { BuildConfigError } from "./build-config-error.ts";
import type { DefinitionKind, Leaf, ObjectSchema } from "./definition-module.ts";
import {
	booleanLeaf,
	expect,
	loadDefinition,
	readLiteralDefinition,
	stringArrayLeaf,
	stringLeaf,
	stringRecordLeaf,
	validateDefinition,
} from "./definition-module.ts";
import type { DefinitionHost } from "./definition-program.ts";
import { ffiLibrariesLeaf } from "./ffi/contract.ts";
import type { MaligatorBuildConfig } from "./public-api.d.ts";

export type { MaligatorBuildConfig } from "./public-api.d.ts";
export type { DefinitionHost } from "./definition-program.ts";
export { BuildConfigError } from "./build-config-error.ts";

const evalLeaf: Leaf = {
	leaf: (value, at) =>
		expect(
			typeof value === "boolean" || value === "compile-check",
			at,
			`a boolean or "compile-check"`,
		),
};
// `import`/`require` follow the dependency edge and `default` always matches, so a
// configured set names only the conditions a project chooses.
const EDGE_CONDITIONS = new Set(["import", "require", "default"]);
const conditionsLeaf: Leaf = {
	leaf: (value, at) =>
		expect(
			Array.isArray(value) &&
				value.every(
					(item) =>
						typeof item === "string" &&
						item.length > 0 &&
						!item.startsWith(".") &&
						!EDGE_CONDITIONS.has(item),
				),
			at,
			`an array of condition names other than "import", "require" and "default"`,
		),
};
const primordialsLeaf: Leaf = {
	leaf: (value, at) =>
		expect(value === "locked" || value === "mutable", at, `"locked" or "mutable"`),
};
const CONFIG_SCHEMA: ObjectSchema = {
	object: {
		entry: stringLeaf,
		outputName: stringLeaf,
		modules: { object: { aliases: stringRecordLeaf, conditions: conditionsLeaf } },
		engine: {
			object: {
				primordials: primordialsLeaf,
				eval: evalLeaf,
				realms: booleanLeaf,
				regexp: booleanLeaf,
				temporal: booleanLeaf,
				intl: {
					object: {
						enabled: booleanLeaf,
						features: stringArrayLeaf,
						languages: stringArrayLeaf,
					},
				},
			},
		},
		ffi: ffiLibrariesLeaf,
	},
};

const DEFAULT_CONFIG_NAME = "maligator.build.ts";
const CONFIG_KIND: DefinitionKind = { label: DEFAULT_CONFIG_NAME, helper: "defineBuild" };

/**
 * Load and resolve the build config, the one way every command does. With
 * `configPath`, that file must exist; otherwise `maligator.build.ts` in the project
 * root is used if present, and the product defaults apply without one. A config that
 * is not one literal object runs as a program on every call (see `loadDefinition`).
 * Throws `BuildConfigError` on a missing explicit path, a failed or invalid
 * definition, an unknown key, or a wrong value type. `host.observe` hears of the
 * default file's absence too, since creating it changes the config.
 */
export async function loadBuildConfig(
	configPath: string | undefined,
	host: DefinitionHost,
): Promise<ResolvedBuildConfig> {
	const file = path.resolve(host.projectRoot, configPath ?? DEFAULT_CONFIG_NAME);
	if (!existsSync(file)) {
		host.observe?.([{ path: file, digest: null }]);
		if (configPath !== undefined)
			throw new BuildConfigError(`config file not found: ${file}`);
		return resolveBuildConfig({});
	}
	return resolveConfigValue(await loadDefinition(file, CONFIG_KIND, host));
}

/**
 * Resolve a config that is one literal object from the exact bytes a build observed.
 * The internal driver reads it again before each build, without a program to run.
 */
export function readLiteralBuildConfig(
	source: string,
	file: string,
): ResolvedBuildConfig {
	const literal = readLiteralDefinition(source, file, CONFIG_KIND.helper);
	if (literal === undefined)
		throw new BuildConfigError(
			`${file}: the driver reads only a config that is one literal object; the maligator CLI runs any other`,
		);
	return resolveConfigValue(literal.value);
}

function resolveConfigValue(value: unknown): ResolvedBuildConfig {
	validateDefinition(value, CONFIG_SCHEMA, DEFAULT_CONFIG_NAME);
	const config = resolveBuildConfig(value as MaligatorBuildConfig);

	// Reject unknown engine.intl.features service names (typo protection).
	for (const name of config.engine.intl.features) {
		if (!(name in INTL_SERVICE_FEATURES)) {
			throw new BuildConfigError(
				`engine.intl.features: unknown service '${name}' (allowed: ${Object.keys(INTL_SERVICE_FEATURES).join(", ")})`,
			);
		}
	}

	// Locale subsetting (engine.intl.languages) is not yet wired: it needs an
	// icu4x-datagen step feeding ICU4X_DATA_DIR, which is blocked on the ICU4X
	// marker-contract (`--markers all` omits the compact-decimal markers icu_decimal
	// references; `--markers-for-bin` finds none in our LTO'd staticlib). Fail loud
	// rather than silently bake ALL locales into a dir that claims to be a subset.
	if (config.engine.intl.enabled && config.engine.intl.languages.length > 0) {
		throw new BuildConfigError(
			"engine.intl.languages (locale subsetting) is not yet supported. Omit it to " +
				"include all locales, or set engine.intl.enabled: false to drop Intl entirely.",
		);
	}
	return config;
}

export function assertSafeOutputName(name: string, source: string): string {
	if (
		name.length === 0 ||
		name === "." ||
		name === ".." ||
		name.includes("/") ||
		name.includes("\\") ||
		name.includes("\0")
	) {
		throw new BuildConfigError(
			`${source} must be a non-empty binary name without path separators`,
		);
	}
	return name;
}

export function resolveOutputName(
	config: ResolvedBuildConfig,
	cwd: string = process.cwd(),
): string {
	if (config.outputName !== undefined) {
		return assertSafeOutputName(config.outputName, "maligator.build.ts: 'outputName'");
	}

	const packagePath = path.join(cwd, "package.json");
	if (existsSync(packagePath)) {
		let packageJson: unknown;
		try {
			packageJson = JSON.parse(readFileSync(packagePath, "utf-8"));
		} catch (error) {
			throw new BuildConfigError(
				`cannot read package name from ${packagePath}: ${(error as Error).message}`,
			);
		}
		if (
			typeof packageJson === "object" &&
			packageJson !== null &&
			typeof (packageJson as { name?: unknown }).name === "string"
		) {
			const packageName = (packageJson as { name: string }).name;
			const unscopedName = packageName.slice(packageName.lastIndexOf("/") + 1);
			return assertSafeOutputName(unscopedName, "package.json#name");
		}
	}

	return assertSafeOutputName(path.basename(path.resolve(cwd)), "working directory name");
}

import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { BuildConfigError } from "./build-config-error.ts";
import type { MaligatorBuildConfig, MaligatorFfiLibrary } from "./public-api.d.ts";

export type EvalPolicy = false | "compile-check" | true;

export function assertEvalRegexp(policy: EvalPolicy, regexp: boolean): void {
	if (policy === true && !regexp) {
		throw new BuildConfigError(
			"The embedded compiler runs in the application's isolate and needs the RegExp engine. " +
				'With `engine.regexp: false`, set `engine.eval` to `false` or `"compile-check"`.',
		);
	}
}

/** The languages a program offers besides English: locale tags, or every one the runtime has. */
export type IntlLanguages = "all" | ReadonlyArray<string>;

/** Whether `tag` is a language with an optional script, region and variants, in any case. */
export function isLanguageTag(tag: string): boolean {
	return /^[a-z]{2,3}(?:-[a-z]{4})?(?:-(?:[a-z]{2}|\d{3}))?(?:-(?:[a-z\d]{5,8}|\d[a-z\d]{3}))*$/i.test(
		tag,
	);
}

/** Tags in the case that locale data uses, each once: `PT-br` is `pt-BR`. */
function canonicalLanguages(languages: IntlLanguages): IntlLanguages {
	if (languages === "all") return languages;
	const canonical = languages.map((tag) =>
		tag
			.toLowerCase()
			.split("-")
			.map((part, index) => {
				if (index === 0) return part;
				if (/^[a-z]{4}$/.test(part)) return part[0]!.toUpperCase() + part.slice(1);
				return part.length === 2 ? part.toUpperCase() : part;
			})
			.join("-"),
	);
	return [...new Set(canonical)];
}

export interface ResolvedBuildConfig {
	entry: string | undefined;
	outputName: string | undefined;
	modules: { aliases: Record<string, string>; conditions: Array<string> };
	engine: {
		primordials: "locked" | "mutable";
		eval: EvalPolicy;
		realms: boolean;
		regexp: boolean;
		temporal: boolean;
		intl: { enabled: boolean; languages: IntlLanguages };
	};
	ffi: Record<string, MaligatorFfiLibrary>;
}

/**
 * Package `exports` conditions a server program resolves with, besides `import` or
 * `require` for the edge and the always-matching `default`. Never `browser`.
 */
export const DEFAULT_EXPORT_CONDITIONS: ReadonlyArray<string> = ["maligator", "node"];

/**
 * The module of `defineBuild` and `defineLibrary`. Every program resolves it to the
 * compiler's own copy, so a config compiles whether or not `node_modules` holds it.
 */
export const HELPER_MODULE = "@maligator/cli";

/** `modules.aliases` with each target that names a file as an absolute path. */
export function projectAliases(
	{ modules }: Pick<ResolvedBuildConfig, "modules">,
	projectRoot: string,
): Record<string, string> {
	return Object.fromEntries(
		Object.entries(modules.aliases).map(([specifier, target]) => [
			specifier,
			target.startsWith("file:")
				? fileURLToPath(target)
				: /^(?:\.{1,2}(?:\/|$)|\/)/.test(target)
					? path.resolve(projectRoot, target)
					: target,
		]),
	);
}

/** Apply defaults over a validated config. Absent fields take the product default. */
export function resolveBuildConfig(config: MaligatorBuildConfig): ResolvedBuildConfig {
	const evalPolicy = config.engine?.eval ?? false;
	const regexp = config.engine?.regexp ?? true;
	assertEvalRegexp(evalPolicy, regexp);
	return {
		entry: config.entry,
		outputName: config.outputName,
		modules: {
			aliases: { ...(config.modules?.aliases ?? {}) },
			conditions: [...(config.modules?.conditions ?? DEFAULT_EXPORT_CONDITIONS)],
		},
		engine: {
			primordials: config.engine?.primordials ?? "locked",
			eval: evalPolicy,
			realms: config.engine?.realms ?? false,
			regexp,
			temporal: config.engine?.temporal ?? true,
			intl: {
				enabled: config.engine?.intl?.enabled ?? true,
				languages: canonicalLanguages(config.engine?.intl?.languages ?? []),
			},
		},
		ffi: { ...(config.ffi ?? {}) },
	};
}

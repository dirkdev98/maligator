import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { sdkLinkArguments } from "../apple-sdk.ts";
import {
	artifactActionKey,
	artifactIdentity,
	artifactOutput,
	publishArtifactAction,
	readArtifactAction,
} from "../artifact-store.ts";
import type { ResolvedBuildConfig } from "../build-config-values.ts";
import { ccExtraFlags } from "../build-flags.ts";
import { maligatorCacheDirectory } from "../cache-root.ts";
import type { DefinitionHost } from "../definition-program.ts";
import { PACK_FFI_HEADERS, PACK_FFI_INCLUDE, readPackManifest } from "../driver/pack.ts";
import { toolArguments } from "../toolchain.ts";
import { hasBigInts } from "./binding-plan.ts";
import { bindingCompiler } from "./compiler.ts";
import type { LinkInput } from "./discovery.ts";
import { FfiError } from "./ffi-error.ts";
import { newerGlibc } from "./glibc.ts";
import { FfiInputs } from "./inputs.ts";
import { nativeLibraryInputs, prepareLibraries } from "./library.ts";
import type { ExternalTranslationUnit } from "./library.ts";
import { compilation } from "./model-cache.ts";
import { ffiProducerIdentity } from "./producer-identity.ts";

export interface NativeFfiModule {
	readonly source: Uint8Array;
	readonly exports: ReadonlyArray<string>;
	/** Runtime rows behind the values it returns, which the program needn't name itself. */
	readonly installers: ReadonlyArray<string>;
}

export interface NativeFfi {
	readonly identity: string;
	readonly modules: ReadonlyMap<string, NativeFfiModule>;
	changedInput(): string | undefined;
	link<T>(
		libraries: ReadonlyMap<string, ReadonlySet<string>>,
		publish: (
			inputs: ReadonlyArray<string>,
			args: ReadonlyArray<string>,
			host: boolean,
		) => Promise<T>,
	): Promise<T>;
}

/**
 * Prepare C bindings for the target and sanitizer of the runtime pack, whose headers
 * they compile against, in the project and environment of `host`, which also runs
 * contracts that compute their value. `inputs` receives what they depend on, also when
 * preparing them fails.
 */
export async function prepareNativeFfi(
	config: ResolvedBuildConfig,
	host: DefinitionHost,
	manifest: string,
	inputs = new FfiInputs(),
): Promise<NativeFfi | undefined> {
	if (Object.keys(config.ffi).length === 0) return undefined;
	const pack = readPackManifest(manifest);
	const runtimeHeaders = PACK_FFI_HEADERS.map((header) => {
		const file = pack.files.find((entry) => entry.path === header);
		if (file === undefined)
			throw new FfiError(
				`${manifest} has no ${header}, which C libraries compile against; prepare the pack again`,
			);
		return file.sha256;
	});
	const compiler = bindingCompiler(pack.target, {
		...host.environment,
		MAL_ASAN: pack.sanitizer === "asan" ? "1" : "0",
		MAL_UBSAN: pack.sanitizer === "ubsan" ? "1" : "0",
		MAL_TSAN: pack.sanitizer === "tsan" ? "1" : "0",
	});
	const { tool, environment, platform, cross, sdk, system } = compiler;
	const prepared = await prepareLibraries(
		config,
		{
			projectRoot: host.projectRoot,
			definitions: host,
			compiler: tool,
			environment,
			platform,
			cross,
			system,
		},
		inputs,
	);
	const modules = new Map(
		prepared.libraries.map(({ plan, unit }) => [
			unit.specifier,
			{
				exports: unit.exports,
				installers: hasBigInts(plan) ? ["bigint"] : [],
				source: new TextEncoder().encode(
					unit.exports
						.map(
							(name, index) =>
								`const binding_${index} = __ffi_${index}(); export { binding_${index} as ${JSON.stringify(name)} };`,
						)
						.join("\n"),
				),
			},
		]),
	);
	const flags = ["-std=c2x", ...ccExtraFlags(environment, platform), "-fPIC"];
	const ownGlibc =
		pack.target === "aarch64-apple-darwin" || cross || system === undefined
			? []
			: newerGlibc(
					{
						archives: prepared.libraries.flatMap(({ library }) =>
							library.linkInputs.flatMap((input) =>
								input.kind === "archive" ? [input.path] : [],
							),
						),
						glibc: pack.linkArgs.flatMap((arg) =>
							typeof arg !== "string" && "file" in arg
								? [path.resolve(path.dirname(manifest), arg.file)]
								: [],
						),
						target: pack.target,
						system,
					},
					inputs,
				);
	const compiled = artifactIdentity({
		bindings: prepared.identity,
		compilation: compilation({ compiler: tool, compileArguments: flags, environment }),
		runtimeHeaders,
	});
	const cache = maligatorCacheDirectory();
	const producer = ffiProducerIdentity("ffi-object", 1);
	/** The object an earlier process compiled from the same inputs, or a new one. */
	const compile = (unit: ExternalTranslationUnit, scratch: string): string => {
		const key = artifactActionKey(producer, { compiled, unit });
		const known = readArtifactAction(cache, "ffi-object", producer, key);
		if (known !== undefined) return artifactOutput(known, "object.o").path;
		const input =
			"path" in unit.source ? unit.source.path : path.join(scratch, `${unit.id}.c`);
		if ("text" in unit.source) writeFileSync(input, unit.source.text);
		const object = path.join(scratch, `${unit.id}.o`);
		const result = spawnSync(
			tool.path,
			toolArguments(tool, [
				...flags,
				...unit.compileArguments,
				"-c",
				input,
				"-o",
				object,
			]),
			{
				cwd: host.projectRoot,
				// Zig's own cache knows the headers an object read, not where one that would
				// win over them was missing, so it would return an old object once that exists.
				env: { ...environment, ZIG_LOCAL_CACHE_DIR: path.join(scratch, "zig") },
				encoding: "utf8",
			},
		);
		if (result.error) throw result.error;
		if (result.status !== 0)
			throw new FfiError(
				`C library translation unit ${unit.id} failed:\n${result.stderr}`,
			);
		// An input that changed meanwhile would file this object under what it held before.
		if (inputs.changed() !== undefined) return object;
		const published = publishArtifactAction(cache, "ffi-object", producer, key, [
			{ name: "object.o", file: object },
		]);
		return artifactOutput(published, "object.o").path;
	};
	return {
		identity: artifactIdentity({
			compiled,
			pack: pack.identity,
			ownGlibc: ownGlibc.map((file) => [file, inputs.digest(file)]),
		}),
		modules,
		changedInput: () => inputs.changed(),
		async link(reached, publish) {
			if (reached.size === 0) return await publish([], [], false);
			const selected = new Map(
				prepared.libraries.flatMap(({ unit }) => {
					const names = reached.get(unit.specifier);
					return names === undefined ? [] : [[unit.installer, names] as const];
				}),
			);
			const { externalUnits, linkInputs, needsHostEventLoop } = nativeLibraryInputs(
				prepared,
				path.join(path.dirname(path.resolve(manifest)), PACK_FFI_INCLUDE),
				selected,
			);
			const scratch = mkdtempSync(path.join(tmpdir(), "mal-ffi-"));
			try {
				const objects = externalUnits.map((unit) => compile(unit, scratch));
				return await publish(
					objects,
					[
						...linkInputs.flatMap((input) =>
							// A pack links glibc itself, and only the names in it are left here.
							platform === "linux" && input.kind === "system"
								? []
								: directLinkArgs(input),
						),
						// Before the pack's: of the libraries with one soname, the linker takes the first.
						...ownGlibc,
						// A distribution's library may need a newer glibc than programs link, which
						// is there wherever that library is.
						...(platform === "linux" &&
						(ownGlibc.length > 0 || linkInputs.some(({ kind }) => kind === "shared"))
							? ["--allow-shlib-undefined"]
							: []),
						...(sdk === undefined
							? []
							: sdkLinkArguments(sdk, path.join(scratch, "sdk"), {
									libraries: linkInputs.flatMap((input) =>
										input.kind === "system" ? [input.name] : [],
									),
									frameworks: linkInputs.flatMap((input) =>
										input.kind === "framework" ? [input.name] : [],
									),
								})),
					],
					needsHostEventLoop,
				);
			} finally {
				rmSync(scratch, { recursive: true, force: true });
			}
		},
	};
}

function directLinkArgs(input: LinkInput): Array<string> {
	switch (input.kind) {
		case "archive":
			return [input.path];
		case "shared":
			return input.directory === undefined
				? [input.path]
				: [input.path, "-rpath", input.directory];
		case "system":
			return [`-l${input.name}`];
		case "framework":
			return ["-framework", input.name];
		case "flag":
			if (input.value === "-pthread") return [];
			return input.value.startsWith("-Wl,")
				? input.value.slice(4).split(",")
				: [input.value];
	}
}

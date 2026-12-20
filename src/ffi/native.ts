import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { artifactDigest, artifactIdentity } from "../artifact-store.ts";
import type { ResolvedBuildConfig } from "../build-config-values.ts";
import { ccExtraFlags } from "../build-flags.ts";
import type { BuildConfigTypeStripper } from "../definition-module.ts";
import { readPackManifest } from "../driver/pack.ts";
import {
	nativeRustTarget,
	requireDevelopmentShimCompiler,
	toolArguments,
} from "../toolchain.ts";
import type { LinkInput } from "./discovery.ts";
import { FfiError } from "./ffi-error.ts";
import { nativeLibraryInputs, prepareLibraries } from "./library.ts";

export interface NativeFfiModule {
	readonly source: Uint8Array;
	readonly exports: ReadonlyArray<string>;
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

/** Prepare C bindings for the same target and sanitizer as the executable. */
export async function prepareNativeFfi(
	config: ResolvedBuildConfig,
	projectRoot: string,
	runtimeDirectory: string,
	manifest: string,
	stripTypes: BuildConfigTypeStripper,
	env: NodeJS.ProcessEnv,
): Promise<NativeFfi | undefined> {
	if (Object.keys(config.ffi).length === 0) return undefined;
	const pack = readPackManifest(manifest);
	const darwin = pack.target === "aarch64-apple-darwin";
	const platform = darwin ? "darwin" : "linux";
	const environment = {
		...env,
		MAL_ASAN: pack.sanitizer === "asan" ? "1" : "0",
		MAL_UBSAN: pack.sanitizer === "ubsan" ? "1" : "0",
		MAL_TSAN: "0",
	};
	const linux = darwin
		? undefined
		: (await import("../../bench/poc/pack/prepare.ts")).linuxPackCompiler(
				pack.target,
				environment,
			);
	Object.assign(environment, linux?.environmentOverrides);
	const cc = linux?.tools.cc ?? requireDevelopmentShimCompiler(environment);
	const targetArgs = darwin
		? [
				"-arch",
				"arm64",
				"-isysroot",
				pack.sdk.path,
				`-mmacosx-version-min=${pack.minimumOs}`,
			]
		: [];
	const compiler = { ...cc, args: [...(cc.args ?? []), ...targetArgs] };
	const prepared = prepareLibraries(config, {
		projectRoot,
		stripTypes,
		compiler,
		environment,
		platform,
		cross: pack.target !== nativeRustTarget(process.platform, process.arch),
	});
	const modules = new Map(
		prepared.libraries.map(({ unit }) => [
			unit.specifier,
			{
				exports: unit.exports,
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
	const flags = ["-std=c2x", ...ccExtraFlags(undefined, environment, platform), "-fPIC"];
	const dependencies = [
		...prepared.dependencyDigests,
		...["mal_ffi.h", "mal_ffi_api.h"].map((header) => {
			const file = path.join(runtimeDirectory, "src/ffi", header);
			return [file, artifactDigest(readFileSync(file))] as const;
		}),
	];
	// The ELF link names glibc's versioned stubs directly. Reuse those inputs
	// when a contract names the same system library by its unversioned -l name.
	const systemLibraries = new Set(
		pack.linkArgs.flatMap((arg) => {
			const name =
				typeof arg !== "string" && "file" in arg
					? /^lib(.+)\.so(?:\.[0-9]+)*$/.exec(path.basename(arg.file))?.[1]
					: undefined;
			return name === undefined ? [] : [name];
		}),
	);
	const identity = artifactIdentity({
		bindings: prepared.identity,
		compiler,
		flags,
		pack: pack.identity,
		runtimeHeaders: dependencies.slice(prepared.dependencyDigests.length),
	});
	return {
		identity,
		modules,
		changedInput() {
			for (const [file, digest] of dependencies) {
				try {
					if (artifactDigest(readFileSync(file)) === digest) continue;
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
				}
				return file;
			}
			return undefined;
		},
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
				runtimeDirectory,
				selected,
				"compiled",
			);
			const scratch = mkdtempSync(path.join(tmpdir(), "mal-ffi-"));
			try {
				const objects = externalUnits.map((unit) => {
					const input =
						"path" in unit.source ? unit.source.path : path.join(scratch, `${unit.id}.c`);
					if ("text" in unit.source) writeFileSync(input, unit.source.text);
					const object = path.join(scratch, `${unit.id}.o`);
					const result = spawnSync(
						compiler.path,
						toolArguments(compiler, [
							...flags,
							...unit.compileArguments,
							"-c",
							input,
							"-o",
							object,
						]),
						{ cwd: projectRoot, env: environment, encoding: "utf8" },
					);
					if (result.error) throw result.error;
					if (result.status !== 0)
						throw new FfiError(
							`C library translation unit ${unit.id} failed:\n${result.stderr}`,
						);
					return object;
				});
				return await publish(
					objects,
					linkInputs.flatMap((input) =>
						input.kind === "system" && systemLibraries.has(input.name)
							? []
							: directLinkArgs(input),
					),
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
			return [input.path, "-rpath", input.directory];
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

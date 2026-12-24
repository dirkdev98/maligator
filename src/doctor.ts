import { accessSync, constants, existsSync, mkdirSync } from "node:fs";
import * as path from "node:path";
import { pinnedLinker } from "#driver/linker";
import { locatePack, RUNTIME_PACK_OVERRIDE } from "./application-build.ts";
import { loadBuildConfig } from "./build-config.ts";
import type { DefinitionHost, ResolvedBuildConfig } from "./build-config.ts";
import { maligatorCacheDirectory } from "./cache-root.ts";
import type { CliInstallation } from "./cli-commands.ts";
import { BUILD_CONFIG_NAME } from "./cli-init.ts";
import type { CliCommand } from "./cli.ts";
import { PACK_TARGETS, readPack } from "./driver/pack.ts";
import type { PackTarget } from "./driver/pack.ts";
import { bindingCompiler } from "./ffi/compiler.ts";
import type { BindingCompiler } from "./ffi/compiler.ts";
import { loadLibraryContract } from "./ffi/contract.ts";
import { resolveLibrary } from "./ffi/discovery.ts";
import { FfiInputs } from "./ffi/inputs.ts";
import { linkerDownload, linkerHost } from "./linker-release.ts";
import {
	formatToolchainReport,
	inspectToolchain,
	nativeRustTarget,
} from "./toolchain.ts";

interface Finding {
	readonly part: string;
	/** What was found, or what is wrong and what to do about it. */
	readonly detail: string;
	readonly ok: boolean;
	/** Whether this project can't build without it. */
	readonly needed: boolean;
}

interface DoctorReport {
	readonly findings: ReadonlyArray<Finding>;
	/** In a checkout, the tools that prepare its runtime packs. */
	readonly toolchain?: string;
	readonly ready: boolean;
}

/** Checks one part, whose failure is an error that says what to do. */
async function check<Value>(
	findings: Array<Finding>,
	part: string,
	needed: boolean,
	find: () =>
		| Promise<{ value: Value; detail: string }>
		| { value: Value; detail: string },
): Promise<Value | undefined> {
	try {
		const { value, detail } = await find();
		findings.push({ part, detail, ok: true, needed });
		return value;
	} catch (error) {
		if (!(error instanceof Error)) throw error;
		const detail = error.message
			.replaceAll(/:\n\s*- /g, ": ")
			.replaceAll(/\n\s*- /g, "; ")
			.replaceAll(/\s*\n\s*/g, " ");
		findings.push({ part, detail, ok: false, needed });
		return undefined;
	}
}

/** Checks what builds use, without preparing or downloading any of it. */
export async function inspectInstallation(
	command: Extract<CliCommand, { kind: "doctor" }>,
	installation: CliInstallation,
	host: DefinitionHost,
): Promise<DoctorReport> {
	const { environment } = host;
	const { repositoryRoot } = installation;
	const findings: Array<Finding> = [];
	const own = nativeRustTarget(process.platform, process.arch);
	const requested = command.target ?? own;
	const target = PACK_TARGETS.find((candidate) => candidate === requested);

	await check(findings, "Linker", true, () => {
		if (repositoryRoot === undefined) {
			const file = pinnedLinker().path;
			if (!isExecutable(file))
				throw new Error(`${file} is missing or not executable; install Maligator again`);
			return { value: file, detail: file };
		}
		const download = linkerDownload(
			linkerHost(),
			path.join(repositoryRoot, ".cache/linker"),
		);
		return {
			value: download.executable,
			detail: isExecutable(download.executable)
				? download.executable
				: `the first build downloads it from ${download.url}`,
		};
	});

	await check(findings, "Cache", true, () => {
		const directory = maligatorCacheDirectory(undefined, environment);
		try {
			mkdirSync(directory, { recursive: true });
			accessSync(directory, constants.W_OK);
		} catch {
			throw new Error(
				`${directory} is not writable; set MALIGATOR_CACHE_DIR to a directory that is`,
			);
		}
		return { value: directory, detail: directory };
	});

	const config = await check(findings, "Build config", true, async () => {
		const value = await loadBuildConfig(undefined, host);
		const file = path.join(host.projectRoot, BUILD_CONFIG_NAME);
		return { value, detail: existsSync(file) ? "valid" : "none, so defaults apply" };
	});

	if (target === undefined) {
		findings.push({
			part: "Target",
			detail: `no programs are built for ${requested ?? `${process.platform} ${process.arch}`}; pass --target with one of ${PACK_TARGETS.join(", ")}`,
			ok: false,
			needed: true,
		});
		return { findings, ready: false };
	}

	let toolchain: ReturnType<typeof inspectToolchain> | undefined;
	if (repositoryRoot !== undefined && !environment[RUNTIME_PACK_OVERRIDE]) {
		toolchain = inspectToolchain({
			env: environment,
			rustDir: path.join(repositoryRoot, "runtime/rust"),
			// Linux packs compile with Zig on every host, and the macOS pack with the host's Clang.
			target: target === "aarch64-apple-darwin" && target === own ? undefined : target,
		});
	} else await checkRuntimes(findings, target, config, host);

	const libraries = Object.keys(config?.ffi ?? {}).sort();
	const compiler = await check(findings, "C compiler", libraries.length > 0, () => {
		const found = bindingCompiler(target, environment);
		return { value: found, detail: `${found.tool.version} (${found.tool.path})` };
	});
	if (config !== undefined && compiler !== undefined)
		for (const name of libraries)
			await checkLibrary(findings, name, config, compiler, host);

	return {
		findings,
		...(toolchain === undefined
			? {}
			: {
					toolchain: formatToolchainReport(
						toolchain,
						toolchain.platform ?? process.platform,
						command.verbose,
					),
				}),
		ready:
			findings.every(({ ok, needed }) => ok || !needed) &&
			(toolchain === undefined || toolchain.toolchain !== undefined),
	};
}

function isExecutable(file: string): boolean {
	try {
		accessSync(file, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

/** The runtime this project links, and the ones that other settings of `eval` would. */
async function checkRuntimes(
	findings: Array<Finding>,
	target: PackTarget,
	config: ResolvedBuildConfig | undefined,
	host: DefinitionHost,
): Promise<void> {
	const own = config?.engine ?? {};
	const usesEval = config?.engine.eval === true;
	const installed = target === nativeRustTarget(process.platform, process.arch);
	for (const { part, engine, needed } of [
		{ part: `Runtime for ${target}`, engine: own, needed: true },
		...(installed
			? [
					{
						part: usesEval ? "Runtime without eval" : "Runtime with eval",
						engine: { eval: !usesEval },
						needed: false,
					},
				]
			: []),
	])
		await check(findings, part, needed, async () => {
			const manifest = await locatePack(host, target, engine);
			readPack(manifest);
			return { value: manifest, detail: path.dirname(manifest) };
		});
}

async function checkLibrary(
	findings: Array<Finding>,
	name: string,
	config: ResolvedBuildConfig,
	compiler: BindingCompiler,
	host: DefinitionHost,
): Promise<void> {
	await check(findings, `C library ${name}`, true, async () => {
		const { contract } = await loadLibraryContract(name, config.ffi[name]!, host);
		const library = resolveLibrary(contract, { ...compiler, inputs: new FfiInputs() });
		const found =
			library.method === "pkg-config"
				? `pkg-config ${library.package} ${library.version}, ${library.link}`
				: library.method === "paths"
					? `${library.link}, from its paths`
					: "from its sources";
		return { value: library, detail: found };
	});
}

export function formatDoctorReport({ findings, toolchain, ready }: DoctorReport): string {
	return [
		...findings.map(({ part, detail, ok, needed }) => {
			const mark = ok ? "ok" : needed ? "missing" : "optional";
			return `[${mark}] ${part}: ${detail}`;
		}),
		...(toolchain === undefined ? [] : ["", toolchain, ""]),
		ready ? "This project can build." : "This project can't build yet.",
	].join("\n");
}

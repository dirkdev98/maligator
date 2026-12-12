import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { collectEmbeddedAssets, embedDeclarationsOf } from "./assets.ts";
import { createBuildArtifact } from "./build-artifact.ts";
import { buildDerivationFromConfig, resolveBuildConfig } from "./build-config.ts";
import type { ResolvedBuildConfig } from "./build-config.ts";
import { normalizeNativeFeatures, selectNativeBuildPlan } from "./build-flags.ts";
import { maligatorCacheDirectory } from "./cache-root.ts";
import { ensureCompilerWire } from "./compiler-bake.ts";
import { compilerProducerDigestsForRoot } from "./compiler-cache-identity.ts";
import { stripCompactTypes } from "./compiler/frontend/compact-type-strip.ts";
import { loadEntrypointAndRunSemanticAnalysis } from "./compiler/frontend/semantic-program.ts";
import type {
	CompileCoreOptions,
	CompileCorePhase,
} from "./compiler/pipeline/compile-core-common.ts";
import { constructSemanticProgramCore } from "./compiler/pipeline/compile-core-common.ts";
import { compileConstructedCoreToProgramImage } from "./compiler/pipeline/compile-core.ts";
import { workerRootEntries } from "./compiler/pipeline/compile-worker-images.ts";
import { compilerProgramFactsFromConfig } from "./compiler/shared/compiler-facts.ts";
import { emitProgramTranslationUnits } from "./compiler/target/emit-program-image.ts";
import { emitWorkerRegistryTranslationUnit } from "./compiler/target/emit-worker-images.ts";
import type { ProgramImage } from "./compiler/target/program-image.ts";
import { FrontendCompilationSession } from "./frontend-cache.ts";
import { buildLocalBinary } from "./local-build.ts";
import { resolveNativeBuildContext } from "./native-build-context.ts";
import type { ProgramProfileRequest } from "./native-profile.ts";
import { portableEvalCompilerBake } from "./portable-compiler-bake.ts";
import { prepareProfile } from "./profile-artifact.ts";
import type { PreparedProfile } from "./profile-artifact.ts";
import { requireToolchain } from "./toolchain.ts";
import { MALIGATOR_VERSION } from "./version.ts";

/**
 * The product CLI's own build. It embeds files the product builder writes, through
 * aliases its asset declarations name (src/product-assets.mts).
 */
export function productCliConfig(
	compilerWirePath: string,
	compilerProducerDigestsPath: string,
): ResolvedBuildConfig {
	return resolveBuildConfig({
		modules: {
			aliases: {
				"maligator-product:compiler-wire": path.resolve(compilerWirePath),
				"maligator-product:compiler-producers": path.resolve(compilerProducerDigestsPath),
			},
		},
		engine: {
			primordials: "locked",
			eval: true,
			realms: true,
			regexp: true,
			intl: { enabled: false },
		},
	});
}

export interface BuildProductCliOptions {
	repositoryRoot: string;
	outDir: string;
	name?: string;
	target?: string;
	production?: boolean;
	artifactDirectory?: string;
	/**
	 * Instrument the CLI itself, and prepare `<binary>.profile.jsonl` for captures of
	 * its runs. Sampling records stacks; compiler mode records exact site counters.
	 */
	profile?: PreparedProfile["mode"];
	/** The clang profile of a production build, or instrumentation to record one. */
	pgo?: ProgramProfileRequest;
	onProgress?: (message: string) => void;
}

/** Build the redistributable CLI and bake all resources it needs outside the checkout. */
export function buildProductCli(options: BuildProductCliOptions): string {
	const progress = options.onProgress ?? (() => {});
	const repositoryRoot = path.resolve(options.repositoryRoot);
	const sourceDirectory = path.join(repositoryRoot, "src");
	const outDir = path.resolve(options.outDir);
	const runtimeDirectory = path.join(repositoryRoot, "runtime");
	const compilerWirePath = path.join(outDir, "compiler.malw");
	mkdirSync(outDir, { recursive: true });
	progress("preparing the embedded eval compiler");
	copyFileSync(
		ensureCompilerWire(portableEvalCompilerBake(sourceDirectory)),
		compilerWirePath,
	);
	const compilerProducerDigestsPath = path.join(outDir, "compiler-producers.json");
	writeFileSync(
		compilerProducerDigestsPath,
		`${JSON.stringify(
			compilerProducerDigestsForRoot(sourceDirectory, maligatorCacheDirectory()),
		)}\n`,
	);
	const production = options.production ?? true;
	const config = productCliConfig(compilerWirePath, compilerProducerDigestsPath);
	const baseDerivation = buildDerivationFromConfig(config);
	progress("selecting the native toolchain");
	const toolchain = requireToolchain({
		needsCxx: baseDerivation.features.cargoFeatures.includes("url"),
		rustDir: path.join(runtimeDirectory, "rust"),
		target: options.target,
	});
	const plan = selectNativeBuildPlan(
		toolchain,
		!production
			? "development"
			: options.profile === undefined
				? "production"
				: "profile",
	);
	const compilerBake = { kind: "prebuilt" as const, path: compilerWirePath };
	const { units: cSource, definition } = emitProductCliTranslationUnits(
		repositoryRoot,
		outDir,
		config,
		options.profile !== undefined,
		progress,
	);
	progress("product CLI translation units ready");
	const derivation =
		options.profile === undefined
			? baseDerivation
			: {
					features: normalizeNativeFeatures({
						...baseDerivation.features,
						profileEnabled: true,
					}),
					cacheSuffix:
						baseDerivation.cacheSuffix === ""
							? "profile"
							: `${baseDerivation.cacheSuffix}-profile`,
				};
	const context = resolveNativeBuildContext({
		toolchain,
		plan,
		runtimeDirectory,
		features: { ...derivation.features, developmentApiEnabled: true },
		compilerBake,
		programProfile: options.pgo,
		onCacheEvent: (event) =>
			progress(`${event.artifact} cache ${event.hit ? "hit" : "miss"}: ${event.path}`),
	});
	const executableName = options.name ?? "maligator";
	progress("linking the product CLI");
	const { binaryPath, measurements } = buildLocalBinary({
		context,
		name: executableName,
		cSource,
		verbose: false,
		mainFile: path.join(runtimeDirectory, "host_main.c"),
		outDir,
		cacheSuffix: derivation.cacheSuffix,
		binaryCacheStage: "product-cli-binary",
	});
	const rebuilt = measurements.objects.filter(({ cache }) => cache === "miss").length;
	progress(
		`product CLI native objects: rebuilt ${rebuilt} of ${measurements.objects.length}; link ${measurements.linkCache} in ${(measurements.linkDurationMs / 1000).toFixed(2)} s`,
	);
	if (options.artifactDirectory !== undefined) {
		progress("creating the deployable artifact");
		createBuildArtifact({
			binaryPath,
			directory: options.artifactDirectory,
			executableName,
			licensePaths: [
				path.join(repositoryRoot, "LICENSE"),
				path.join(repositoryRoot, "THIRD_PARTY_NOTICES.md"),
			],
			version: MALIGATOR_VERSION,
			target: toolchain.rustTarget,
			production,
		});
	}
	if (options.profile !== undefined)
		prepareProfile(binaryPath, definition, options.profile);
	progress(`product CLI ready: ${binaryPath}`);
	return binaryPath;
}

/** Emit the product image and stage the asset bytes referenced by its C sources. */
export function emitProductCliTranslationUnits(
	repositoryRoot: string,
	outDir: string,
	config: ResolvedBuildConfig,
	profile = false,
	progress: (message: string) => void = () => {},
): {
	units: ReturnType<typeof emitProgramTranslationUnits>;
	definition: ProgramImage;
} {
	progress("analyzing and compiling the product CLI");
	const runPhase = <T>(phase: CompileCorePhase, run: () => T): T => {
		progress(`product CLI ${phase}`);
		const result = run();
		progress(`product CLI ${phase} complete`);
		return result;
	};
	const coreOptions: CompileCoreOptions = {
		facts: compilerProgramFactsFromConfig(config),
		profile,
		runPhase,
	};
	let workerEntries: ReturnType<typeof workerRootEntries> = [];
	const definition = compileConstructedCoreToProgramImage(
		// The semantic program dies with this frame, before Core optimization.
		() => {
			const semantic = loadEntrypointAndRunSemanticAnalysis(
				path.join(repositoryRoot, "src/product-cli-entry.mts"),
				{
					buildConfig: config,
					stripTypes: stripCompactTypes,
					embedLogicalPath: (specifier, resolved) => {
						if (config.modules.aliases[specifier] === resolved) return specifier;
						const relative = path.relative(repositoryRoot, resolved);
						if (
							path.isAbsolute(relative) ||
							relative === ".." ||
							relative.startsWith(`..${path.sep}`)
						)
							throw new Error(`Product asset is outside the checkout: ${resolved}`);
						return `./${relative.split(path.sep).join("/")}`;
					},
				},
			);
			workerEntries = workerRootEntries(semantic.graph ?? {});
			return constructSemanticProgramCore(semantic, coreOptions, runPhase);
		},
		coreOptions,
		runPhase,
	);
	progress("embedding product CLI assets");
	const declarations = embedDeclarationsOf([definition.runtime]).sort((left, right) =>
		left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
	);
	const assets = collectEmbeddedAssets(declarations, {
		cacheDirectory: outDir,
		session: new FrontendCompilationSession(),
	});
	const compilerWirePath = config.modules.aliases["maligator-product:compiler-wire"];
	const compilerWireName = declarations.find(
		(declaration) => declaration.kind === "file" && declaration.path === compilerWirePath,
	)?.name;
	const compilerWire = assets.find((asset) => asset.name === compilerWireName);
	if (compilerWire === undefined)
		throw new Error("The product CLI must embed the compiler wire it bakes");
	// The baked eval compiler already links these bytes; the asset reuses that symbol.
	compilerWire.files[0]!.embeddedSymbol = "mal_compiler_wire_data";
	progress("emitting the product CLI translation units");
	return {
		units: [
			...emitProgramTranslationUnits(definition, {
				sourcePath: (file) =>
					path.isAbsolute(file)
						? path.relative(repositoryRoot, file).split(path.sep).join("/")
						: file,
				compiled: true,
				assets,
				assetEmbedPath: (file) => path.relative(outDir, file).split(path.sep).join("/"),
				toolchainBridge: true,
			}),
			emitWorkerRegistryTranslationUnit(
				workerEntries.map((entry) => ({
					entry,
					imageSymbol: "mal_runtime_image",
				})),
			),
		],
		definition,
	};
}

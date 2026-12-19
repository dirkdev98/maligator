import { spawnSync } from "node:child_process";
import { hash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	truncateSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { resolveBuildConfig } from "../../src/build-config.ts";
import { compileBuildFrontend } from "../../src/build-frontend-cache.ts";
import {
	BUILD_FRONTEND_DIRECTORY,
	createCacheArtifactScope,
	releaseCacheArtifactScope,
	withCacheArtifactScope,
} from "../../src/cache-management.ts";
import {
	stripCompactTypes,
	TYPE_STRIPPER_IDENTITY,
} from "../../src/compiler/frontend/compact-type-strip.ts";
import { compileEntrypoint } from "../../src/compiler/pipeline/compile-program.ts";
import type { CompilerDiagnostic } from "../../src/compiler/shared/compiler-diagnostics.ts";
import { emitProgramTranslationUnits } from "../../src/compiler/target/emit-program-image.ts";
import type { ProgramImage } from "../../src/compiler/target/program-image.ts";
import { FrontendCompilationSession } from "../../src/frontend-cache.ts";
import {
	nativeRenderKeyRequest,
	openNativeRenderCache,
} from "../../src/native-render-cache.ts";
import { editEntrypoint, editProject, editTypedLeaf } from "./edit-project.ts";
import type { EditStripper, ProjectEdit } from "./edit-project.ts";

type FileChange = NonNullable<ProjectEdit["change"]>;

interface BuildRequest {
	entrypoint: string;
	cacheDirectory: string;
	conditions: Array<string>;
	upgraded: boolean;
	stripper: EditStripper;
	runner?: string;
}

interface WireRun {
	exitCode: number | null;
	signal: string | null;
	stdout: string;
	stderr: string;
}

interface Built {
	kind: "built";
	cache: "hit" | "miss";
	fragmentHits: number;
	diagnostics: Array<CompilerDiagnostic>;
	wire: string;
	artifacts: Array<{ path: string; digest: string; size: number; bytes: string }>;
	run?: WireRun;
}

type Outcome = Built | { kind: "compile-error"; diagnostic: string };

/** A native build's emitted C translation units, by id with a digest of their text. */
type UnitsOutcome =
	| { kind: "units"; units: Array<{ id: string; digest: string }> }
	| { kind: "compile-error"; diagnostic: string };

export function editBuildConfig(conditions: Array<string> = []) {
	return resolveBuildConfig({
		modules: { conditions },
		engine: {
			primordials: "locked",
			eval: false,
			realms: false,
			intl: { enabled: false },
		},
	});
}

const childTimeout = 30_000;

function runWires(runner: string, entrypoint: string, wires: Array<string>): WireRun {
	const result = spawnSync(
		runner,
		["--maligator-internal-run-wires", String(wires.length), entrypoint, ...wires],
		{
			cwd: dirname(entrypoint),
			encoding: "utf8",
			env: { ...process.env, TZ: "UTC", LC_ALL: "C", NO_COLOR: "1" },
			timeout: childTimeout,
			maxBuffer: 1024 * 1024,
		},
	);
	if (result.error !== undefined) throw result.error;
	return {
		exitCode: result.status,
		signal: result.signal,
		stdout: result.stdout,
		stderr: result.stderr,
	};
}

function frontendOptions(
	request: BuildRequest,
	session: FrontendCompilationSession | undefined,
	interpreted: boolean,
): Parameters<typeof compileBuildFrontend>[0] {
	const { entrypoint, cacheDirectory, conditions, upgraded, stripper } = request;
	const identity = upgraded
		? TYPE_STRIPPER_IDENTITY
		: `${TYPE_STRIPPER_IDENTITY}:edits-prior-release`;
	const typedLeaf = join(dirname(entrypoint), editTypedLeaf);
	const stripTypes =
		stripper === "compact"
			? stripCompactTypes
			: (source: string, file: string) => {
					const stripped = stripCompactTypes(source, file);
					return stripper === "suspending" && file === typedLeaf
						? `${stripped}\nawait 0;\n`
						: stripped;
				};
	return {
		entrypoint,
		config: editBuildConfig(conditions),
		stripTypes,
		stripperIdentity: stripper === "compact" ? identity : `${identity}:${stripper}`,
		cacheDirectory,
		session,
		optimization: "development",
		relocatable: true,
		interpreted,
	};
}

function observeBuild(
	request: BuildRequest,
	session?: FrontendCompilationSession,
): Outcome {
	const { entrypoint, cacheDirectory, runner } = request;
	const scope = createCacheArtifactScope(cacheDirectory);
	try {
		return withCacheArtifactScope(scope, (): Outcome => {
			let observation: Built;
			let paths: Array<string>;
			try {
				const built = compileBuildFrontend(frontendOptions(request, session, true));
				const wire = Buffer.from(built.wire).toString("base64");
				const runtimeArtifacts = built.runtimeArtifacts;
				paths = runtimeArtifacts.map((artifact) => artifact.path);
				observation = {
					kind: "built",
					cache: built.cache,
					fragmentHits: built.fragmentArtifacts?.hits ?? 0,
					diagnostics: built.diagnostics,
					wire,
					artifacts: runtimeArtifacts.map(({ path, digest, size }) => ({
						path: relative(cacheDirectory, path),
						digest,
						size,
						bytes: readFileSync(path).toString("base64"),
					})),
				};
			} catch (error) {
				return { kind: "compile-error", diagnostic: String(error) };
			}
			if (runner !== undefined) observation.run = runWires(runner, entrypoint, paths);
			return observation;
		});
	} finally {
		releaseCacheArtifactScope(scope);
	}
}

/**
 * The C a native build of the same request emits. A cache that restores a stale
 * frontend or a reused lowering shows up here even when the wire stays equal.
 */
function observeUnits(
	request: BuildRequest,
	session?: FrontendCompilationSession,
): UnitsOutcome {
	const scope = createCacheArtifactScope(request.cacheDirectory);
	try {
		return withCacheArtifactScope(scope, (): UnitsOutcome => {
			try {
				const built = compileBuildFrontend(frontendOptions(request, session, false));
				return {
					kind: "units",
					units: emitProgramTranslationUnits(built.programImage).map((unit) => ({
						id: unit.id,
						digest: hash("sha256", unit.sourceChunks.join(""), "hex"),
					})),
				};
			} catch (error) {
				return { kind: "compile-error", diagnostic: String(error) };
			}
		});
	} finally {
		releaseCacheArtifactScope(scope);
	}
}

/**
 * The C an image emits with a render store that earlier steps filled, next to the C
 * the same image emits without it. Restored renders must leave every unit equal.
 */
type RenderStoreOutcome =
	| {
			kind: "units";
			stored: Array<{ id: string; digest: string }>;
			plain: Array<{ id: string; digest: string }>;
			restored: number;
			damaged: number;
	  }
	| { kind: "compile-error"; diagnostic: string };

function unitDigests(
	image: ProgramImage,
	store?: Parameters<typeof emitProgramTranslationUnits>[1],
) {
	return emitProgramTranslationUnits(image, store).map((unit) => ({
		id: unit.id,
		digest: hash("sha256", unit.sourceChunks.join(""), "hex"),
	}));
}

function observeRenderStore(
	request: BuildRequest,
	directory: string,
): RenderStoreOutcome {
	const keys = nativeRenderKeyRequest();
	let image: ProgramImage;
	try {
		image = compileEntrypoint(request.entrypoint, {
			stripTypes: frontendOptions(request, undefined, false).stripTypes,
			buildConfig: editBuildConfig(request.conditions),
			optimization: "full",
			nativeFunctionKeys: keys.request,
		});
	} catch (error) {
		return { kind: "compile-error", diagnostic: String(error) };
	}
	const received = keys.result();
	if (received === undefined) throw new Error("the render store arm received no keys");
	const store = openNativeRenderCache({ directory, ...received });
	const stored = unitDigests(image, { nativeRenderStore: store });
	store.flush();
	const { counts, damaged } = store.stats();
	return {
		kind: "units",
		stored,
		plain: unitDigests(image),
		restored: counts?.restored ?? 0,
		damaged,
	};
}

function observeRenderStoreFreshProcess(
	request: BuildRequest,
	directory: string,
): RenderStoreOutcome {
	const result = spawnSync(
		process.execPath,
		[fileURLToPath(import.meta.url), JSON.stringify(request), directory],
		{ encoding: "utf8", timeout: childTimeout, maxBuffer: 16 * 1024 * 1024 },
	);
	if (result.status !== 0 || result.error !== undefined)
		return {
			kind: "compile-error",
			diagnostic: `Render store subprocess exited ${result.status ?? result.signal}: ${result.stderr}`,
		};
	return JSON.parse(result.stdout) as RenderStoreOutcome;
}

/** Flips a byte in every record of the newest render store segment. */
function damageRenderStore(directory: string): boolean {
	const segments = existsSync(directory)
		? readdirSync(directory)
				.filter((name) => name.endsWith(".seg"))
				.sort()
		: [];
	const newest = segments.at(-1);
	if (newest === undefined) return false;
	const file = join(directory, newest);
	const bytes = readFileSync(file);
	// The table of contents and a 16-byte trailer with the record count end a segment.
	const count = bytes.readUInt32LE(bytes.length - 8);
	const table = bytes.length - 16 - count * 24;
	for (let index = 0; index < count; index++) {
		const entry = table + index * 24;
		const offset = bytes.readUInt32LE(entry + 8);
		const length = bytes.readUInt32LE(entry + 12);
		bytes[offset + (length >> 1)]! ^= 0x5a;
	}
	writeFileSync(file, bytes);
	return count > 0;
}

/** The first emitted unit where a warm native build differs from a cold one. */
function unitDifference(warm: UnitsOutcome, cold: UnitsOutcome): string | undefined {
	if (warm.kind !== "units" || cold.kind !== "units")
		return isDeepStrictEqual(warm, cold) ? undefined : "native compile outcome";
	const length = Math.max(warm.units.length, cold.units.length);
	for (let index = 0; index < length; index++) {
		const actual = warm.units[index];
		const expected = cold.units[index];
		if (actual?.id !== expected?.id || actual?.digest !== expected?.digest)
			return `C unit ${expected?.id ?? actual?.id}`;
	}
	return undefined;
}

function observeFreshProcess(request: BuildRequest): Outcome {
	const result = spawnSync(
		process.execPath,
		[fileURLToPath(import.meta.url), JSON.stringify(request)],
		{ encoding: "utf8", timeout: childTimeout, maxBuffer: 16 * 1024 * 1024 },
	);
	if (result.error !== undefined)
		return { kind: "compile-error", diagnostic: String(result.error) };
	if (result.status !== 0)
		return {
			kind: "compile-error",
			diagnostic: `Edit frontend subprocess exited ${result.status ?? result.signal}: ${result.stderr}`,
		};
	return JSON.parse(result.stdout) as Outcome;
}

if (import.meta.main) {
	const request = JSON.parse(process.argv[2]!) as BuildRequest;
	const renderStore = process.argv[3];
	process.stdout.write(
		JSON.stringify(
			renderStore === undefined
				? observeBuild(request)
				: observeRenderStore(request, renderStore),
		),
	);
}

function put(root: string, change: FileChange) {
	const file = join(root, change.file);
	if ("source" in change) {
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, change.source);
	} else {
		rmSync(file, { force: true });
		if ("link" in change)
			symlinkSync(resolve(dirname(file), change.link), file, "junction");
	}
}

function damageRecord(
	cache: string,
	kind: NonNullable<ProjectEdit["damage"]>,
	previous: Outcome,
) {
	if (previous.kind !== "built") return undefined;
	let file: string;
	if (kind === "wire") {
		file = resolve(cache, previous.artifacts.at(-1)!.path);
	} else {
		const entries = join(cache, BUILD_FRONTEND_DIRECTORY, "entries");
		const [entry] = readdirSync(entries);
		const [manifest] = readdirSync(join(entries, entry!));
		file = join(entries, entry!, manifest!);
	}
	const local = relative(cache, file);
	if (local.startsWith(".."))
		throw new Error(`Cache record escaped the edit run: ${file}`);
	const original = readFileSync(file);
	truncateSync(file, Math.floor(original.length / 2));
	return { file, original };
}

function withEmptyCache<T>(cache: string, use: () => T): T {
	const saved = `${cache}-saved`;
	if (existsSync(cache)) renameSync(cache, saved);
	try {
		return use();
	} finally {
		rmSync(cache, { force: true, recursive: true });
		if (existsSync(saved)) renameSync(saved, cache);
	}
}

function summarize(outcome: Outcome): unknown {
	if (outcome.kind === "compile-error") return outcome;
	return {
		wire: hash("sha256", Buffer.from(outcome.wire, "base64"), "hex"),
		artifacts: outcome.artifacts.map(({ bytes, ...artifact }) => ({
			...artifact,
			actual: hash("sha256", Buffer.from(bytes, "base64"), "hex"),
		})),
		diagnostics: outcome.diagnostics,
		run: outcome.run,
		cache: outcome.cache,
	};
}

function difference(actual: Outcome, cold: Outcome): string | undefined {
	if (actual.kind !== cold.kind) return "compile outcome";
	if (actual.kind === "compile-error" || cold.kind === "compile-error")
		return isDeepStrictEqual(actual, cold) ? undefined : "compile diagnostic";
	if (actual.wire !== cold.wire) return "wire bytes";
	if (!isDeepStrictEqual(actual.artifacts, cold.artifacts)) return "runtime artifacts";
	if (!isDeepStrictEqual(actual.diagnostics, cold.diagnostics)) return "diagnostics";
	if (!isDeepStrictEqual(actual.run, cold.run)) return "runtime output";
	return undefined;
}

export interface EditFinding {
	step: number;
	edit: string;
	arm:
		| "retained"
		| "fresh-process"
		| "cold"
		| "render-store"
		| "render-store-fresh-process";
	difference: string;
	actual: unknown;
	cold?: unknown;
}

export interface EditSequenceOptions {
	runner?: string;
	freshEvery?: number;
	steps?: ReadonlyArray<number>;
}

export function runEditSequence(seed: number, options: EditSequenceOptions = {}) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "maligator-edit-fuzz-")));
	const cacheDirectory = join(root, "cache");
	// Outside the build cache, so the cold arms that swap it out keep the store.
	const renderStoreDirectory = join(root, "render-store");
	const entrypoint = join(root, editEntrypoint);
	const session = new FrontendCompilationSession();
	const project = editProject(seed);
	const selected = options.steps ?? project.edits.map((_, i) => i + 1);
	const findings: Array<EditFinding> = [];
	const counts = {
		edits: 0,
		wireRuns: 0,
		freshBuilds: 0,
		freshFrontendHits: 0,
		freshFragmentHits: 0,
		frontendHits: 0,
		fragmentHits: 0,
		duplicateDiagnostics: 0,
		warningBuilds: 0,
		damagedRecords: 0,
		cUnits: 0,
		renderStoreBuilds: 0,
		renderStoreRestored: 0,
		renderStoreFreshBuilds: 0,
		renderStoreDamaged: 0,
		renderStoreDamagedMisses: 0,
	};
	const coverage: Record<string, number> = {};
	let conditions: Array<string> = [];
	let upgraded = false;
	let stripper: EditStripper = "compact";
	let duplicate = false;
	let previous: Outcome = { kind: "compile-error", diagnostic: "" };
	try {
		for (const [file, source] of Object.entries(project.initialFiles))
			put(root, { file, source });
		put(root, project.initialLink);
		for (const step of [0, ...selected]) {
			const edit = step === 0 ? { name: "initial" } : project.edits[step - 1];
			if (edit === undefined) throw new Error(`Unknown edit step ${step}`);
			if (step !== 0) counts.edits++;
			coverage[edit.name] = (coverage[edit.name] ?? 0) + 1;
			if (edit.change !== undefined) {
				put(root, edit.change);
				session.invalidate(join(root, edit.change.file));
			}
			conditions = edit.conditions ?? conditions;
			upgraded = edit.upgraded ?? upgraded;
			stripper = edit.stripper ?? stripper;
			duplicate = edit.duplicate ?? duplicate;
			const damaged = edit.damage && damageRecord(cacheDirectory, edit.damage, previous);
			const freshTurn = step / (options.freshEvery ?? Infinity);
			const fresh = freshTurn > 0 && Number.isInteger(freshTurn);
			const request = {
				entrypoint,
				cacheDirectory,
				conditions,
				upgraded,
				stripper,
				runner: options.runner,
			};
			// Alternate between checking prior records after an edit and restoring a
			// ready image. Copying the files changes their inode-based cache identities.
			const freshFirst = fresh && freshTurn % 2 === 1;
			const before = freshFirst ? observeFreshProcess(request) : undefined;
			const warm = observeBuild(request, session);
			const restarted = fresh ? (before ?? observeFreshProcess(request)) : undefined;
			previous = warm;
			if (warm.kind === "built") {
				if (warm.cache === "hit") counts.frontendHits++;
				counts.fragmentHits += warm.fragmentHits;
			}
			// Linked images can encode synthetic roots under the cache path.
			// Swap directories so the empty cache uses that same absolute path.
			const cold = withEmptyCache(cacheDirectory, () => observeBuild(request));
			if (cold.kind === "built" && cold.diagnostics.length > 0) counts.warningBuilds++;
			if (warm.kind === "built" && warm.run !== undefined) counts.wireRuns++;
			if (cold.kind === "built" && cold.run !== undefined) counts.wireRuns++;
			const record = (arm: EditFinding["arm"], mismatch: string, outcome: Outcome) =>
				findings.push({
					step,
					edit: edit.name,
					arm,
					difference: mismatch,
					actual: summarize(outcome),
					cold: arm === "cold" ? undefined : summarize(cold),
				});
			const compare = (arm: "retained" | "fresh-process", outcome: Outcome) => {
				const mismatch = difference(outcome, cold);
				if (mismatch !== undefined) record(arm, mismatch, outcome);
			};
			compare("retained", warm);
			const warmUnits = observeUnits(request, session);
			const coldUnits = withEmptyCache(cacheDirectory, () => observeUnits(request));
			if (coldUnits.kind === "units") counts.cUnits += coldUnits.units.length;
			const unitMismatch = unitDifference(warmUnits, coldUnits);
			if (unitMismatch !== undefined)
				findings.push({
					step,
					edit: edit.name,
					arm: "retained",
					difference: unitMismatch,
					actual: warmUnits,
					cold: coldUnits,
				});
			if (edit.damage !== undefined && damageRenderStore(renderStoreDirectory))
				counts.renderStoreDamaged++;
			const checkRenderStore = (
				arm: "render-store" | "render-store-fresh-process",
				outcome: RenderStoreOutcome,
			) => {
				if (outcome.kind !== "units") return;
				if (arm === "render-store") {
					counts.renderStoreBuilds++;
					counts.renderStoreRestored += outcome.restored;
					counts.renderStoreDamagedMisses += outcome.damaged;
				} else counts.renderStoreFreshBuilds++;
				const mismatch = unitDifference(
					{ kind: "units", units: outcome.stored },
					{ kind: "units", units: outcome.plain },
				);
				if (mismatch !== undefined)
					findings.push({
						step,
						edit: edit.name,
						arm,
						difference: mismatch,
						actual: outcome.stored,
						cold: outcome.plain,
					});
			};
			checkRenderStore("render-store", observeRenderStore(request, renderStoreDirectory));
			if (fresh)
				checkRenderStore(
					"render-store-fresh-process",
					observeRenderStoreFreshProcess(request, renderStoreDirectory),
				);
			if (
				duplicate &&
				cold.kind === "compile-error" &&
				/already (?:been )?declared|duplicate/i.test(cold.diagnostic)
			) {
				counts.duplicateDiagnostics++;
			} else if (duplicate || cold.kind === "compile-error") {
				record("cold", "unexpected compile outcome", cold);
			} else if (
				cold.run !== undefined &&
				(cold.run.exitCode !== 0 || cold.run.stdout === "")
			) {
				record("cold", "unexpected runtime outcome", cold);
			}
			if (damaged) {
				counts.damagedRecords++;
				if (
					warm.kind === "built" &&
					warm.cache === "hit" &&
					(!existsSync(damaged.file) ||
						!readFileSync(damaged.file).equals(damaged.original))
				)
					record("retained", `unrepaired ${edit.damage} record`, warm);
			}
			if (restarted !== undefined) {
				counts.freshBuilds++;
				if (restarted.kind === "built") {
					if (restarted.run !== undefined) counts.wireRuns++;
					if (restarted.cache === "hit") counts.freshFrontendHits++;
					counts.freshFragmentHits += restarted.fragmentHits;
				}
				compare("fresh-process", restarted);
			}
		}
		return { seed, counts, coverage, findings };
	} finally {
		rmSync(root, { force: true, recursive: true });
	}
}

import { hash } from "node:crypto";
import { lstatSync, readFileSync, rmSync, statSync } from "node:fs";
import * as path from "node:path";
import {
	acceptVerifiedArtifact,
	artifactFileDigest,
	artifactRevisionRejected,
	fileIdentity,
	withArtifactFileLock,
	writeCacheArtifact,
} from "./artifact-store.ts";
import { writeFileAtomically } from "./atomic-file.ts";
import {
	FRONTEND_ARTIFACT_DIRECTORY,
	pinCacheArtifacts,
	recordCacheGrowth,
} from "./cache-management.ts";
import { maligatorCacheDirectory } from "./cache-root.ts";
import { compilerProducerIdentity } from "./compiler-cache-identity.ts";
import { ModuleParseCache } from "./compiler/frontend/module-graph.ts";
import type {
	PersistedModuleLoad,
	PersistedModuleParse,
} from "./compiler/frontend/module-graph.ts";

const MODULE_PARSE_SCHEMA = 4;

export const FRONTEND_CACHE_DIRECTORY = path.join(
	maligatorCacheDirectory(),
	FRONTEND_ARTIFACT_DIRECTORY,
);
export const DEPENDENCY_LOCKFILES = [
	"bun.lock",
	"bun.lockb",
	"npm-shrinkwrap.json",
	"package-lock.json",
	"pnpm-lock.yaml",
	"yarn.lock",
];

export interface FrontendDependencyIdentity {
	path: string;
	size: number;
	mtimeMs: number;
	ctimeMs: number;
	ino: number;
	dev: number;
	digest: string;
}

export interface FrontendArtifactIdentity {
	digest: string;
	path: string;
	size: number;
	mtimeMs: number;
	ctimeMs: number;
	ino: number;
	dev: number;
}

interface FileDigestManifest {
	schema: 1;
	projectRoot: string;
	files: Record<string, FrontendDependencyIdentity>;
}

interface ModuleParseManifest {
	schema: typeof MODULE_PARSE_SCHEMA;
	/** The graph walk that extracted these dependencies. */
	producer: string;
	projectRoot: string;
	parses: Record<string, PersistedModuleParse>;
	loads: Record<string, PersistedModuleLoad>;
}

function readModuleParseManifest(
	file: string,
	producer: string,
	projectRoot: string,
): ModuleParseManifest | undefined {
	try {
		const manifest = JSON.parse(readFileSync(file, "utf-8")) as ModuleParseManifest;
		if (
			manifest.schema !== MODULE_PARSE_SCHEMA ||
			manifest.producer !== producer ||
			manifest.projectRoot !== projectRoot ||
			typeof manifest.parses !== "object" ||
			manifest.parses === null ||
			typeof manifest.loads !== "object" ||
			manifest.loads === null
		) {
			return undefined;
		}
		return manifest;
	} catch {
		return undefined;
	}
}

function validDigest(value: unknown): value is string {
	return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

function readDigestManifest(
	file: string,
	projectRoot: string,
): FileDigestManifest | undefined {
	try {
		const manifest = JSON.parse(readFileSync(file, "utf-8")) as FileDigestManifest;
		if (
			manifest.schema !== 1 ||
			manifest.projectRoot !== projectRoot ||
			typeof manifest.files !== "object" ||
			manifest.files === null
		) {
			return undefined;
		}
		return manifest;
	} catch {
		return undefined;
	}
}

function sameFileIdentity(
	left: FrontendDependencyIdentity,
	right: Omit<FrontendDependencyIdentity, "path" | "digest">,
): boolean {
	return (
		left.size === right.size &&
		left.mtimeMs === right.mtimeMs &&
		left.ctimeMs === right.ctimeMs &&
		left.ino === right.ino &&
		left.dev === right.dev &&
		validDigest(left.digest)
	);
}

export function frontendDependencyUnchanged(
	identity: FrontendDependencyIdentity,
): boolean {
	return revalidateFrontendDependency(identity, undefined);
}

/** Verify the compiled bytes, reusing a prior match for the same filesystem revision. */
export function revalidateFrontendDependency(
	identity: FrontendDependencyIdentity,
	previouslyVerified: FrontendDependencyIdentity | undefined,
): boolean {
	try {
		const before = statSync(identity.path);
		if (!before.isFile() || !sameFileIdentity(identity, before)) return false;
		if (
			previouslyVerified?.path === identity.path &&
			previouslyVerified.digest === identity.digest &&
			sameFileIdentity(previouslyVerified, before)
		)
			return true;
		// Graph text can predate snapshot metadata, so matching stats do not prove the compiled revision.
		return (
			frontendDigest(readFileSync(identity.path)) === identity.digest &&
			sameFileIdentity(identity, statSync(identity.path))
		);
	} catch {
		return false;
	}
}

export function frontendDigest(contents: string | Uint8Array): string {
	return hash("sha256", contents, "hex");
}

export function frontendWirePath(
	digest: string,
	root = FRONTEND_CACHE_DIRECTORY,
): string {
	return path.resolve(root, "artifacts", `${digest}.malw`);
}

/** Compiler-owned ProgramImage artifact; never pass this path to a runtime loader. */
export function frontendCompilerArtifactPath(
	digest: string,
	root = FRONTEND_CACHE_DIRECTORY,
): string {
	return path.resolve(root, "compiler-artifacts", `${digest}.malc`);
}

function artifactIdentityAt(
	digest: string,
	file: string,
	checkRejected = true,
): FrontendArtifactIdentity | undefined {
	try {
		const stats = lstatSync(file);
		if (!stats.isFile()) return undefined;
		if (checkRejected && artifactRevisionRejected(file, stats)) return undefined;
		return {
			digest,
			path: file,
			size: stats.size,
			mtimeMs: stats.mtimeMs,
			ctimeMs: stats.ctimeMs,
			ino: stats.ino,
			dev: stats.dev,
		};
	} catch {
		return undefined;
	}
}

export function frontendArtifactIdentity(
	digest: string,
	root = FRONTEND_CACHE_DIRECTORY,
): FrontendArtifactIdentity | undefined {
	if (!validDigest(digest)) return undefined;
	const file = frontendWirePath(digest, root);
	return pinFrontendArtifact(root, file) ? artifactIdentityAt(digest, file) : undefined;
}

/** `frontendArtifactIdentity` for several wires, pinned together. */
export function frontendArtifactIdentities(
	digests: ReadonlyArray<string>,
	root = FRONTEND_CACHE_DIRECTORY,
): Array<FrontendArtifactIdentity | undefined> {
	const files = digests.map((digest) =>
		validDigest(digest) ? frontendWirePath(digest, root) : undefined,
	);
	if (
		!pinFrontendArtifacts(
			root,
			files.filter((file) => file !== undefined),
		)
	)
		return digests.map(() => undefined);
	return digests.map((digest, index) => {
		const file = files[index];
		return file === undefined ? undefined : artifactIdentityAt(digest, file);
	});
}

export function frontendCompilerArtifactIdentity(
	digest: string,
	root = FRONTEND_CACHE_DIRECTORY,
): FrontendArtifactIdentity | undefined {
	if (!validDigest(digest)) return undefined;
	const file = frontendCompilerArtifactPath(digest, root);
	return pinFrontendArtifact(root, file) ? artifactIdentityAt(digest, file) : undefined;
}

function artifactUnchanged(
	artifact: FrontendArtifactIdentity,
	current: FrontendArtifactIdentity | undefined,
): boolean {
	return (
		current !== undefined &&
		current.path === artifact.path &&
		current.size === artifact.size &&
		current.mtimeMs === artifact.mtimeMs &&
		current.ctimeMs === artifact.ctimeMs &&
		current.ino === artifact.ino &&
		current.dev === artifact.dev
	);
}

export function frontendArtifactUnchanged(
	artifact: FrontendArtifactIdentity,
	root = FRONTEND_CACHE_DIRECTORY,
): boolean {
	return artifactUnchanged(artifact, frontendArtifactIdentity(artifact.digest, root));
}

export function frontendCompilerArtifactUnchanged(
	artifact: FrontendArtifactIdentity,
	root = FRONTEND_CACHE_DIRECTORY,
): boolean {
	return artifactUnchanged(
		artifact,
		frontendCompilerArtifactIdentity(artifact.digest, root),
	);
}

/**
 * Shared coherent filesystem view for builds, tests, and a future watcher.
 * Invalidating one stable file identity makes every frontend consumer observe
 * the same revision while preserving cached digests for unchanged dependencies.
 */
export class FrontendCompilationSession {
	readonly #snapshots = new Map<string, FrontendDependencyIdentity>();
	readonly #moduleParses = new ModuleParseCache();
	#digestManifestPath: string | undefined;
	#digestProjectRoot = "";
	#digestManifest: FileDigestManifest | undefined;
	#parseManifest: { path: string; producer?: string; projectRoot: string } | undefined;
	#digestManifestDirty = false;
	#invalidated = new Set<string>();
	#invalidateAll = false;
	#dependencyInputsInvalidated = false;
	#digestHits = 0;
	#digestMisses = 0;

	/** Attach this session to the shared project cache before reading dependencies. */
	useCacheDirectory(cacheDirectory?: string): void {
		const root = maligatorCacheDirectory(cacheDirectory);
		const projectRoot = path.resolve(process.cwd());
		const file = path.join(
			root,
			"file-digests",
			`${frontendDigest(projectRoot).slice(0, 24)}.json`,
		);
		if (this.#digestManifestPath === file) return;
		if (this.#digestManifestPath !== undefined) {
			throw new Error("a frontend compilation session cannot change cache directories");
		}
		this.#digestManifestPath = file;
		this.#digestProjectRoot = projectRoot;
		this.#parseManifest = {
			path: path.join(
				root,
				"module-parses",
				`${frontendDigest(projectRoot).slice(0, 24)}.json`,
			),
			projectRoot,
		};
	}

	/** Read on first use: a cache hit that only compares recorded identities never needs it. */
	#digests(): FileDigestManifest | undefined {
		if (this.#digestManifest === undefined && this.#digestManifestPath !== undefined) {
			const projectRoot = this.#digestProjectRoot;
			this.#digestManifest = readDigestManifest(
				this.#digestManifestPath,
				projectRoot,
			) ?? {
				schema: 1,
				projectRoot,
				files: {},
			};
		}
		return this.#digestManifest;
	}

	get moduleParses(): ModuleParseCache {
		const manifest = this.#parseManifest;
		if (manifest !== undefined && manifest.producer === undefined) {
			// Whole-image hits validate dependencies without constructing a module graph.
			manifest.producer = compilerProducerIdentity("build-frontend", MODULE_PARSE_SCHEMA);
			const persisted = readModuleParseManifest(
				manifest.path,
				manifest.producer,
				manifest.projectRoot,
			);
			this.#moduleParses.usePersisted(persisted?.parses ?? {}, persisted?.loads ?? {});
		}
		return this.#moduleParses;
	}

	invalidate(file?: string): void {
		if (file === undefined) {
			this.#snapshots.clear();
			this.#moduleParses.invalidate();
			this.#invalidateAll = true;
			this.#dependencyInputsInvalidated = true;
			this.#invalidated.clear();
		} else {
			const resolved = path.resolve(file);
			this.#snapshots.delete(resolved);
			this.#moduleParses.invalidate(resolved);
			this.#invalidated.add(resolved);
			if (
				resolved.split(path.sep).includes("node_modules") ||
				DEPENDENCY_LOCKFILES.includes(path.basename(resolved))
			)
				this.#dependencyInputsInvalidated = true;
		}
	}

	get dependencyInputsInvalidated(): boolean {
		return this.#dependencyInputsInvalidated;
	}

	refreshDependencyInputs(): void {
		this.#dependencyInputsInvalidated = false;
	}

	snapshot(file: string, knownSource?: string): FrontendDependencyIdentity {
		const resolved = path.resolve(file);
		const sourceDigest =
			knownSource === undefined ? undefined : frontendDigest(knownSource);
		const cached = this.#snapshots.get(resolved);
		if (
			cached !== undefined &&
			(sourceDigest === undefined || cached.digest === sourceDigest)
		)
			return cached;
		const stats = statSync(resolved);
		if (!stats.isFile())
			throw new Error(`frontend dependency is not a file: ${resolved}`);
		const statIdentity = {
			size: stats.size,
			mtimeMs: stats.mtimeMs,
			ctimeMs: stats.ctimeMs,
			ino: stats.ino,
			dev: stats.dev,
		};
		const digests = this.#digests();
		const persistent = digests?.files[resolved];
		const mayReuse =
			knownSource === undefined &&
			!this.#invalidateAll &&
			!this.#invalidated.has(resolved) &&
			persistent !== undefined &&
			sameFileIdentity(persistent, statIdentity);
		const identity: FrontendDependencyIdentity = {
			path: resolved,
			...statIdentity,
			digest:
				sourceDigest ??
				(mayReuse
					? persistent.digest
					: frontendDigest(new Uint8Array(readFileSync(resolved)))),
		};
		if (knownSource === undefined) {
			if (mayReuse) this.#digestHits++;
			else this.#digestMisses++;
		}
		this.#snapshots.set(resolved, identity);
		this.#invalidated.delete(resolved);
		if (digests !== undefined) {
			const previous = digests.files[resolved];
			if (
				previous === undefined ||
				previous.digest !== identity.digest ||
				!sameFileIdentity(previous, identity)
			) {
				digests.files[resolved] = identity;
				this.#digestManifestDirty = true;
			}
		}
		return identity;
	}

	/**
	 * Whether a recorded dependency identity still describes its file, judged on disk
	 * even when this session holds a snapshot: a platform source, a retargeted symlink
	 * or a renamed directory changes a file without an invalidation that names it. A
	 * matching stat identity trusts the recorded digest exactly as `snapshot` trusts a
	 * persistent one, and that identity becomes the file's snapshot.
	 */
	unchanged(identity: FrontendDependencyIdentity): boolean {
		const resolved = path.resolve(identity.path);
		if (!this.#invalidateAll && !this.#invalidated.has(resolved)) {
			const stats = statSync(resolved, { throwIfNoEntry: false });
			if (stats === undefined || !stats.isFile()) return false;
			if (sameFileIdentity(identity, stats)) {
				this.#snapshots.set(resolved, {
					path: resolved,
					size: stats.size,
					mtimeMs: stats.mtimeMs,
					ctimeMs: stats.ctimeMs,
					ino: stats.ino,
					dev: stats.dev,
					digest: identity.digest,
				});
				this.#digestHits++;
				return true;
			}
		}
		this.#snapshots.delete(resolved);
		const current = this.snapshot(resolved);
		return (
			current.size === identity.size &&
			current.mtimeMs === identity.mtimeMs &&
			current.digest === identity.digest
		);
	}

	dependencyIdentities(files: ReadonlyArray<string>): Array<FrontendDependencyIdentity> {
		return files.map((file) => {
			const resolved = path.resolve(file);
			const identity = this.#snapshots.get(resolved);
			if (identity === undefined) {
				throw new Error(`frontend dependency has no compilation snapshot: ${resolved}`);
			}
			return { ...identity };
		});
	}

	/** Publish resolved loads for other compiler processes to validate and reuse. */
	publishModuleParses(): void {
		const learned = this.#moduleParses.takePersistedChanges();
		if (learned !== undefined && this.#parseManifest?.producer !== undefined) {
			const { path: file, producer, projectRoot } = this.#parseManifest;
			const current = readModuleParseManifest(file, producer, projectRoot);
			const manifest = {
				schema: MODULE_PARSE_SCHEMA,
				producer,
				projectRoot,
				parses: { ...current?.parses, ...learned.parses },
				loads: { ...current?.loads, ...learned.loads },
			} satisfies ModuleParseManifest;
			const contents = `${JSON.stringify(manifest)}\n`;
			writeCacheArtifact(
				path.dirname(path.dirname(file)),
				Buffer.byteLength(contents),
				() => writeFileAtomically(file, contents),
			);
		}
	}

	/** Atomically publish file digests and parses learned during this compilation. */
	flush(): void {
		this.#invalidateAll = false;
		this.publishModuleParses();
		if (
			!this.#digestManifestDirty ||
			this.#digestManifestPath === undefined ||
			this.#digestManifest === undefined
		) {
			return;
		}
		const current = readDigestManifest(
			this.#digestManifestPath,
			this.#digestManifest.projectRoot,
		);
		const manifest: FileDigestManifest = {
			...this.#digestManifest,
			files: { ...current?.files, ...this.#digestManifest.files },
		};
		const file = this.#digestManifestPath;
		const contents = `${JSON.stringify(manifest)}\n`;
		writeCacheArtifact(
			path.dirname(path.dirname(file)),
			Buffer.byteLength(contents),
			() => writeFileAtomically(file, contents),
		);
		this.#digestManifest = manifest;
		this.#digestManifestDirty = false;
	}

	/** Persistent digest-index activity since this session was created. */
	digestStatistics(): { hits: number; misses: number } {
		return { hits: this.#digestHits, misses: this.#digestMisses };
	}
}

/** Keep explicit cache overrides isolated while sharing the default process cache. */
export function frontendArtifactCacheRoot(override?: string): string {
	return override === undefined
		? path.resolve(FRONTEND_CACHE_DIRECTORY)
		: path.resolve(override, FRONTEND_ARTIFACT_DIRECTORY);
}

function pinFrontendArtifact(root: string, file: string): boolean {
	return pinFrontendArtifacts(root, [file]);
}

function pinFrontendArtifacts(root: string, files: ReadonlyArray<string>): boolean {
	return (
		path.basename(root) !== FRONTEND_ARTIFACT_DIRECTORY ||
		pinCacheArtifacts(path.dirname(root), files)
	);
}

function verifiedExistingArtifact(
	file: string,
	digest: string,
	size: number,
): FrontendArtifactIdentity | undefined {
	const stats = lstatSync(file, { throwIfNoEntry: false });
	if (stats?.isFile() !== true || stats.size !== size || (stats.mode & 0o444) === 0)
		return undefined;
	if (artifactFileDigest(file) !== digest) return undefined;
	const current = lstatSync(file);
	if (fileIdentity(stats) !== fileIdentity(current))
		throw new Error(`frontend artifact changed while checking publication: ${file}`);
	acceptVerifiedArtifact(file);
	return {
		digest,
		path: file,
		size,
		mtimeMs: current.mtimeMs,
		ctimeMs: current.ctimeMs,
		ino: current.ino,
		dev: current.dev,
	};
}

function publishFrontendArtifact(
	root: string,
	contents: Uint8Array,
	file: string,
	digest: string,
): FrontendArtifactIdentity {
	if (!pinFrontendArtifact(root, file))
		throw new Error(`unable to pin frontend artifact: ${file}`);
	const size = contents.byteLength;
	try {
		const existing = verifiedExistingArtifact(file, digest, size);
		if (existing !== undefined) return existing;
	} catch {
		// Check under the lock before deciding whether the bytes need replacement.
	}
	return withArtifactFileLock(
		path.join(root, ".locks", path.relative(root, file)),
		() => {
			const repaired = verifiedExistingArtifact(file, digest, size);
			if (repaired !== undefined) return repaired;
			const previous = lstatSync(file, { throwIfNoEntry: false });
			// Directory damage is the one case a rename cannot replace.
			if (previous?.isDirectory() === true)
				rmSync(file, { recursive: true, force: true });
			const cacheRoot =
				path.basename(root) === FRONTEND_ARTIFACT_DIRECTORY ? path.dirname(root) : root;
			writeCacheArtifact(cacheRoot, size, () => writeFileAtomically(file, contents));
			const published = artifactIdentityAt(digest, file, false);
			if (published?.size !== size)
				throw new Error(`frontend artifact publication failed: ${file}`);
			acceptVerifiedArtifact(file);
			const growth = size - (previous?.isFile() === true ? previous.size : 0);
			if (growth > 0 && path.basename(root) === FRONTEND_ARTIFACT_DIRECTORY)
				recordCacheGrowth(path.dirname(root), growth);
			return published;
		},
	);
}

/** Publish a runtime-only MALW image into the frontend artifact store. */
export function publishFrontendWire(
	wire: Uint8Array,
	root = FRONTEND_CACHE_DIRECTORY,
): FrontendArtifactIdentity {
	const digest = frontendDigest(wire);
	return publishFrontendArtifact(root, wire, frontendWirePath(digest, root), digest);
}

export function cacheFrontendWire(
	wire: Uint8Array,
	root = FRONTEND_CACHE_DIRECTORY,
): string {
	return publishFrontendWire(wire, root).path;
}

/** Publish a compiler-only MALC ProgramImage artifact into its separate store. */
export function publishFrontendCompilerArtifact(
	artifact: Uint8Array,
	root = FRONTEND_CACHE_DIRECTORY,
): FrontendArtifactIdentity {
	const digest = frontendDigest(artifact);
	return publishFrontendArtifact(
		root,
		artifact,
		frontendCompilerArtifactPath(digest, root),
		digest,
	);
}

export function cacheFrontendCompilerArtifact(
	artifact: Uint8Array,
	root = FRONTEND_CACHE_DIRECTORY,
): string {
	return publishFrontendCompilerArtifact(artifact, root).path;
}

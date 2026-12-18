import { mkdirSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { readVerifiedArtifact } from "./artifact-store.ts";
import { pinCacheArtifact, publishCacheManifest } from "./cache-management.ts";
import { maligatorCacheDirectory } from "./cache-root.ts";
import type { WorkerEntryDeclaration } from "./compiler/frontend/worker-entries.ts";
import { developmentWorkerManifest } from "./compiler/pipeline/compile-worker-images.ts";
import type { CompiledWorkerImage } from "./compiler/pipeline/compile-worker-images.ts";
import {
	deserializeCompilerArtifact,
	serializeCompilerArtifact,
} from "./compiler/target/compiler-artifact-codec.ts";
import type { ProgramImage } from "./compiler/target/program-image.ts";
import {
	cacheFrontendWire,
	frontendArtifactCacheRoot,
	frontendArtifactUnchanged,
	frontendCompilerArtifactUnchanged,
	frontendCompilerArtifactPath,
	frontendDigest,
	frontendWirePath,
	publishFrontendCompilerArtifact,
	publishFrontendWire,
} from "./frontend-cache.ts";
import type { FrontendArtifactIdentity } from "./frontend-cache.ts";

export interface WorkerImageArtifact {
	readonly id: string;
	readonly entry: WorkerEntryDeclaration;
	readonly runtime: FrontendArtifactIdentity;
	readonly compiler: FrontendArtifactIdentity;
}

export function cacheWorkerImages(
	workers: ReadonlyArray<CompiledWorkerImage>,
	artifactRoot: string,
): Array<WorkerImageArtifact> {
	return workers.map((worker) => {
		const runtime = publishFrontendWire(worker.wire, artifactRoot);
		const compiler = publishFrontendCompilerArtifact(
			serializeCompilerArtifact(worker.image),
			artifactRoot,
		);
		return { id: worker.id, entry: worker.entry, runtime, compiler };
	});
}

export function workerImageArtifactsUnchanged(
	value: unknown,
	artifactRoot: string,
): value is Array<WorkerImageArtifact> {
	if (!Array.isArray(value)) return false;
	return value.every((candidate: unknown) => {
		if (typeof candidate !== "object" || candidate === null) return false;
		const item = candidate as Partial<WorkerImageArtifact>;
		return (
			typeof item.id === "string" &&
			/^[0-9a-f]{20}$/.test(item.id) &&
			typeof item.entry?.href === "string" &&
			item.entry.href.startsWith("file:") &&
			typeof item.entry.path === "string" &&
			typeof item.entry.importer === "string" &&
			typeof item.runtime === "object" &&
			item.runtime !== null &&
			typeof item.compiler === "object" &&
			item.compiler !== null &&
			typeof item.runtime.digest === "string" &&
			/^[0-9a-f]{64}$/.test(item.runtime.digest) &&
			typeof item.compiler.digest === "string" &&
			/^[0-9a-f]{64}$/.test(item.compiler.digest) &&
			frontendArtifactUnchanged(item.runtime, artifactRoot) &&
			frontendCompilerArtifactUnchanged(item.compiler, artifactRoot)
		);
	});
}

export function restoreWorkerImages(
	records: ReadonlyArray<WorkerImageArtifact>,
	artifactRoot: string,
): Array<CompiledWorkerImage> {
	return records.map((record) => {
		let wire: Uint8Array | undefined;
		let image: ProgramImage | undefined;
		return {
			id: record.id,
			entry: record.entry,
			get wire() {
				if (wire !== undefined) return wire;
				return (wire = readVerifiedArtifact(
					frontendWirePath(record.runtime.digest, artifactRoot),
					record.runtime.digest,
				));
			},
			get image() {
				if (image !== undefined) return image;
				const bytes = readVerifiedArtifact(
					frontendCompilerArtifactPath(record.compiler.digest, artifactRoot),
					record.compiler.digest,
				);
				return (image = deserializeCompilerArtifact(bytes, { trustedProducer: true }));
			},
		};
	});
}

export function cacheDevelopmentWorkerManifest(
	workers: ReadonlyArray<CompiledWorkerImage>,
	cacheDirectory?: string,
	includeEmpty = false,
): string | undefined {
	if (workers.length === 0 && !includeEmpty) return undefined;
	const artifactRoot = frontendArtifactCacheRoot(cacheDirectory);
	const manifest = developmentWorkerManifest(workers, (wire) =>
		cacheFrontendWire(wire, artifactRoot),
	);
	const source = `${JSON.stringify(manifest)}\n`;
	const file = path.join(
		artifactRoot,
		"worker-manifests",
		`${frontendDigest(source)}.json`,
	);
	const root = maligatorCacheDirectory(cacheDirectory);
	if (!pinCacheArtifact(root, file))
		throw new Error(`unable to pin worker manifest: ${file}`);
	publishCacheManifest(
		root,
		file,
		manifest.entries.map(({ wirePath }) => wirePath),
		source,
	);
	return file;
}

export function workerManifestArguments(manifest: string | undefined): Array<string> {
	return manifest === undefined ? [] : ["--maligator-internal-workers", manifest];
}

export function writeSerializedWorkerManifest(
	workers: ReadonlyArray<CompiledWorkerImage>,
	output: string,
): string | undefined {
	if (workers.length === 0) return undefined;
	const manifest = `${path.resolve(output)}.workers.json`;
	const directory = `${path.resolve(output)}.workers`;
	mkdirSync(directory, { recursive: true });
	const payload = developmentWorkerManifest(workers, (wire, digest) => {
		const file = path.join(directory, `${digest}.malw`);
		writeFileSync(file, wire);
		return path.relative(path.dirname(manifest), file);
	});
	writeFileSync(manifest, `${JSON.stringify(payload)}\n`);
	return manifest;
}

import {
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import {
	cacheFrontendCompilerArtifact,
	cacheFrontendWire,
	frontendCompilerArtifactPath,
	frontendDependencyUnchanged,
	frontendDigest,
	frontendWirePath,
	FrontendCompilationSession,
	revalidateFrontendDependency,
} from "../src/frontend-cache.ts";

describe("shared frontend artifact cache", () => {
	it("returns the compiled dependency revision even after its file changes", () => {
		const root = mkdtempSync(path.join(tmpdir(), "mal-frontend-revision-"));
		const file = path.join(root, "leaf.mts");
		try {
			writeFileSync(file, "export const value = 1;\n");
			const session = new FrontendCompilationSession();
			const original = session.snapshot(file);
			writeFileSync(file, "export const value = 222;\n");
			const [compiled] = session.dependencyIdentities([file]);
			expect(compiled).toEqual(original);
			expect(frontendDependencyUnchanged(compiled!)).toBe(false);
			session.invalidate(file);
			expect(frontendDependencyUnchanged(session.snapshot(file))).toBe(true);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("detects source-content mismatch when graph text predates its recorded stat identity", () => {
		const root = mkdtempSync(path.join(tmpdir(), "mal-frontend-source-revision-"));
		const file = path.join(root, "leaf.mts");
		try {
			const original = "export const value = 1;\n";
			writeFileSync(file, "export const value = 2;\n");
			const session = new FrontendCompilationSession();
			const verified = session.snapshot(file);
			expect(frontendDependencyUnchanged(verified)).toBe(true);
			const compiled = session.snapshot(file, original);
			expect(compiled.mtimeMs).toBe(statSync(file).mtimeMs);
			expect(revalidateFrontendDependency(compiled, verified)).toBe(false);
			rmSync(file);
			expect(frontendDependencyUnchanged(compiled)).toBe(false);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("rechecks a verified dependency after a same-size edit with its mtime restored", () => {
		const root = mkdtempSync(path.join(tmpdir(), "mal-frontend-verified-revision-"));
		try {
			const file = path.join(root, "leaf.mts");
			const time = new Date("2025-01-01T00:00:00.000Z");
			writeFileSync(file, "export const value = 1;\n");
			utimesSync(file, time, time);
			const compiled = new FrontendCompilationSession().snapshot(file);
			expect(frontendDependencyUnchanged(compiled)).toBe(true);

			writeFileSync(file, "export const value = 2;\n");
			utimesSync(file, time, time);
			expect(revalidateFrontendDependency(compiled, compiled)).toBe(false);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("finds a recorded dependency changed after a same-size edit with its mtime restored", () => {
		const root = mkdtempSync(path.join(tmpdir(), "mal-frontend-recorded-revision-"));
		try {
			const file = path.join(root, "leaf.mts");
			const time = new Date("2025-01-01T00:00:00.000Z");
			writeFileSync(file, "export const value = 1;\n");
			utimesSync(file, time, time);
			const recorded = new FrontendCompilationSession().snapshot(file);
			expect(new FrontendCompilationSession().unchanged(recorded)).toBe(true);

			writeFileSync(file, "export const value = 2;\n");
			utimesSync(file, time, time);
			expect(new FrontendCompilationSession().unchanged(recorded)).toBe(false);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("publishes wire images by content and repairs corrupt artifacts", () => {
		const root = mkdtempSync(path.join(tmpdir(), "mal-frontend-cache-"));
		const wire = Uint8Array.from([1, 2, 3, 4]);
		const expected = frontendWirePath(frontendDigest(wire), root);

		expect(cacheFrontendWire(wire, root)).toBe(expected);
		expect(cacheFrontendWire(wire, root)).toBe(expected);
		expect(new Uint8Array(readFileSync(expected))).toEqual(wire);

		writeFileSync(expected, Uint8Array.from([9]));
		expect(cacheFrontendWire(wire, root)).toBe(expected);
		expect(new Uint8Array(readFileSync(expected))).toEqual(wire);
	});

	it("keeps compiler artifacts physically separate from runtime images", () => {
		const root = mkdtempSync(path.join(tmpdir(), "mal-frontend-compiler-cache-"));
		const artifact = Uint8Array.from([4, 3, 2, 1]);
		const expected = frontendCompilerArtifactPath(frontendDigest(artifact), root);

		expect(cacheFrontendCompilerArtifact(artifact, root)).toBe(expected);
		expect(expected.endsWith(".malc")).toBe(true);
		expect(new Uint8Array(readFileSync(expected))).toEqual(artifact);
	});

	it("reuses persistent file digests and distrusts changed stat identities", () => {
		const root = mkdtempSync(path.join(tmpdir(), "mal-frontend-digests-"));
		const cacheDirectory = path.join(root, "cache");
		const source = path.join(root, "source.ts");
		writeFileSync(source, "export const answer = 41;\n");

		const cold = new FrontendCompilationSession();
		cold.useCacheDirectory(cacheDirectory);
		const original = cold.snapshot(source);
		expect(cold.digestStatistics()).toEqual({ hits: 0, misses: 1 });
		cold.flush();

		const warm = new FrontendCompilationSession();
		warm.useCacheDirectory(cacheDirectory);
		expect(warm.snapshot(source)).toEqual(original);
		expect(warm.digestStatistics()).toEqual({ hits: 1, misses: 0 });

		const times = statSync(source);
		writeFileSync(source, "export const answer = 42;\n");
		utimesSync(source, times.atime, times.mtime);
		const changed = new FrontendCompilationSession();
		changed.useCacheDirectory(cacheDirectory);
		expect(changed.snapshot(source).digest).not.toBe(original.digest);
		expect(changed.digestStatistics()).toEqual({ hits: 0, misses: 1 });
	});
});

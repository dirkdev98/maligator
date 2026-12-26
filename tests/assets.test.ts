import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { canonicalEmbedDeclaration } from "../src/asset-producers.ts";
import type { EmbedDeclaration, EmbedRequest } from "../src/asset-producers.ts";
import {
	ASSET_FORMAT_VERSION,
	collectEmbeddedAssets,
	matchAssetPath,
} from "../src/assets.ts";
import { BuildConfigError } from "../src/build-config.ts";
import { encodeAssetTable } from "../src/driver/assets.ts";
import { assetPatternCases } from "./fixtures/asset-pattern-cases.ts";

function fixture(): string {
	const root = mkdtempSync(path.join(tmpdir(), "mal-assets-unit-"));
	mkdirSync(path.join(root, "tree", "nested"), { recursive: true });
	mkdirSync(path.join(root, "tree", ".config"), { recursive: true });
	writeFileSync(path.join(root, "tree", "root.txt"), "root\n");
	writeFileSync(path.join(root, "tree", "Zebra.txt"), "zebra\n");
	writeFileSync(path.join(root, "tree", ".env"), "SECRET=1\n");
	writeFileSync(path.join(root, "tree", ".config", "app.txt"), "config\n");
	writeFileSync(path.join(root, "tree", "nested", "child.txt"), "child\n");
	writeFileSync(path.join(root, "tree", "nested", "ignored.bin"), new Uint8Array([0, 1]));
	writeFileSync(path.join(root, "empty.bin"), "");
	return root;
}

type Options = Omit<EmbedRequest, "kind" | "specifier">;

function declare(kind: "file" | "directory", file: string, options: Options = {}) {
	return canonicalEmbedDeclaration({ kind, specifier: file, ...options }, file, (cwd) =>
		path.dirname(cwd ?? file),
	);
}

function directory(root: string, options: Options = {}) {
	return declare("directory", path.join(root, "tree"), options);
}

/** A served script large enough to gain gzip and Brotli copies. */
function servedScript(root: string) {
	const file = path.join(root, "tree", "app.js");
	writeFileSync(file, "export const greeting = 'hello';\n".repeat(200));
	return { ...declare("file", file), served: true as const };
}

function flipByte(file: string, fromEnd: number): void {
	const bytes = readFileSync(file);
	const index = bytes.length - fromEnd;
	bytes.writeUInt8(bytes.readUInt8(index) ^ 0xff, index);
	writeFileSync(file, bytes);
}

function paths(declaration: EmbedDeclaration): Array<string> {
	return collectEmbeddedAssets([declaration])[0]!.files.map((file) => file.path);
}

describe("embedded asset collection", () => {
	it("lists member files in code point order, without dotfiles by default", () => {
		const root = fixture();
		expect(paths(directory(root))).toEqual([
			"Zebra.txt",
			"nested/child.txt",
			"nested/ignored.bin",
			"root.txt",
		]);
		expect(paths(directory(root, { dot: true }))).toEqual([
			".config/app.txt",
			".env",
			"Zebra.txt",
			"nested/child.txt",
			"nested/ignored.bin",
			"root.txt",
		]);
	});

	it("filters members by include and exclude patterns", () => {
		const root = fixture();
		expect(paths(directory(root, { include: ["**/*.txt"], exclude: ["Z*"] }))).toEqual([
			"nested/child.txt",
			"root.txt",
		]);
		expect(paths(directory(root, { include: [".config/*.txt"] }))).toEqual([
			".config/app.txt",
		]);
	});

	it("matches Unicode code points within a directory member name", () => {
		for (const { pattern, name, matches } of assetPatternCases) {
			const decoded =
				typeof name === "string" ? name : Buffer.from(name).toString("utf8");
			expect(
				matchAssetPath([pattern], [decoded], false),
				`${pattern} against ${JSON.stringify(name)}`,
			).toBe(matches);
		}
	});

	it("fails when an include pattern matches no files", () => {
		const root = fixture();
		expect(() =>
			collectEmbeddedAssets([directory(root, { include: ["missing/**"] })]),
		).toThrow(BuildConfigError);
	});

	it("fails for a declared path that is missing or of the wrong kind", () => {
		const root = fixture();
		expect(() =>
			collectEmbeddedAssets([declare("file", path.join(root, "missing.txt"))]),
		).toThrow(/missing\.txt': cannot read/);
		expect(() =>
			collectEmbeddedAssets([declare("file", path.join(root, "tree"))]),
		).toThrow(/not a regular file/);
		expect(() =>
			collectEmbeddedAssets([declare("directory", path.join(root, "empty.bin"))]),
		).toThrow(/not a directory/);
	});

	it.skipIf(process.platform === "win32")(
		"rejects a symbolic link it would embed",
		() => {
			const root = fixture();
			symlinkSync(path.join(root, "empty.bin"), path.join(root, "tree", "linked.txt"));
			const collect = () => collectEmbeddedAssets([directory(root)]);
			expect(collect).toThrow(BuildConfigError);
			expect(collect).toThrow("linked.txt");
			expect(paths(directory(root, { exclude: ["linked.txt"] }))).not.toContain(
				"linked.txt",
			);
		},
	);

	it("names an asset by its declaration and identifies it by its contents", () => {
		const root = fixture();
		const declaration = directory(root, { include: ["**/*.txt"] });
		const [asset] = collectEmbeddedAssets([declaration]);
		expect(asset?.name).toBe(declaration.name);
		expect(asset?.version).toBe(ASSET_FORMAT_VERSION);
		expect(collectEmbeddedAssets([declaration])[0]?.hash).toBe(asset?.hash);
		writeFileSync(path.join(root, "tree", "root.txt"), "changed\n");
		expect(collectEmbeddedAssets([declaration])[0]?.hash).not.toBe(asset?.hash);
	});

	it("snapshots the exact bytes it recorded", () => {
		const root = fixture();
		const [asset] = collectEmbeddedAssets([
			declare("file", path.join(root, "empty.bin")),
		]);
		const file = asset!.files[0]!;
		writeFileSync(path.join(root, "empty.bin"), "changed after collection");
		expect(readFileSync(file.sourcePath)).toEqual(Buffer.from([]));
		expect(file).toMatchObject({ path: "empty.bin", size: 0 });
	});

	it("reuses and repairs content-addressed snapshots", () => {
		const root = fixture();
		const cacheDirectory = path.join(root, "cache");
		const declaration = declare("file", path.join(root, "tree/root.txt"));
		const collect = () =>
			collectEmbeddedAssets([declaration], { cacheDirectory })[0]!.files[0]!;
		const cold = collect();
		const warm = collect();
		expect(warm.sourcePath).toBe(cold.sourcePath);

		writeFileSync(warm.sourcePath, "xxxxx");
		expect(readFileSync(collect().sourcePath, "utf-8")).toBe("root\n");
	});

	it("compresses a damaged cached copy again and embeds what a clean build embeds", () => {
		const root = fixture();
		const declaration = servedScript(root);
		const table = (cacheDirectory: string) =>
			encodeAssetTable(collectEmbeddedAssets([declaration], { cacheDirectory }, true));
		const clean = table(path.join(root, "clean-cache"));
		const cacheDirectory = path.join(root, "cache");
		const { brotli, gzip } = collectEmbeddedAssets(
			[declaration],
			{ cacheDirectory },
			true,
		)[0]!.files[0]!;
		flipByte(gzip!.sourcePath, 8);
		flipByte(brotli!.sourcePath, Math.ceil(brotli!.size / 2));
		expect(table(cacheDirectory)).toEqual(clean);
	});

	it("rejects a compressed copy that changed after collection", () => {
		const root = fixture();
		const assets = collectEmbeddedAssets(
			[servedScript(root)],
			{ cacheDirectory: path.join(root, "cache") },
			true,
		);
		flipByte(assets[0]!.files[0]!.gzip!.sourcePath, 8);
		expect(() => encodeAssetTable(assets)).toThrow(BuildConfigError);
	});
});

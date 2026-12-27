import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { canonicalEmbedDeclaration } from "../src/asset-producers.ts";
import type { EmbedDeclaration, EmbedRequest } from "../src/asset-producers.ts";
import {
	ASSET_FORMAT_VERSION,
	collectEmbeddedAssets,
	matchAssetPath,
} from "../src/assets.ts";
import { BuildConfigError } from "../src/build-config.ts";
import { encodeAssetTable } from "../src/driver/assets.ts";
import { Store } from "../src/store/store.ts";
import { assetPatternCases } from "./fixtures/asset-pattern-cases.ts";

const fixtures: Array<string> = [];
afterEach(() => {
	for (const root of fixtures.splice(0)) rmSync(root, { force: true, recursive: true });
});

function fixture(): string {
	const root = mkdtempSync(path.join(tmpdir(), "mal-assets-unit-"));
	fixtures.push(root);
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

function collect(root: string, declaration: EmbedDeclaration, compress = false) {
	const store = new Store(path.join(root, "store"));
	return collectEmbeddedAssets([declaration], { store, producer: "test" }, compress)[0]!;
}

function paths(root: string, options: Options = {}): Array<string> {
	return collect(root, directory(root, options)).files.map((file) => file.path);
}

describe("embedded asset collection", () => {
	it("lists member files in code point order, without dotfiles by default", () => {
		const root = fixture();
		expect(paths(root)).toEqual([
			"Zebra.txt",
			"nested/child.txt",
			"nested/ignored.bin",
			"root.txt",
		]);
		expect(paths(root, { dot: true })).toEqual([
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
		expect(paths(root, { include: ["**/*.txt"], exclude: ["Z*"] })).toEqual([
			"nested/child.txt",
			"root.txt",
		]);
		expect(paths(root, { include: [".config/*.txt"] })).toEqual([".config/app.txt"]);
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
		expect(() => collect(root, directory(root, { include: ["missing/**"] }))).toThrow(
			BuildConfigError,
		);
	});

	it("fails for a declared path that is missing or of the wrong kind", () => {
		const root = fixture();
		expect(() => collect(root, declare("file", path.join(root, "missing.txt")))).toThrow(
			/missing\.txt': cannot read/,
		);
		expect(() => collect(root, declare("file", path.join(root, "tree")))).toThrow(
			/not a regular file/,
		);
		expect(() =>
			collect(root, declare("directory", path.join(root, "empty.bin"))),
		).toThrow(/not a directory/);
	});

	it.skipIf(process.platform === "win32")(
		"rejects a symbolic link it would embed",
		() => {
			const root = fixture();
			symlinkSync(path.join(root, "empty.bin"), path.join(root, "tree", "linked.txt"));
			expect(() => collect(root, directory(root))).toThrow(/linked\.txt.*regular file/);
			expect(paths(root, { exclude: ["linked.txt"] })).not.toContain("linked.txt");
		},
	);

	it("names an asset by its declaration and identifies it by its contents", () => {
		const root = fixture();
		const declaration = directory(root, { include: ["**/*.txt"] });
		const asset = collect(root, declaration);
		expect(asset.name).toBe(declaration.name);
		expect(asset.version).toBe(ASSET_FORMAT_VERSION);
		expect(collect(root, declaration).hash).toBe(asset.hash);
		writeFileSync(path.join(root, "tree", "root.txt"), "changed\n");
		expect(collect(root, declaration).hash).not.toBe(asset.hash);
	});

	it("snapshots the exact bytes it recorded", () => {
		const root = fixture();
		const asset = collect(root, declare("file", path.join(root, "empty.bin")));
		const file = asset.files[0]!;
		writeFileSync(path.join(root, "empty.bin"), "changed after collection");
		expect(readFileSync(file.sourcePath)).toEqual(Buffer.from([]));
		expect(file).toMatchObject({ path: "empty.bin", size: 0 });
	});

	it("recreates a damaged snapshot from the original asset", () => {
		const root = fixture();
		const declaration = declare("file", path.join(root, "tree/root.txt"));
		writeFileSync(collect(root, declaration).files[0]!.sourcePath, "xxxxx");
		const restored = collect(root, declaration).files[0]!;
		expect(readFileSync(restored.sourcePath, "utf-8")).toBe("root\n");
	});

	it.each(["brotli", "gzip"] as const)("recompresses a damaged %s copy", (encoding) => {
		const root = fixture();
		const declaration = servedScript(root);
		const asset = collect(root, declaration, true);
		const expected = encodeAssetTable([asset]);
		const copy = asset.files[0]![encoding]!;
		flipByte(copy.sourcePath, Math.ceil(copy.size / 2));
		expect(encodeAssetTable([collect(root, declaration, true)])).toEqual(expected);
	});

	it("rejects a compressed copy that changed after collection", () => {
		const root = fixture();
		const asset = collect(root, servedScript(root), true);
		flipByte(asset.files[0]!.gzip!.sourcePath, 8);
		expect(() => encodeAssetTable([asset])).toThrow(BuildConfigError);
	});
});

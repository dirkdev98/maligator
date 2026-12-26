import { execFile } from "node:child_process";
import { hash } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import { buildNativeBinary, runToStdout, STRESS_ENV } from "../../src/test-harness.ts";

const root = mkdtempSync(path.join(os.tmpdir(), "mal-embedded-assets-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const sourceTree = path.join(root, "source");
const baseDirectory = path.join(root, "materialized");
const entry = path.join(root, "main.mjs");

describe("embedded maligator:assets in a built executable", () => {
	let binary: string;

	beforeAll(() => {
		mkdirSync(path.join(sourceTree, "nested"), { recursive: true });
		writeFileSync(path.join(sourceTree, "hello.txt"), "﻿hello asset\n");
		writeFileSync(path.join(sourceTree, "config.json"), '{"answer":42}');
		writeFileSync(path.join(sourceTree, ".hidden"), "hidden");
		writeFileSync(
			path.join(sourceTree, "nested", "bytes.bin"),
			new Uint8Array([0, 1, 2, 255]),
		);
		writeFileSync(
			entry,
			`import { embedDirectory, embedFile } from "maligator:assets";
const base = ${JSON.stringify(baseDirectory)};
const tree = embedDirectory("./source");
if (process.env.ASSET_BASE !== undefined) {
	const asset = process.env.ASSET_TARGET === "file" ? tree.get("nested/bytes.bin") : tree;
	console.log(asset.materialize({ baseDirectory: process.env.ASSET_BASE }));
	process.exit(0);
}
const hello = embedFile("./source/hello.txt");
const lines = [];
lines.push([hello.path, hello.size, hello.type, hello.digest].join(" "));
lines.push(JSON.stringify(hello.text()));
const bytes = hello.bytes();
let immutable = false;
try { bytes[0] = 1; immutable = bytes[0] !== 1; } catch { immutable = true; }
lines.push([bytes.length, bytes.buffer.immutable === true || immutable, Object.isFrozen(hello)].join(" "));
lines.push(String(tree.get("config.json").json().answer));
lines.push(tree.files().map((file) => file.path + ":" + file.size + ":" + file.type).join(","));
lines.push([tree.get("missing"), tree.get("../hello.txt"), tree.get(".hidden")].map(String).join(","));
const nested = tree.get("nested/bytes.bin");
lines.push(Array.from(nested.bytes()).join(","));
const materialized = tree.materialize({ baseDirectory: base });
lines.push(materialized);
lines.push(String(materialized === tree.materialize({ baseDirectory: base })));
lines.push(tree.materialize());
lines.push(nested.materialize({ baseDirectory: base }));
lines.push(hello.materialize({ baseDirectory: base }));
const { text } = hello;
lines.push(JSON.stringify(text()));
console.log(lines.join("\\n"));
`,
		);
		binary = buildNativeBinary({
			fixture: entry,
			name: "embedded-assets",
			outDir: path.join(root, "out"),
			config: resolveBuildConfig({}),
		});
		// The executable must not reach back to the files it embedded.
		rmSync(sourceTree, { recursive: true });
	});

	function assertRun(env?: NodeJS.ProcessEnv): void {
		const lines = runToStdout(binary, { env }).trim().split("\n");
		const hello = "\uFEFFhello asset\n";
		const helloSize = Buffer.byteLength(hello);
		expect(lines.slice(0, 7)).toEqual([
			`hello.txt ${helloSize} text/plain; charset=utf-8 ${hash("sha256", hello, "hex")}`,
			JSON.stringify("hello asset\n"),
			`${helloSize} true true`,
			"42",
			`config.json:13:application/json,hello.txt:${helloSize}:text/plain; charset=utf-8,nested/bytes.bin:4:application/octet-stream`,
			"undefined,undefined,undefined",
			"0,1,2,255",
		]);
		expect(lines[8]).toBe("true");
		expect(path.dirname(lines[9]!)).toBe(realpathSync(os.tmpdir()));
		expect(lines[10]).toBe(path.join(lines[7]!, "nested", "bytes.bin"));
		expect(readFileSync(lines[10]!)).toEqual(Buffer.from([0, 1, 2, 255]));
		expect(readFileSync(lines[11]!, "utf8")).toBe("﻿hello asset\n");
		expect(lines[12]).toBe(JSON.stringify("hello asset\n"));
	}

	it("serves the embedded copies after the sources are gone", () => {
		assertRun();
	});

	async function materialize(
		base: string,
		target: "directory" | "file",
	): Promise<string> {
		const { stdout } = await promisify(execFile)(binary, {
			env: { ...process.env, ASSET_BASE: base, ASSET_TARGET: target },
		});
		return stdout.trim();
	}

	const declaredFiles = ["config.json", "hello.txt", "nested/bytes.bin"];
	function treeContents(directory: string): Array<Buffer> {
		return declaredFiles.map((file) => readFileSync(path.join(directory, file)));
	}

	it.each([
		{ name: "a file", gone: ["config.json"], removeMetadata: false },
		{ name: "a directory", gone: ["nested"], removeMetadata: false },
		{
			name: "publication metadata and a file",
			gone: ["hello.txt"],
			removeMetadata: true,
		},
		{ name: "everything", gone: ["."], removeMetadata: false },
	])(
		"brings back $name that a cleaner removed, for processes starting at once",
		async ({ gone, removeMetadata }) => {
			const base = mkdtempSync(path.join(root, "cleaned-"));
			const directory = await materialize(base, "directory");
			const complete = treeContents(directory);
			if (removeMetadata) {
				const declaredEntries = new Set([...declaredFiles, "nested"]);
				for (const entry of readdirSync(directory, {
					encoding: "utf8",
					recursive: true,
				})) {
					if (!declaredEntries.has(entry)) {
						rmSync(path.join(directory, entry), { recursive: true, force: true });
					}
				}
			}
			for (const name of gone) rmSync(path.join(directory, name), { recursive: true });
			const paths = await Promise.all(
				Array.from({ length: 4 }, () => materialize(base, "directory")),
			);
			expect(new Set(paths)).toEqual(new Set([directory]));
			expect(treeContents(directory)).toEqual(complete);
			expect(readdirSync(base)).toEqual([path.basename(directory)]);
		},
	);

	it("brings back a single member file that a cleaner removed", async () => {
		const base = mkdtempSync(path.join(root, "cleaned-"));
		const file = await materialize(base, "file");
		rmSync(file);
		expect(await materialize(base, "file")).toBe(file);
		expect(readFileSync(file)).toEqual(Buffer.from([0, 1, 2, 255]));
	});

	it("keeps detached handle methods alive under GC stress", () => {
		assertRun(STRESS_ENV);
	});
});

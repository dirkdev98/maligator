import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createBuildArtifact } from "../src/build-artifact.ts";
import type { BuildArtifactOptions } from "../src/build-artifact.ts";
import { identityOf } from "../src/store/store.ts";

let root = "";
/** Holds nothing but artifacts, so a listing shows what a build left behind. */
let releases = "";

beforeEach(() => {
	root = mkdtempSync(path.join(os.tmpdir(), "maligator-artifact-"));
	releases = path.join(root, "releases");
	mkdirSync(releases);
	writeFileSync(path.join(root, "app"), "native-binary", { mode: 0o755 });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function options(name: string, extra?: string): BuildArtifactOptions {
	return {
		binaryPath: path.join(root, "app"),
		binaryIdentity: identityOf(path.join(root, "app"))!,
		directory: path.join(releases, name),
		version: "1.2.3",
		target: "aarch64-apple-darwin",
		production: true,
		...(extra === undefined
			? {}
			: { additionalFiles: [{ sourcePath: path.join(root, extra), path: extra }] }),
	};
}

/** Starts a build that stops halfway, waiting for the other end of a named pipe. */
async function stalledBuild(name: string) {
	execFileSync("mkfifo", [path.join(root, "pipe")]);
	const module = path.resolve(import.meta.dirname, "../src/build-artifact.ts");
	const before = readdirSync(releases).length;
	const child = spawn(process.execPath, [
		"--input-type=module",
		"--eval",
		`import { createBuildArtifact } from ${JSON.stringify(module)};
createBuildArtifact(${JSON.stringify(options(name, "pipe"))});`,
	]);
	const exited = once(child, "exit");
	while (readdirSync(releases).length === before && child.exitCode === null)
		await delay(5);
	expect(child.exitCode).toBeNull();
	return {
		async kill() {
			child.kill("SIGKILL");
			await exited;
		},
	};
}

describe("build artifacts", () => {
	it("fills an absent or an empty directory that others can read", () => {
		mkdirSync(path.join(releases, "empty"));
		for (const name of ["absent", "empty"]) {
			const { directory, binaryPath } = createBuildArtifact(options(name));
			expect(readFileSync(binaryPath, "utf8")).toBe("native-binary");
			expect(statSync(directory).mode).toBe(statSync(releases).mode);
		}
		expect(readdirSync(releases).sort()).toEqual(["absent", "empty"]);
	});

	it("leaves nothing behind when it fails", () => {
		expect(() => createBuildArtifact(options("app", "missing"))).toThrow("ENOENT");
		expect(readdirSync(releases)).toEqual([]);
	});

	it("never replaces a directory that holds files, an earlier artifact included", () => {
		mkdirSync(path.join(releases, "notes"));
		writeFileSync(path.join(releases, "notes/draft.txt"), "draft");
		createBuildArtifact(options("app"));
		writeFileSync(path.join(root, "app"), "newer-binary");
		for (const name of ["notes", "app"])
			expect(() => createBuildArtifact(options(name))).toThrow(
				"artifact directory is not empty",
			);
		expect(readdirSync(path.join(releases, "notes"))).toEqual(["draft.txt"]);
		expect(readFileSync(path.join(releases, "app/bin/app"), "utf8")).toBe(
			"native-binary",
		);
		expect(readdirSync(releases).sort()).toEqual(["app", "notes"]);
	});

	it("refuses an executable that another build put in place", () => {
		const request = options("app");
		writeFileSync(path.join(root, "app"), "other-binary!");
		expect(() => createBuildArtifact(request)).toThrow("another build replaced");
		expect(readdirSync(releases)).toEqual([]);
	});

	it("keeps files whose names only resemble its own", () => {
		const backup = ".maligator-artifact-20250101";
		mkdirSync(path.join(releases, backup));
		createBuildArtifact(options("app"));
		expect(readdirSync(releases).sort()).toEqual([backup, "app"]);
	});

	it("shows no part of a killed build, whose files the next build removes", async () => {
		const build = await stalledBuild("app");
		await build.kill();
		expect(existsSync(path.join(releases, "app"))).toBe(false);
		createBuildArtifact(options("app"));
		expect(readdirSync(releases)).toEqual(["app"]);
	});

	it("keeps the files of another build that is still running", async () => {
		const build = await stalledBuild("app");
		try {
			const running = readdirSync(releases);
			createBuildArtifact(options("app"));
			expect(readdirSync(releases)).toEqual(expect.arrayContaining(running));
		} finally {
			await build.kill();
		}
	});
});

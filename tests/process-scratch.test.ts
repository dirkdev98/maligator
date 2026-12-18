import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const MODULE = path.join(import.meta.dirname, "..", "src", "process-scratch.ts");

let root: string;
beforeEach(() => {
	root = mkdtempSync(path.join(os.tmpdir(), "mal-process-scratch-"));
});
afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

/** A child that runs `before`, creates and owns `directory`, then runs `then`. */
function ownerScript(directory: string, then: string, before = ""): string {
	return `
		import { mkdirSync, writeFileSync } from "node:fs";
		import { removeAtProcessEnd } from ${JSON.stringify(MODULE)};
		const directory = ${JSON.stringify(directory)};
		${before}
		mkdirSync(directory, { recursive: true });
		writeFileSync(directory + "/runner", "binary");
		removeAtProcessEnd(directory);
		${then}
	`;
}

describe("process scratch", () => {
	it("removes a directory when its process exits", () => {
		const directory = path.join(root, "owned");
		const child = spawnSync(process.execPath, [
			"--input-type=module",
			"-e",
			ownerScript(directory, ""),
		]);

		expect(child.status).toBe(0);
		expect(existsSync(directory)).toBe(false);
	});

	it("removes a directory and still ends by the signal when a pool terminates its process", async () => {
		const directory = path.join(root, "owned");
		const child = spawn(
			process.execPath,
			[
				"--input-type=module",
				"-e",
				ownerScript(directory, 'console.log("ready"); setInterval(() => {}, 1000);'),
			],
			{ stdio: ["ignore", "pipe", "inherit"] },
		);
		await once(child.stdout, "data");
		expect(existsSync(directory)).toBe(true);

		child.kill("SIGTERM");
		await once(child, "exit");

		expect(child.signalCode).toBe("SIGTERM");
		expect(existsSync(directory)).toBe(false);
	});

	it("leaves an emitted signal to the listener that owns the shutdown", () => {
		const directory = path.join(root, "owned");
		const child = spawnSync(process.execPath, [
			"--input-type=module",
			"-e",
			ownerScript(
				directory,
				'process.once("SIGINT", () => setTimeout(() => process.exit(0), 50)); process.emit("SIGINT");',
			),
		]);

		expect(child.signal).toBeNull();
		expect(child.status).toBe(0);
		expect(existsSync(directory)).toBe(false);
	});

	it("leaves the shutdown to a one-time signal listener registered before the scratch", async () => {
		const directory = path.join(root, "owned");
		const child = spawn(
			process.execPath,
			[
				"--input-type=module",
				"-e",
				ownerScript(
					directory,
					'console.log("ready"); setInterval(() => {}, 1000);',
					'process.once("SIGTERM", () => setTimeout(() => process.exit(0), 50));',
				),
			],
			{ stdio: ["ignore", "pipe", "inherit"] },
		);
		await once(child.stdout, "data");

		child.kill("SIGTERM");
		await once(child, "exit");

		expect(child.exitCode).toBe(0);
		expect(existsSync(directory)).toBe(false);
	});
});

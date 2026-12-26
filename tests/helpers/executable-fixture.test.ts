import { execFileSync, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { expect, test, vi } from "vitest";
import { writeExecutableFixture } from "./executable-fixture.ts";

vi.mock("node:fs", { spy: true });

test("executes a fixture even when a concurrent fork could inherit a writer", async () => {
	const directory = fs.mkdtempSync(path.join(tmpdir(), "mal-executable-fixture-"));
	const fixture = path.join(directory, "fixture");
	const { writeFileSync } = await vi.importActual<typeof fs>("node:fs");
	let descriptorHolder: ChildProcess | undefined;
	const write = vi
		.spyOn(fs, "writeFileSync")
		.mockImplementation((target, contents, options) => {
			if (process.platform === "linux" && target === fixture) {
				// Give a fork the descriptor explicitly so it retains the writable inode across exec.
				const fd = fs.openSync(fixture, "w");
				try {
					descriptorHolder = spawn(
						process.execPath,
						["-e", "setInterval(() => {}, 1000)"],
						{
							stdio: [fd, "ignore", "ignore"],
						},
					);
				} finally {
					fs.closeSync(fd);
				}
			}
			writeFileSync(target, contents, options);
		});

	try {
		writeExecutableFixture(fixture, "#!/bin/sh\nprintf 'fixture ran\\n'\n");
		expect(execFileSync(fixture, { encoding: "utf8" })).toBe("fixture ran\n");
	} finally {
		write.mockRestore();
		if (descriptorHolder !== undefined) {
			const exited = once(descriptorHolder, "exit");
			descriptorHolder.kill();
			await exited;
		}
		fs.rmSync(directory, { recursive: true, force: true });
	}
});

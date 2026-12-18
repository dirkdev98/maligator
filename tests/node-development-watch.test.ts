import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { expect, test } from "vitest";
import { nodeDevelopmentWatchHost } from "../src/node-development-watch.ts";

test("the Node development watcher reports the filesystem edit's path", async () => {
	const directory = mkdtempSync(path.join(os.tmpdir(), "mal-dev-watch-"));
	const file = path.join(directory, "entry.ts");
	writeFileSync(file, "export const revision = 0;\n");
	const handle = nodeDevelopmentWatchHost.create([file], []);
	// macOS can establish the filesystem watch after create() returns.
	const edit = setTimeout(() => writeFileSync(file, "export const revision = 1;\n"), 20);
	try {
		const deadline = performance.now() + 1000;
		let observed: Array<string> = [];
		while (!observed.includes(file) && performance.now() < deadline) {
			const paths = await nodeDevelopmentWatchHost.wait(
				handle,
				deadline - performance.now(),
			);
			if (Array.isArray(paths)) observed = paths;
		}
		expect(observed).toContain(file);
	} finally {
		clearTimeout(edit);
		nodeDevelopmentWatchHost.close(handle);
		rmSync(directory, { recursive: true, force: true });
	}
});

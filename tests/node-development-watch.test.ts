import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { expect, test } from "vitest";
import { nodeDevelopmentWatchHost } from "../src/node-development-watch.ts";

test("a retained development watcher reports the edited path", async () => {
	const directory = mkdtempSync(path.join(os.tmpdir(), "mal-dev-watch-"));
	const file = path.join(directory, "entry.ts");
	writeFileSync(file, "export const revision = 0;\n");
	const handle = nodeDevelopmentWatchHost.create([file], []);
	const edit = setTimeout(() => writeFileSync(file, "export const revision = 1;\n"), 20);
	try {
		const deadline = performance.now() + 1000;
		const observed = new Set<string>();
		while (!observed.has(file)) {
			const remainingMs = deadline - performance.now();
			if (remainingMs <= 0) break;
			const paths = await nodeDevelopmentWatchHost.wait(handle, remainingMs);
			if (Array.isArray(paths)) for (const changed of paths) observed.add(changed);
		}
		expect([...observed]).toContain(file);
	} finally {
		clearTimeout(edit);
		nodeDevelopmentWatchHost.close(handle);
		rmSync(directory, { recursive: true, force: true });
	}
});

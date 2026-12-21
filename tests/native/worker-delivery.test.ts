import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { buildNativeBinary, runToStdout, STRESS_ENV } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

it("delivers pending worker messages and their promise jobs before the next check in both isolates", () => {
	const fixtureDir = "tests/local/worker-delivery";
	const outDir = mkdtempSync(join(tmpdir(), "mal-worker-delivery-"));
	try {
		for (const file of ["main.mjs", "worker.mjs", "observe.mjs"]) {
			const source = readFileSync(join(fixtureDir, file), "utf8");
			writeFileSync(
				join(outDir, file),
				source
					.replaceAll('"maligator:workers"', '"node:worker_threads"')
					.replace("Worker, createWorkerUrl", "Worker")
					.replace("const port = worker.port;", "const port = worker;")
					.replace("data: { gate, count }", "workerData: { gate, count }")
					.replace(
						'port.addEventListener("message", (event) => receive(event.data));',
						'port.on("message", receive);',
					)
					.replace(
						'createWorkerUrl("./worker.mjs", import.meta.url)',
						'new URL("./worker.mjs", import.meta.url)',
					),
			);
		}
		const expected = nodeReferenceOutput([join(outDir, "main.mjs")]);
		const binary = buildNativeBinary({
			fixture: join(fixtureDir, "main.mjs"),
			name: "worker-delivery",
			outDir,
		});
		for (const env of [{}, STRESS_ENV]) {
			expect(runToStdout(binary, { env, timeoutMs: 30_000 })).toBe(expected);
		}
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
});

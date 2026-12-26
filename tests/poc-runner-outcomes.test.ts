import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { expect, test, vi } from "vitest";
import type { NodeRejection } from "../bench/poc/edit-fuzz/classes.ts";
import type * as Harness from "../bench/poc/scaling/harness.ts";
import { writeExecutableFixture } from "./helpers/executable-fixture.ts";

const controls = vi.hoisted(() => ({ product: "", editLane: false }));

const validSource = 'console.log("ready");';
const diagnostic = { message: "controlled failure" };

function emitFixture({ entry, output }: Pick<Harness.BuildRequest, "entry" | "output">) {
	const succeeds = controls.editLane
		? readFileSync(entry, "utf8") === validSource
		: controls.product !== "";
	if (succeeds) {
		mkdirSync(path.dirname(output), { recursive: true });
		writeExecutableFixture(
			output,
			controls.editLane ? "#!/bin/sh\necho ready\n" : controls.product,
		);
	}
	return succeeds;
}
vi.mock("../bench/poc/scaling/harness.ts", async (importOriginal) => {
	const harness = await importOriginal<typeof Harness>();
	return {
		...harness,
		cliBuild(request: Harness.BuildRequest) {
			const ok = emitFixture(request);
			return {
				status: ok ? 0 : 1,
				wallMs: 1,
				trace: {
					ok,
					diagnostics: ok ? [] : [diagnostic],
					families: [],
					details: {},
					counters: {},
					timings: {},
				},
			};
		},
		WatchProcess: class {
			readonly messages: Array<Harness.WatchMessage> = [];
			#source: string | undefined;
			readonly #request: Harness.BuildRequest;
			constructor(request: Harness.BuildRequest) {
				this.#request = request;
			}

			build() {
				this.#source = readFileSync(this.#request.entry, "utf8");
				const ok = emitFixture(this.#request);
				const message = { type: "build", ok, diagnostics: ok ? [] : [diagnostic] };
				this.messages.push(message);
				return Promise.resolve(message);
			}

			next() {
				if (readFileSync(this.#request.entry, "utf8") !== this.#source)
					return this.build();
				return Promise.resolve(undefined);
			}

			quit() {
				return Promise.resolve();
			}
		},
	};
});

test("matching failures of valid graphs cannot pass the determinism check", async () => {
	vi.resetModules();
	const { checkDeterminism } = await import("../bench/poc/scaling/determinism.ts");
	const scratch = mkdtempSync(path.join(tmpdir(), "mal-determinism-test-"));
	try {
		const result = checkDeterminism({
			scratch,
			pack: "unused",
			modules: 6,
			terms: 4,
			graphs: [{ variant: "wide", leaves: 24 }],
			seeds: [1],
			workers: [0],
		});
		expect(result.pass).toBe(false);
		expect(result.graphs[0]).toMatchObject({ status: 1, identical: false });
		expect(result.graphs[1]).toMatchObject({ status: 1, identical: true });
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
});

test("restart evidence rejects a product that prints the correct output but exits unsuccessfully", async () => {
	vi.resetModules();
	const { buildVersions } = await import("../bench/poc/restart/semantic.ts");
	const scratch = mkdtempSync(path.join(tmpdir(), "mal-restart-test-"));
	controls.product = "#!/bin/sh\necho expected\nexit 9\n";
	try {
		const versions = [new Map([["main.js", 'console.log("expected");']])];
		let failure: unknown;
		try {
			buildVersions(versions, "unused", scratch);
		} catch (error) {
			failure = error;
		}
		expect(failure).toMatchObject({ status: 9, stdout: "expected\n" });
	} finally {
		controls.product = "";
		rmSync(scratch, { recursive: true, force: true });
	}
});

const syntax: NodeRejection = { kind: "syntax" };
const missing: NodeRejection = { kind: "missing-module", file: "late.js" };

test.each([
	{ source: "let v; let v;", planned: syntax, verdict: "ok", rejected: true },
	{ source: 'import "./late.js";', planned: missing, verdict: "ok", rejected: true },
	{
		source: 'import "./other.js";',
		planned: missing,
		verdict: "generator-bug",
		rejected: false,
		stderr: "other.js",
	},
	{
		source: 'throw new Error("unrelated")',
		planned: syntax,
		verdict: "generator-bug",
		rejected: false,
		stderr: "Error: unrelated",
	},
	{
		source: "process.exit(1);",
		planned: syntax,
		verdict: "generator-bug",
		rejected: false,
	},
	{
		source: 'process.kill(process.pid, "SIGTERM");',
		planned: syntax,
		verdict: "divergence",
		rejected: false,
	},
])(
	"the edit lane checks the real Node rejection for $source",
	async ({ source, planned, verdict, rejected, stderr }) => {
		const { runLane } = await import("../bench/poc/edit-fuzz/lane.ts");
		const directory = mkdtempSync(path.join(tmpdir(), "mal-edit-oracle-"));
		controls.editLane = true;
		try {
			const report = await runLane({
				seed: 1,
				steps: 1,
				classes: [],
				pack: "unused",
				directory,
				replay: {
					initial: new Map([
						["main.js", { kind: "file", text: validSource }],
						["package.json", { kind: "file", text: '{"type":"module"}' }],
					]),
					plans: [
						{
							className: "fixture",
							variant: "break",
							description: "writes the fixture",
							nodeRejection: planned,
							operations: [{ op: "write", via: "rename", file: "main.js", text: source }],
						},
					],
				},
			});
			expect(report.steps[1]).toMatchObject({ verdict, nodeRejects: rejected });
			if (verdict !== "ok") {
				const divergence = report.steps[1]?.divergences[0];
				assert(divergence?.arm === "node");
				if (stderr !== undefined) {
					const runs = divergence.actual as ReadonlyArray<{ stderr: string }>;
					expect(runs.map((run) => run.stderr).join("\n")).toContain(stderr);
				}
			}
		} finally {
			controls.editLane = false;
			rmSync(directory, { recursive: true, force: true });
		}
	},
);

test("replay rejects old unversioned plans that do not pin a Node diagnostic", async () => {
	const { replayReproducer } = await import("../bench/poc/edit-fuzz/lane.ts");
	const directory = mkdtempSync(path.join(tmpdir(), "mal-edit-replay-"));
	try {
		writeFileSync(
			path.join(directory, "reproducer.json"),
			JSON.stringify({ seed: 1, plan: { nodeFails: true } }),
		);
		await expect(replayReproducer(directory, "unused", [])).rejects.toThrow(
			/record its Node diagnostic expectations/,
		);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

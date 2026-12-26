import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { cacheNodeReference } from "../helpers/node-reference-cache.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const FIXTURE = "tests/local/node-sqlite-api.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-node-sqlite-api-"));
let binaries: { compiled: string; interpreted: string };
beforeAll(() => {
	binaries = buildBackendPairFromOneProgramImage({
		fixture: FIXTURE,
		name: "node-sqlite-api",
		mainFile: HOST_MAIN,
		outDir,
	});
});
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
const run = (
	backend: "compiled" | "interpreted",
	scenario: string,
	env: Record<string, string> = {},
) =>
	runToStdout(binaries[backend], {
		env: { NODE_SQLITE_CASE: scenario, ...STRESS_ENV, ...env },
	});
const nodeOutput = cacheNodeReference((scenario: string) =>
	nodeReferenceOutput([FIXTURE], { env: { ...process.env, NODE_SQLITE_CASE: scenario } }),
);

describe.each(["compiled", "interpreted"] as const)(
	"node:sqlite DatabaseSync and StatementSync in %s code",
	(backend) => {
		it.each([
			["errors", "reports SQLite and argument errors with Node's codes"],
			["binding", "binds named and anonymous parameters like Node"],
			["iterate", "iterates rows and invalidates iterators on re-execution"],
			["statement", "exposes columns, SQL text, statistics and close"],
			["functions", "calls user-defined scalar functions and propagates their errors"],
			["aggregates", "runs user-defined aggregate and window functions"],
			["serialize", "serializes and deserializes databases"],
			["authorizer", "consults the authorizer and propagates its errors"],
			["open", "opens deferred databases and reopens closed ones"],
			[
				"sessions",
				"records changesets and applies them with conflict and filter handlers",
			],
			["tag-store", "caches prepared statements for tagged templates"],
			["prototypes", "returns rows, results and iterators with Node's prototypes"],
			[
				"database",
				"reports location, toggles defensive mode, exports constants and disposes",
			],
		])("%s: %s", (scenario) => {
			expect(run(backend, scenario)).toBe(nodeOutput(scenario));
		});

		it("reports the file backing main and returns null for missing or NUL-containing names", () => {
			const database = join(realpathSync(outDir), `${backend}.sqlite`);
			expect(run(backend, "location", { NODE_SQLITE_LOCATION_PATH: database })).toBe(
				`main location: ${JSON.stringify(database)}\n` +
					`explicit main location: ${JSON.stringify(database)}\n` +
					"missing location: null\n" +
					"location with NUL in name: null\n",
			);
		});
	},
);

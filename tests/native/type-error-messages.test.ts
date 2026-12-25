import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	buildNativeBinary,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

/** The messages that `binary` prints for each group of cases, collecting all the time. */
const messagesOf = (binary: string) =>
	JSON.parse(
		runToStdout(binary, {
			env: { MAL_HOST_GC: "1", ...STRESS_ENV },
			timeoutMs: 120_000,
		}),
	) as Record<string, Array<string>>;

const fixture = "tests/local/type-error-messages.mjs";
const reference = JSON.parse(nodeReferenceOutput([fixture])) as ReturnType<
	typeof messagesOf
>;
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-type-error-messages-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe.each(["compiled", "interpreted"] as const)(
	"a TypeError of %s code, as in Node,",
	(backend) => {
		let messages: typeof reference;
		beforeAll(() => {
			const pair = buildBackendPairFromOneProgramImage({
				fixture,
				name: "type-error-messages",
				outDir,
			});
			messages = messagesOf(pair[backend]);
		}, 1_200_000);

		it.each(Object.keys(reference))("%s", (group) => {
			expect(messages[group]).toEqual(reference[group]);
		});
	},
);

it("gives code compiled at run time the same TypeErrors", () => {
	const entry = path.join(outDir, "runtime.mjs");
	const source = `"use strict"; ${readFileSync(fixture, "utf8")}`;
	writeFileSync(entry, `(0, eval)(${JSON.stringify(source)});\n`);
	const binary = buildNativeBinary({
		fixture: entry,
		name: "type-error-messages-runtime",
		outDir,
		evalEnabled: true,
	});
	expect(messagesOf(binary)).toEqual(reference);
}, 1_200_000);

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

let pair: ReturnType<typeof buildBackendPairFromOneProgramImage>;
beforeAll(() => {
	pair = buildBackendPairFromOneProgramImage({
		fixture,
		name: "type-error-messages",
		outDir,
	});
}, 1_200_000);

describe.each(["compiled", "interpreted"] as const)(
	"an error of %s code, as in Node,",
	(backend) => {
		let messages: typeof reference;
		beforeAll(() => {
			messages = messagesOf(pair[backend]);
		}, 1_200_000);

		it.each(Object.keys(reference))("%s", (group) => {
			expect(messages[group]).toEqual(reference[group]);
		});
	},
);

it("gives code compiled at run time the same errors", () => {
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

it("says what is wrong with a pattern literal of code compiled at run time", () => {
	const entry = path.join(outDir, "literals.mjs");
	writeFileSync(
		entry,
		`const compile = [(0, eval), Function];
		const literals = ["/(/", "/a**/g", "/[b-a]/", "/\\\\p{Foo}/u", "/a"];
		const messages = literals.flatMap((literal) => compile.map((run) => {
			try { return run(literal); } catch (error) { return String(error); }
		}));
		console.log(JSON.stringify({ messages }));`,
	);
	const binary = buildNativeBinary({
		fixture: entry,
		name: "pattern-literals",
		outDir,
		evalEnabled: true,
	});
	expect(messagesOf(binary)).toEqual(JSON.parse(nodeReferenceOutput([entry])));
}, 1_200_000);

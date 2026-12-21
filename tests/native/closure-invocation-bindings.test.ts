import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const source = `
function retained(value) {
	function read() { return value.label }
	return () => read
}
function reassigned(value) {
	const read = () => value
	return { read, write(next) { ({ next: value } = { next }) } }
}
function redeclared(value) {
	return () => value()
	function value() { return "hoisted" }
}
function aliased(value) {
	return { read: () => value, args: arguments }
}
function defaultCapture(read = () => value, value = "default") {
	return read
}
function boxed(read = () => this) {
	return [read, this]
}
const first = retained({ label: "first" })()
const second = retained({ label: "second" })()
const reassignment = reassigned("before")
const before = reassignment.read()
reassignment.write("after")
const alias = aliased("argument")
alias.args[0] = "mapped"
const [read, receiver] = boxed.call(17)
console.log(JSON.stringify({
	retained: [first(), second()],
	reassigned: [before, reassignment.read()],
	redeclared: redeclared("argument")(),
	aliased: alias.read(),
	defaultCapture: defaultCapture()(),
	boxed: [read() === receiver, receiver.valueOf(), typeof receiver],
}))
`;

describe("closure invocation bindings", () => {
	const outDir = mkdtempSync(join(tmpdir(), "mal-closure-invocation-"));
	let expected: Record<string, unknown>;
	const actual: Array<Record<string, unknown>> = [];

	beforeAll(() => {
		const fixture = join(outDir, "main.cjs");
		writeFileSync(fixture, source);
		expected = JSON.parse(nodeReferenceOutput([fixture])) as Record<string, unknown>;
		const binaries = buildBackendPairFromOneProgramImage({
			fixture,
			name: "closure-invocation",
			outDir,
			config: resolveBuildConfig({ engine: { eval: false } }),
		});
		const sanitized = ["MAL_ASAN", "MAL_UBSAN", "MAL_TSAN"].some(
			(key) => process.env[key] === "1",
		);
		for (const binary of [binaries.compiled, binaries.interpreted])
			for (const env of sanitized ? [{}] : [{}, STRESS_ENV])
				actual.push(JSON.parse(runToStdout(binary, { env })) as Record<string, unknown>);
	});
	afterAll(() => rmSync(outDir, { recursive: true, force: true }));

	it.each([
		["retained", "keeps each invocation's argument alive through nested closures"],
		["reassigned", "shares a parameter with a nested destructuring assignment"],
		["redeclared", "shares the value of a hoisted function that replaces a parameter"],
		["aliased", "reflects writes through escaped mapped arguments in an escaped closure"],
		["defaultCapture", "resolves a later parameter after a default creates a closure"],
		["boxed", "shares the receiver wrapper with a parameter-default arrow"],
	])("%s %s", (key) => {
		for (const output of actual) expect(output[key]).toEqual(expected[key]);
	});
});

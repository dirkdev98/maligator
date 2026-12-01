import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
} from "../../src/test-harness.ts";

const fixture = "tests/local/node-server-wildcard.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-server-wildcard-"));
let binaries: { compiled: string; interpreted: string };
beforeAll(() => {
	binaries = buildBackendPairFromOneProgramImage({
		fixture,
		name: "node-server-wildcard",
		mainFile: HOST_MAIN,
		outDir,
	});
});
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

function expectNodeListen(mode: string, port = 0) {
	const env = { MAL_WILDCARD_CASE: mode, MAL_WILDCARD_PORT: String(port) };
	const expected = execFileSync(process.execPath, [fixture], {
		env: { ...process.env, ...env },
		encoding: "utf8",
		timeout: 20000,
	});
	for (const binary of [binaries.compiled, binaries.interpreted]) {
		expect(runToStdout(binary, { env })).toBe(expected);
	}
}

it("reports the wildcard address and serves each available loopback family", () => {
	expectNodeListen("default");
});

it("restricts the IPv6 wildcard to IPv6 clients when ipv6Only is true", () => {
	expectNodeListen("only");
});

it("keeps the wildcard dual-stack for a truthy non-boolean ipv6Only", () => {
	expectNodeListen("truthy");
});

it.each([
	["IPv4", "0.0.0.0"],
	["wildcard", undefined],
])("matches Node when another process owns the %s port", async (_family, host) => {
	const holder = createServer();
	const ready = once(holder, "listening");
	holder.listen({ port: 0, host });
	await ready;
	try {
		const address = holder.address();
		if (!address || typeof address === "string") throw new Error("Missing TCP address");
		expectNodeListen("default", address.port);
		expectNodeListen("only", address.port);
	} finally {
		await holder[Symbol.asyncDispose]();
	}
});

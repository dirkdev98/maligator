import { webcrypto } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import {
	createNodeReferenceCache,
	nodeReferenceOutput,
} from "../helpers/node-reference.ts";

const nodeReference = createNodeReferenceCache();
const FIXTURE = "tests/local/webcrypto-ecdh.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-webcrypto-ecdh-"));
let binaries: { compiled: string; interpreted: string };
beforeAll(() => {
	binaries = buildBackendPairFromOneProgramImage({
		fixture: FIXTURE,
		name: "webcrypto-ecdh",
		mainFile: HOST_MAIN,
		outDir,
	});
});
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
const run = (backend: "compiled" | "interpreted", scenario: string) =>
	runToStdout(binaries[backend], {
		env: { WEBCRYPTO_ECDH_CASE: scenario, ...STRESS_ENV },
	});
const nodeOutput = (scenario: string) =>
	nodeReference(scenario, () =>
		nodeReferenceOutput([FIXTURE], {
			env: { ...process.env, WEBCRYPTO_ECDH_CASE: scenario },
		}),
	);

/** The fixture's signing keys, as Node verifies Maligator's signatures with them. */
const SIGNING_KEYS = {
	"P-521": {
		x: "AW6hGcqAzOKvdRlOnjL2lorivGCKEndIPuNPxkZYkYMGyz8EyPHYk8EZnGKzhFj2cd_WfHIO3zz9fga-nrZ2HU4a",
		y: "AbdprjClgyHKOI4c0KPCyl1pLGcebijrNvlvpUN6tTRb3w9OmQNUQd369Kx6lv_SHopVJOiMVvdFAJQeyp6u9GmN",
	},
	"P-256": {
		x: "_tb3f2bd6XsXNS6Y4U1WRtCUbJhPHMoKojwACM7ubWE",
		y: "a7cRqRVfYXUVlYVD5fiwxl3tSmom2kpWB_M8-uLgb7I",
	},
} as const;

async function nodeVerifies(line: string): Promise<boolean> {
	const [curve, hash, signature] = line.split(" ") as [
		keyof typeof SIGNING_KEYS,
		string,
		string,
	];
	const key = await webcrypto.subtle.importKey(
		"jwk",
		{ kty: "EC", crv: curve, ...SIGNING_KEYS[curve] },
		{ name: "ECDSA", namedCurve: curve },
		false,
		["verify"],
	);
	return webcrypto.subtle.verify(
		{ name: "ECDSA", hash },
		key,
		Buffer.from(signature, "hex"),
		new TextEncoder().encode("maligator elliptic curves"),
	);
}

const labels = (output: string) =>
	output
		.trim()
		.split("\n")
		.map((line) => line.split(" ").slice(0, 2).join(" "));

describe.each(["compiled", "interpreted"] as const)(
	"WebCrypto ECDH and X25519 in %s code",
	(backend) => {
		it.each([
			["agree", "derives ECDH and X25519 bits and keys"],
			["formats", "imports and exports key-agreement keys in every format"],
			["errors", "rejects invalid key-agreement keys and parameters"],
			["generate", "generates key pairs that agree and round-trip"],
			["web-push", "encrypts RFC 8291's Web Push message"],
			["ecdsa", "verifies P-521 and SHA-512 ECDSA signatures"],
		])("%s: %s like Node", (scenario) => {
			expect(run(backend, scenario)).toBe(nodeOutput(scenario));
		});

		it("signs with P-521 and with P-256 over SHA-512 so Node verifies", async () => {
			const output = run(backend, "signatures");
			expect(labels(output)).toEqual(labels(nodeOutput("signatures")));
			for (const line of output.trim().split("\n"))
				expect(await nodeVerifies(line)).toBe(true);
		});
	},
);

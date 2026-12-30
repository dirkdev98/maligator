import { describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import { buildNativeBinary, runToStdout, STRESS_ENV } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/kept-slow-paths.mjs";
const receivers = "tests/local/site-receivers.mjs";
const names = "tests/local/site-names.mjs";
const nameReceivers = "tests/local/site-name-receivers.mjs";

describe.each([
	{ nativeStackRoots: "conservative", realms: false },
	{ nativeStackRoots: "conservative", realms: true },
	{ nativeStackRoots: "precise", realms: false },
] as const)(
	"slow paths with $nativeStackRoots roots (realms: $realms)",
	({ nativeStackRoots, realms }) => {
		it("preserves values across a throwing, collecting or reentrant accessor and a version exit", () => {
			const binaryPath = buildNativeBinary({
				fixture,
				name: `kept-slow-paths-${nativeStackRoots}-${realms}`,
				nativeStackRoots,
				config: resolveBuildConfig({ engine: { realms } }),
			});
			expect(
				runToStdout(binaryPath, {
					env: { MAL_HOST_GC: "1", MAL_GC_VERIFY: "1" },
				}),
			).toBe(nodeReferenceOutput(["--expose-gc", fixture]));
		});

		const build = (fixture: string, name: string) =>
			buildNativeBinary({
				fixture,
				name: `${name}-${nativeStackRoots}-${realms}`,
				nativeStackRoots,
				config: resolveBuildConfig({ engine: { realms } }),
			});

		it("reads the field that each object has, whatever its site read before", () => {
			const binaryPath = build(receivers, "site-receivers");
			const expected = nodeReferenceOutput([receivers]);
			expect(runToStdout(binaryPath, {})).toBe(expected);
			expect(runToStdout(binaryPath, { env: STRESS_ENV, timeoutMs: 120_000 })).toBe(
				expected,
			);
		});

		it("reads what each object inherits, lacks or has in a table, also after those change", () => {
			const binaryPath = build(names, "site-names");
			expect(runToStdout(binaryPath, {})).toBe(nodeReferenceOutput([names]));
		});

		it("reads names of other types of objects and of tables whose entries come and go", () => {
			const binaryPath = build(nameReceivers, "site-name-receivers");
			expect(runToStdout(binaryPath, {})).toBe(nodeReferenceOutput([nameReceivers]));
		});
	},
);

import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	resolveHarnessExecutionInvocation,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { cacheNodeReference } from "../helpers/node-reference-cache.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const parentFixture = "tests/local/node-child-process-ipc.mjs";
const childFixture = "tests/local/node-child-process-ipc-child.mjs";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-child-ipc-"));
const config = resolveBuildConfig({
	engine: { eval: false, realms: false, regexp: false, intl: { enabled: false } },
});
let parent: ReturnType<typeof buildBackendPairFromOneProgramImage>;
let child: typeof parent;
beforeAll(() => {
	parent = buildBackendPairFromOneProgramImage({
		fixture: parentFixture,
		name: "ipc-parent",
		outDir,
		config,
	});
	child = buildBackendPairFromOneProgramImage({
		fixture: childFixture,
		name: "ipc-child",
		outDir,
		config,
	});
});
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

// Node can reap an abruptly exiting child before reading EOF. Maligator drains
// the channel before publishing exit, so only Node's observations are reordered.
function nodeSpawnTranscript(stdout: string): string {
	const channel: Array<string> = [];
	const lifecycle: Array<string> = [];
	for (const line of stdout.trimEnd().split("\n")) {
		if (line.startsWith("exit ") || line.startsWith("close ")) lifecycle.push(line);
		else channel.push(line);
	}
	expect(lifecycle).toEqual(["exit 0 null", "close 0 null"]);
	return `${[...channel, ...lifecycle].join("\n")}\n`;
}

function runNodeParent(env: NodeJS.ProcessEnv) {
	return nodeReferenceOutput([parentFixture], {
		env: { ...process.env, ...env },
		timeout: 10000,
	});
}

const nodeTranscript = cacheNodeReference((mode: string) => {
	const stdout = runNodeParent({
		MAL_IPC_MODE: mode,
		MAL_IPC_ENTRY: childFixture,
		MAL_IPC_EXEC: process.execPath,
	});
	return mode === "spawn" ? nodeSpawnTranscript(stdout) : stdout;
});

it.each([
	["delivers fork messages in order across partial writes and disconnect", "exchange"],
	["drains an explicit IPC descriptor before publishing child exit", "spawn"],
	["disconnects from the parent and lets the child observe EOF", "parent-disconnect"],
	["lets a child with an explicitly unreferenced channel exit", "idle"],
])("%s", (_name, mode) => {
	const expected = nodeTranscript(mode);
	for (const backend of ["compiled", "interpreted"] as const) {
		const invocation = resolveHarnessExecutionInvocation(child[backend]);
		const env = {
			...STRESS_ENV,
			MAL_IPC_MODE: mode,
			MAL_IPC_ENTRY: invocation.args[0] ?? invocation.executable,
			MAL_IPC_EXEC: invocation.args.length ? invocation.executable : "",
		};
		expect(runToStdout(parent[backend], { env })).toBe(expected);
	}
});

it("exchanges JSON with Node on either side of the IPC pipe", () => {
	const node = {
		MAL_IPC_MODE: "spawn",
		MAL_IPC_ENTRY: childFixture,
		MAL_IPC_EXEC: process.execPath,
	};

	const expected = nodeTranscript("spawn");
	expect(runToStdout(parent.compiled, { env: node })).toBe(expected);
	expect(
		nodeSpawnTranscript(
			runNodeParent({ ...node, MAL_IPC_ENTRY: child.compiled, MAL_IPC_EXEC: "" }),
		),
	).toBe(expected);
});

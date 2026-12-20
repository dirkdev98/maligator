import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import * as path from "node:path";
import { createInterface } from "node:readline";
import { afterAll, expect, test } from "vitest";
import { buildsNative, preparedPack, removeProjects, scratchRoot } from "./support.ts";

const cli = path.resolve(import.meta.dirname, "../../src/driver/cli.ts");
const app = path.resolve(import.meta.dirname, "../fixtures/express-5/app.js");

const requests: ReadonlyArray<readonly [string, RequestInit?]> = [
	["/users/alice%20smith?color=blue&color=red"],
	["/middleware"],
	["/missing"],
	["/async-error"],
	["/cookie"],
	["/assets/hello.txt"],
	[
		"/json",
		{
			method: "POST",
			headers: { "content-type": "application/json" },
			body: '{"ready":true}',
		},
	],
	[
		"/form",
		{
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: "item=one&item=two",
		},
	],
];

afterAll(removeProjects);

async function serve(command: string, args: ReadonlyArray<string>) {
	const child = spawn(command, args, {
		env: { ...process.env, PORT: "0" },
		stdio: ["ignore", "pipe", "pipe"],
	});
	const lines = createInterface({ input: child.stdout });
	let stderr = "";
	child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
		stderr += chunk;
	});
	const closed = once(child, "close");
	try {
		const ready = await Promise.race([
			once(lines, "line", { signal: AbortSignal.timeout(10_000) }),
			closed.then(([code, signal]) => {
				throw new Error(`Express exited before listening (${code ?? signal})\n${stderr}`);
			}),
		]);
		const origin = /^Express 5 fixture listening on (http:\/\/127\.0\.0\.1:\d+)$/.exec(
			String(ready[0]),
		)?.[1];
		if (!origin) throw new Error(`Unexpected startup output: ${String(ready[0])}`);
		const responses = [];
		for (const [route, options] of requests) {
			const response = await fetch(origin + route, {
				...options,
				redirect: "manual",
				signal: AbortSignal.timeout(5_000),
			});
			const headers = new Headers(response.headers);
			expect(Number.isFinite(Date.parse(headers.get("date") ?? ""))).toBe(true);
			headers.delete("date");
			responses.push({
				status: response.status,
				headers: Object.fromEntries(headers),
				body: await response.text(),
			});
		}
		child.kill("SIGTERM");
		const exit = await Promise.race([
			closed,
			once(lines, "error", { signal: AbortSignal.timeout(5_000) }),
		]);
		expect(exit).toEqual([0, null]);
		expect(stderr).toBe("");
		return responses;
	} finally {
		lines.close();
		if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
		await closed;
	}
}

test.skipIf(!buildsNative)(
	"the compiled Express app serves the same responses and shuts down like Node",
	async () => {
		const root = scratchRoot();
		const output = path.join(root, "express");
		const built = spawnSync(
			process.execPath,
			[
				cli,
				"build",
				app,
				"-o",
				output,
				"--pack",
				preparedPack(),
				"--store",
				path.join(root, "store"),
			],
			{ encoding: "utf8", timeout: 60_000 },
		);
		expect(built.status, built.stderr).toBe(0);
		const node = await serve(process.execPath, [app]);
		expect(await serve(output, [])).toEqual(node);
	},
	60_000,
);

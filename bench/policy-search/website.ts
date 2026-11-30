import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, openSync, readFileSync } from "node:fs";
import { Agent, request } from "node:http";
import * as path from "node:path";
import type { Readable } from "node:stream";
import {
	command,
	done,
	OutputMismatchError,
	readResources,
	timeTool,
} from "../../scripts/policy-search-process.ts";
import type { Resources } from "../../scripts/policy-search-process.ts";
import type { ExplorerAsset } from "../../website/responses.ts";

interface RequestCase {
	path: string;
	status: number;
	method?: string;
	headers?: Record<string, string>;
}

function requests(source: string): Array<RequestCase> {
	const assets = JSON.parse(
		readFileSync(path.join(source, ".cache/explorer-site/current/manifest.json"), "utf8"),
	) as Array<ExplorerAsset>;
	const wasm = assets.find(
		(asset) => asset.type === "application/wasm" && asset.encoding === "br",
	);
	const script = assets.find(
		(asset) => asset.file.startsWith("explorer.") && asset.file.endsWith(".js"),
	);
	if (wasm === undefined || script === undefined)
		throw new Error("Explorer manifest lacks WASM or script");
	const mix: Array<RequestCase> = [
		{ path: "/", status: 200 },
		{ path: "/docs", status: 200 },
		{ path: "/guides", status: 200 },
		{ path: "/api", status: 200 },
		{ path: "/compatibility", status: 200 },
		{ path: "/explorer", status: 200 },
		{ path: script.url, status: 200 },
		{ path: script.url, status: 304, headers: { "If-None-Match": `"${script.digest}"` } },
		{ path: wasm.url, status: 200, method: "HEAD", headers: { "Accept-Encoding": "br" } },
		{ path: wasm.url, status: 406, headers: { "Accept-Encoding": "identity" } },
		{ path: "/favicon.ico", status: 200 },
		{ path: "/.well-known/maligator-site.json", status: 200 },
		{ path: "/missing", status: 404 },
		{ path: "/", status: 405, method: "POST" },
	];
	return [
		{ path: wasm.url, status: 200, headers: { "Accept-Encoding": "br" } },
		...Array.from({ length: 30 }, () => mix).flat(),
	];
}

const responseHeaders = [
	"allow",
	"cache-control",
	"content-encoding",
	"content-length",
	"content-security-policy",
	"content-type",
	"etag",
	"referrer-policy",
	"vary",
	"x-content-type-options",
];

async function replay(
	port: number,
	cases: Array<RequestCase>,
	abort: AbortSignal,
): Promise<string> {
	const agent = new Agent({ keepAlive: true, maxSockets: 1 });
	const digest = createHash("sha256");
	try {
		for (const test of cases) {
			const result = await new Promise<{
				status?: number;
				headers: Array<[string, string | Array<string> | undefined]>;
				body: string;
			}>((resolve, reject) => {
				const req = request(
					{
						host: "127.0.0.1",
						port,
						path: test.path,
						method: test.method ?? "GET",
						headers: test.headers,
						agent,
						signal: abort,
					},
					(res) => {
						const body = createHash("sha256");
						res.on("data", (bytes: Buffer) => body.update(bytes));
						res.once("error", reject);
						res.once("end", () =>
							resolve({
								status: res.statusCode,
								headers: responseHeaders.map((name) => [name, res.headers[name]]),
								body: body.digest("hex"),
							}),
						);
					},
				);
				req.setTimeout(10_000, () => req.destroy(new Error(`timeout for ${test.path}`)));
				req.once("error", reject);
				req.end();
			});
			if (result.status !== test.status) {
				throw new OutputMismatchError(
					`Website ${test.method ?? "GET"} ${test.path}: returned ${result.status}, expected ${test.status}`,
				);
			}
			digest.update(JSON.stringify(result));
		}
		return digest.digest("hex");
	} finally {
		agent.destroy();
	}
}

function ready(stdout: Readable): Promise<number> {
	return new Promise((resolve, reject) => {
		let output = "";
		stdout.setEncoding("utf8");
		stdout.on("data", (chunk: string) => {
			output = (output + chunk).slice(-8192);
			const port = Number(
				output.match(/Maligator site listening on http:\/\/127\.0\.0\.1:(\d+)/)?.[1],
			);
			if (Number.isInteger(port) && port > 0 && port <= 65535) resolve(port);
		});
		stdout.once("end", () =>
			reject(new Error(`Website exited before binding: ${output.trim()}`)),
		);
		stdout.once("error", reject);
	});
}

/** Replay the mix over a single loopback connection. The timed process is the server. */
export async function runWebsite(
	binary: string,
	source: string,
	env: NodeJS.ProcessEnv,
	logs: string,
	label: string,
	abort: AbortSignal,
): Promise<{ outputDigest: string; resources: Resources }> {
	const cases = requests(source);
	const report = path.join(logs, `${label}.time`);
	const errors = path.join(logs, `${label}.err`);
	const lifetime = new AbortController();
	const signal = AbortSignal.any([abort, lifetime.signal, AbortSignal.timeout(120_000)]);
	signal.throwIfAborted();
	const errorFile = openSync(errors, "w");
	const start = performance.now();
	try {
		const timer = spawn(
			"/usr/bin/nice",
			["-n", "15", timeTool, "-l", "-o", report, binary],
			{
				cwd: source,
				env: { ...env, SITE_HOST: "127.0.0.1", PORT: "0" },
				stdio: ["ignore", "pipe", errorFile],
				detached: true,
			},
		);
		const exit = done(timer, signal);
		try {
			const port = await Promise.race([
				ready(timer.stdout!),
				exit.then(({ code }) => {
					throw new Error(`Website exited ${code} before binding. See ${errors}`);
				}),
			]);
			const serverPid = Number(command("/usr/bin/pgrep", ["-P", String(timer.pid)]));
			if (!Number.isSafeInteger(serverPid) || serverPid <= 1)
				throw new Error("Cannot identify timed server");
			const outputDigest = await replay(port, cases, signal);
			process.kill(serverPid, "SIGTERM");
			// The timer commonly returns the server's signal as status 143.
			const result = await exit;
			signal.throwIfAborted();
			if (result.code !== 0 && result.code !== 143 && result.signal !== "SIGTERM")
				throw new Error(`Website exited ${result.code ?? result.signal}. See ${errors}`);
			return {
				outputDigest,
				resources: readResources(report, performance.now() - start),
			};
		} finally {
			lifetime.abort();
			await exit.catch(() => {});
		}
	} finally {
		closeSync(errorFile);
	}
}

import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
	cpSync,
	existsSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	writeFileSync,
} from "node:fs";
import * as path from "node:path";
import { createInterface } from "node:readline";
import { afterAll, beforeAll, expect, test } from "vitest";
import { requireBuild } from "../../bench/poc/scaling/harness.ts";
import {
	build,
	buildsNative,
	DRIVER_HOSTS,
	driverFor,
	preparedPack,
	removeProjects,
	scratchRoot,
} from "./support.ts";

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

let pack = "";
beforeAll(() => {
	if (buildsNative) pack = preparedPack();
}, 30 * 60_000);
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
				pack,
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

/** Copies a package that `importer` finds, and all it depends on, to the `node_modules` of `root`. */
function copyPackage(name: string, importer: string, root: string): void {
	let directory = importer;
	while (!existsSync(path.join(directory, "node_modules", name)))
		directory = path.dirname(directory);
	const source = realpathSync(path.join(directory, "node_modules", name));
	const manifest = (from: string) =>
		JSON.parse(readFileSync(path.join(from, "package.json"), "utf8")) as {
			version: string;
			dependencies?: Record<string, string>;
		};
	const { version, dependencies = {} } = manifest(source);
	const target = path.join(root, "node_modules", name);
	if (existsSync(target)) {
		expect(manifest(target).version, `one version of ${name}`).toBe(version);
		return;
	}
	cpSync(source, target, {
		recursive: true,
		filter: (file) =>
			!path.relative(source, file).split(path.sep).includes("node_modules"),
	});
	for (const dependency of Object.keys(dependencies))
		copyPackage(dependency, source, root);
}

test.skipIf(!buildsNative).each(DRIVER_HOSTS)(
	"on the %s host, an edit in a package that Express copies into its callers changes the routes like Node, and undoing it restores the build",
	async (host) => {
		const driver = driverFor(host, pack);
		const root = scratchRoot();
		const source = path.join(root, "app");
		cpSync(path.dirname(app), source, {
			recursive: true,
			filter: (file) => path.basename(file) !== "node_modules",
		});
		copyPackage("express", path.dirname(app), source);
		mkdirSync(path.join(root, "out"));
		const target = {
			root,
			graph: {
				root: source,
				entry: path.join(source, path.basename(app)),
				files: [],
				leaves: [],
				sourceBytes: 0,
			},
			options: { leaves: 0, modules: 0, variant: "wide" as const, terms: 0 },
			store: path.join(root, "store"),
			output: path.join(root, "out", "express"),
		};
		const rebuild = (step: string, store = target.store) => {
			const { families } = requireBuild(
				step,
				build({ ...target, store }, pack, [], driver),
			);
			return {
				executable: readFileSync(target.output),
				emitted: families
					.filter(({ action }) => action === "emitted")
					.map(({ id }) => id),
			};
		};
		const responses = async () => {
			const served = await serve(target.output, []);
			expect(served).toEqual(await serve(process.execPath, [target.graph.entry]));
			return served;
		};
		const file = path.join(source, "node_modules/path-to-regexp/dist/index.js");
		const text = readFileSync(file, "utf8");
		// The router encodes the text of every path with this function.
		const edited = text.replace("= (value) => value;", '= (value) => value + "x";');
		expect(edited).not.toBe(text);

		const { executable } = rebuild("Express");
		const routes = await responses();

		writeFileSync(file, edited);
		const moved = rebuild("Express with other routes");
		expect(moved.emitted.length).toBeGreaterThan(1);
		for (const id of moved.emitted) expect(id).toContain("node_modules/path-to-regexp/");
		expect(await responses()).not.toEqual(routes);
		const clean = rebuild("Express with other routes, clean", path.join(root, "clean"));
		expect(clean.executable.equals(moved.executable)).toBe(true);

		writeFileSync(file, text);
		const restored = rebuild("Express again");
		expect(restored.emitted).toEqual([]);
		expect(restored.executable.equals(executable)).toBe(true);
	},
	180_000,
);

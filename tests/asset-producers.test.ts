import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { ProducerCommand } from "../contracts/platform/asset-producer-use.ts";
import {
	canonicalEmbedDeclaration,
	CommandProducers,
	WatchProducers,
	producerTasks,
	runBuildProducers,
} from "../src/asset-producers.ts";
import type { EmbedRequest } from "../src/asset-producers.ts";
import { BuildConfigError } from "../src/build-config.ts";

const root = mkdtempSync(path.join(tmpdir(), "mal-asset-producers-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function declare(file: string, options: Omit<EmbedRequest, "kind" | "specifier">) {
	return canonicalEmbedDeclaration(
		{ kind: "directory", specifier: file, ...options },
		path.join(root, file),
		(cwd) => path.join(root, cwd ?? "."),
	);
}

function freePort(): Promise<number> {
	return new Promise((resolve) => {
		const server = createServer().listen(0, "127.0.0.1", () => {
			const { port } = server.address() as { port: number };
			server.close(() => resolve(port));
		});
	});
}

const build = { command: ["make"] };
const watch = { command: ["serve"], url: "http://127.0.0.1:1" };
const modes = (
	command: ProducerCommand,
	...declarations: Array<ReturnType<typeof declare>>
) => producerTasks(declarations, command).map((task) => task.mode);

describe("asset producer selection", () => {
	it("builds for build and run, uses existing files for test and watches in dev", () => {
		const both = declare("web", { build, watch });
		expect(modes("build", both)).toEqual(["build"]);
		expect(modes("run", both)).toEqual(["build"]);
		expect(modes("test", both)).toEqual([]);
		expect(modes("dev", both)).toEqual(["watch"]);
		expect(modes("dev", declare("css", { build }))).toEqual(["build"]);
	});

	it("follows the declaration's use option", () => {
		const declaration = declare("web", {
			build,
			watch,
			use: { build: "existing", run: "watch", test: "build", dev: "existing" },
		});
		expect(modes("build", declaration)).toEqual([]);
		expect(modes("run", declaration)).toEqual(["watch"]);
		expect(modes("test", declaration)).toEqual(["build"]);
		expect(modes("dev", declaration)).toEqual([]);
	});

	it("runs one task for declarations that share a producer", () => {
		const tasks = producerTasks(
			[declare("web/dist", { build }), declare("web/assets", { build })],
			"build",
		);
		expect(tasks).toHaveLength(1);
		expect(tasks[0]!.outputs).toEqual([
			path.join(root, "web/dist"),
			path.join(root, "web/assets"),
		]);
	});
});

describe("asset producer processes", () => {
	it("handles a synchronous spawn failure beside a failing watcher and can retry", async () => {
		const cwd = path.join(root, "batch-watcher");
		const tasks = producerTasks(
			[
				declare("retry", {
					watch: {
						command: [process.execPath, "-e", "setInterval(() => {}, 1000)"],
						cwd: "batch-watcher",
					},
				}),
				declare("invalid", { watch: { command: [process.execPath, "\0"] } }),
			],
			"dev",
		);
		const [retry] = tasks;
		const watchers = new WatchProducers(() => {});
		try {
			const failed = watchers.ensure(tasks);
			await expect(failed).rejects.toThrow(BuildConfigError);
			await expect(failed).rejects.toThrow(`(in ${root})`);
			await expect(watchers.ensure([retry!])).rejects.toThrow(cwd);
			mkdirSync(cwd);
			await watchers.ensure([retry!]);
			expect(watchers.running).toBe(true);
		} finally {
			await watchers.close();
		}
	});

	it("reports a missing URL-free watcher to concurrent callers and can start it later", async () => {
		const directory = path.join(root, "late-watcher");
		const command = [process.execPath, "-e", "setInterval(() => {}, 1000)"];
		const tasks = producerTasks(
			[declare("watched", { watch: { command, cwd: "late-watcher" } })],
			"dev",
		);
		const watchers = new WatchProducers(() => {});
		try {
			const missing = `cannot run ${command.join(" ")} (in ${directory})`;
			await Promise.all([
				expect(watchers.ensure(tasks)).rejects.toThrow(missing),
				expect(watchers.ensure(tasks)).rejects.toThrow(missing),
			]);
			mkdirSync(directory);
			await watchers.ensure(tasks);
			expect(watchers.running).toBe(true);
		} finally {
			await watchers.close();
		}
	});

	it("runs a build producer in its directory and reports a failure", () => {
		const output = path.join(root, "built.txt");
		const script = `require("node:fs").writeFileSync("built.txt", process.cwd())`;
		runBuildProducers(
			producerTasks(
				[declare("built.txt", { build: { command: [process.execPath, "-e", script] } })],
				"build",
			),
			() => {},
		);
		expect(readFileSync(output, "utf8")).toBe(root);
		expect(() =>
			runBuildProducers(
				producerTasks(
					[
						declare("failed", {
							build: { command: [process.execPath, "-e", "process.exit(3)"] },
						}),
					],
					"build",
				),
				() => {},
			),
		).toThrow(BuildConfigError);
	});

	it.skipIf(process.platform === "win32")(
		"waits for a watcher's server and stops its process group",
		async () => {
			const port = await freePort();
			const pidFile = path.join(root, "grandchild.pid");
			const server = path.join(root, "server.cjs");
			writeFileSync(
				server,
				`const { spawn } = require("node:child_process");
const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
setTimeout(() => {
	require("node:http")
		.createServer((_request, response) => response.end("ok"))
		.listen(${port}, "127.0.0.1");
}, 300);
`,
			);
			const watchers = new WatchProducers(() => {});
			try {
				await watchers.ensure(
					producerTasks(
						[
							declare("served", {
								watch: {
									command: [process.execPath, server],
									url: `http://127.0.0.1:${port}/`,
								},
							}),
						],
						"dev",
					),
				);
				expect(await (await fetch(`http://127.0.0.1:${port}/`)).text()).toBe("ok");
			} finally {
				await watchers.close();
			}
			const grandchild = Number(readFileSync(pidFile, "utf8"));
			await expect
				.poll(
					() => {
						try {
							process.kill(grandchild, 0);
							return false;
						} catch (error) {
							if (error instanceof Error && "code" in error && error.code === "ESRCH")
								return true;
							throw error;
						}
					},
					{ timeout: 2_000 },
				)
				.toBe(true);
		},
	);

	it("fails a generation whose watcher exits before its server answers and starts it again for the next", async () => {
		const runs = path.join(root, "watcher-runs.txt");
		writeFileSync(runs, "");
		const port = await freePort();
		const script = `const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(runs)}, "run\\n");
if (fs.readFileSync(${JSON.stringify(runs)}, "utf8").split("\\n").length < 3) process.exit(4);
require("node:http").createServer((_, response) => response.end()).listen(${port}, "127.0.0.1");`;
		const tasks = producerTasks(
			[
				declare("restarted", {
					watch: {
						command: [process.execPath, "-e", script],
						url: `http://127.0.0.1:${port}/`,
					},
				}),
			],
			"dev",
		);
		const watchers = new WatchProducers(() => {});
		try {
			await expect(watchers.ensure(tasks)).rejects.toThrow(/stopped with exit code 4/);
			await watchers.ensure(tasks);
		} finally {
			await watchers.close();
		}
		expect(readFileSync(runs, "utf8")).toBe("run\nrun\n");
	});

	it("runs a failed build producer again for the next generation and a succeeded one once", async () => {
		const runs = path.join(root, "generation-runs.txt");
		const output = path.join(root, "generation.txt");
		writeFileSync(runs, "");
		const script = `const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(runs)}, "run\\n");
if (fs.readFileSync(${JSON.stringify(runs)}, "utf8").split("\\n").length < 3) process.exit(3);
fs.writeFileSync(${JSON.stringify(output)}, "fresh");`;
		const declaration = declare("generation.txt", {
			build: { command: [process.execPath, "-e", script] },
		});
		const producers = new CommandProducers("dev", () => {});
		try {
			await expect(producers.prepare([declaration])).rejects.toThrow(BuildConfigError);
			await producers.prepare([declaration]);
			await producers.prepare([declaration]);
		} finally {
			await producers.close();
		}
		expect(readFileSync(output, "utf8")).toBe("fresh");
		expect(readFileSync(runs, "utf8")).toBe("run\nrun\n");
	});
});

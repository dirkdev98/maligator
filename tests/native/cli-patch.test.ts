import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

const cli = path.resolve(import.meta.dirname, "../../src/index.ts");
const directory = mkdtempSync(path.join(tmpdir(), "mal-cli-patch-"));

afterAll(() => {
	rmSync(directory, { recursive: true, force: true });
});

describe.skipIf(process.platform !== "darwin" || process.arch !== "arm64")(
	"fresh commands patch a cached executable",
	() => {
		it.each([
			{ command: "run", files: ["entry.mjs"], source: "console.log(message());\n" },
			{
				command: "test",
				files: ["answer.test.mjs", "again.test.mjs"],
				source:
					'import { test } from "maligator:test";\ntest("prints the answer", () => console.log(message()));\n',
			},
		])(
			"$command starts the edited executable without linking again",
			({ command, files, source }) => {
				const root = path.join(directory, command);
				mkdirSync(root);
				for (const file of files)
					writeFileSync(
						path.join(root, file),
						`import { message } from "./message.mjs";\n${source}`,
					);
				const args = [
					cli,
					command,
					...(command === "test" ? ["--isolate"] : []),
					...files,
					"--verbose",
				];
				const execute = (message: string) => {
					writeFileSync(
						path.join(root, "message.mjs"),
						`export function message() { return ${JSON.stringify(message)}; }\n`,
					);
					const result = spawnSync(process.execPath, args, {
						cwd: root,
						env: { ...process.env, MALIGATOR_CACHE_DIR: path.join(root, "cache") },
						encoding: "utf8",
						timeout: 60_000,
					});
					expect(result.status, result.stderr).toBe(0);
					expect(result.stdout.split(message)).toHaveLength(files.length + 1);
					return result.stderr;
				};
				expect(execute("first answer").match(/\b1 links\)/g)).toHaveLength(files.length);
				expect(execute("later answer").match(/\b0 links\)/g)).toHaveLength(files.length);
				expect(execute("third answer").match(/\b0 links\)/g)).toHaveLength(files.length);
			},
		);

		it("keeps a concurrently running generation and retires an idle one", async () => {
			const root = path.join(directory, "concurrent");
			mkdirSync(root);
			writeFileSync(
				path.join(root, "entry.mjs"),
				`
import { existsSync } from "node:fs";
import process from "node:process";
import { message } from "./message.mjs";
console.log(message());
if (process.env.HOLD_PROGRAM === "1") {
	const timer = setInterval(() => {
		if (!existsSync("release")) return;
		clearInterval(timer);
		console.log(message());
	}, 10);
}
`,
			);
			const args = [cli, "run", "entry.mjs", "--verbose"];
			const env = { ...process.env, MALIGATOR_CACHE_DIR: path.join(root, "cache") };
			const write = (value: string) =>
				writeFileSync(
					path.join(root, "message.mjs"),
					`export function message() { return ${JSON.stringify(value)}; }\n`,
				);
			write("first answer");
			const child = spawn(process.execPath, args, {
				cwd: root,
				env: { ...env, HOLD_PROGRAM: "1" },
				stdio: ["ignore", "pipe", "pipe"],
			});
			const exit = once(child, "close");
			let output = "";
			let diagnostics = "";
			child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
				output += chunk;
			});
			child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
				diagnostics += chunk;
			});
			const currentExecutable = (report: string) => {
				const match = /^built: (.+) in \d+ ms/m.exec(report);
				expect(match, report).not.toBeNull();
				return match![1]!;
			};
			const run = (message: string) => {
				write(message);
				const result = spawnSync(process.execPath, args, {
					cwd: root,
					env,
					encoding: "utf8",
					timeout: 60_000,
				});
				expect(result.status, result.stderr).toBe(0);
				expect(result.stderr).toMatch(/\b0 links\)/);
				expect(result.stdout).toBe(`${message}\n`);
				return currentExecutable(result.stderr);
			};
			try {
				await vi.waitFor(() => expect(output).toBe("first answer\n"), 15_000);
				const first = currentExecutable(diagnostics);
				const second = run("later answer");
				expect(existsSync(first)).toBe(true);
				writeFileSync(path.join(root, "release"), "");
				expect(await exit).toEqual([0, null]);
				expect(output).toBe("first answer\nfirst answer\n");
				run("third answer");
				expect(existsSync(second)).toBe(false);
			} finally {
				child.kill();
			}
		}, 60_000);
	},
);

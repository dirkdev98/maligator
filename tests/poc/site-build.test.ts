import { execFileSync, spawn } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, symlinkSync } from "node:fs";
import * as path from "node:path";
import { createInterface } from "node:readline";
import { afterAll, expect, test } from "vitest";
import {
	buildsNative,
	hostTarget,
	preparedPack,
	removeProjects,
	scratchRoot,
} from "./support.ts";

const repositoryRoot = path.resolve(import.meta.dirname, "../..");
// The site's container runs x86-64 Linux, so its preparation is covered on that host.
const container = hostTarget === "x86_64-unknown-linux-gnu";

/**
 * A repository with only what the site is generated from. Its one commit keeps the charts,
 * which show the whole history, small, and the build changes tracked files.
 */
function siteProject(): string {
	const root = scratchRoot();
	for (const file of [
		"website",
		"src",
		"bench/baseline.json",
		"scripts/test262.json",
		"tests/wpt/curated.json",
		"tests/wpt/expectations.json",
		"package.json",
		".oxfmtrc.json",
	]) {
		mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
		cpSync(path.join(repositoryRoot, file), path.join(root, file), { recursive: true });
	}
	const git = (...args: Array<string>) =>
		execFileSync("git", args, { cwd: root, stdio: "pipe" });
	git("init", "--quiet");
	git("add", ".");
	git(
		"-c",
		"user.name=Website test",
		"-c",
		"user.email=website@example.com",
		"commit",
		"--quiet",
		"--no-gpg-sign",
		"-m",
		"fixture",
	);
	symlinkSync(path.join(repositoryRoot, "node_modules"), path.join(root, "node_modules"));
	return root;
}

afterAll(removeProjects);

test.runIf(buildsNative)(
	"the site build produces a server that answers with the generated pages",
	{ timeout: 20 * 60_000 },
	async () => {
		const root = siteProject();
		const output = execFileSync(
			process.execPath,
			[
				path.join(repositoryRoot, "scripts/site-build.ts"),
				...(container ? ["--container"] : []),
			],
			{
				cwd: root,
				env: { ...process.env, MALIGATOR_RUNTIME_PACK: preparedPack() },
				encoding: "utf8",
			},
		);
		const binary = container
			? path.join(root, ".cache/site-container/current/maligator-site")
			: output.trim().split("\n").at(-1)!;
		const documentation = `.cache/documentation/${container ? "container" : "plain"}`;
		const server = spawn(binary, {
			env: { ...process.env, PORT: "0", SITE_HOST: "127.0.0.1" },
			stdio: ["ignore", "pipe", "inherit"],
		});
		try {
			let origin: string | undefined;
			for await (const line of createInterface({ input: server.stdout })) {
				origin = /http:\S+$/.exec(line)?.[0];
				break;
			}
			for (const [route, file] of [
				["/", "website/index.html"],
				["/compatibility", "website/compatibility.html"],
				["/favicon.ico", "website/favicon.ico"],
				["/docs", `${documentation}/docs.html`],
				["/llms.txt", `${documentation}/llms.txt`],
				["/.well-known/maligator-site.json", ".cache/website-build/deployment.json"],
			] as const) {
				const response = await fetch(new URL(route, origin));
				expect(response.status, route).toBe(200);
				expect(Buffer.from(await response.arrayBuffer()), route).toEqual(
					readFileSync(path.join(root, file)),
				);
			}
		} finally {
			server.kill();
		}
	},
);

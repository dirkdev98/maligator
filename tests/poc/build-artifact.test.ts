import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
	buildsNative,
	hostTarget,
	preparedPack,
	removeProjects,
	scratchRoot,
} from "./support.ts";

const repository = path.resolve(import.meta.dirname, "../..");

afterAll(removeProjects);

describe.skipIf(!buildsNative)("maligator build --artifact", () => {
	let pack = "";
	beforeAll(() => {
		pack = preparedPack();
	}, 30 * 60_000);

	/** A project directory that is the only entry of its parent. */
	function projectWith(files: Readonly<Record<string, string>>): string {
		const root = path.join(realpathSync(scratchRoot()), "app");
		for (const [file, text] of Object.entries(files)) {
			mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
			writeFileSync(path.join(root, file), text);
		}
		return root;
	}

	const buildArtifact = (root: string, directory: string) =>
		spawnSync(
			process.execPath,
			[
				path.join(repository, "src/index.ts"),
				...["build", "main.mjs", "--production", "--artifact", directory],
			],
			{
				cwd: root,
				env: {
					...process.env,
					MALIGATOR_CACHE_DIR: path.join(root, "cache"),
					MALIGATOR_RUNTIME_PACK: pack,
				},
				encoding: "utf8",
			},
		);

	test("runs from another directory once the project and its caches are gone", () => {
		const root = projectWith({
			"package.json": '{ "name": "@example/greeter", "type": "module" }\n',
			"main.mjs": `import { once } from "node:events";
import { Worker } from "node:worker_threads";
import { embedDirectory, embedFile } from "maligator:assets";
const page = embedFile("./page.txt");
const pages = embedDirectory("./pages");
const [answer] = await once(new Worker(new URL("./job.mjs", import.meta.url)), "message");
console.log(page.text().trim(), pages.files().map((file) => file.path).join(), answer);
process.exit(0);
`,
			"job.mjs":
				'import { parentPort } from "node:worker_threads";\nparentPort.postMessage("job");\n',
			"page.txt": "page\n",
			"pages/a.txt": "a\n",
		});
		const { status, stdout, stderr } = buildArtifact(root, "dist/greeter");
		expect(status, stderr).toBe(0);
		expect(stdout).toBe(`${path.join(root, "dist/greeter")}\n`);

		const deployed = path.join(root, "../deployed");
		renameSync(path.join(root, "dist/greeter"), deployed);
		rmSync(root, { recursive: true });
		expect(
			readdirSync(deployed, { recursive: true, withFileTypes: true })
				.filter((entry) => entry.isFile())
				.map((entry) => path.relative(deployed, path.join(entry.parentPath, entry.name)))
				.sort(),
		).toEqual([
			"LICENSE",
			"SHA256SUMS",
			"THIRD_PARTY_NOTICES.md",
			"artifact.json",
			"bin/greeter",
		]);
		expect(readFileSync(path.join(deployed, "THIRD_PARTY_NOTICES.md"))).toEqual(
			readFileSync(path.join(repository, "THIRD_PARTY_NOTICES.md")),
		);
		expect(
			JSON.parse(readFileSync(path.join(deployed, "artifact.json"), "utf8")),
		).toMatchObject({ name: "greeter", target: hostTarget, production: true });
		const checked = spawnSync("shasum", ["-a", "256", "-c", "SHA256SUMS"], {
			cwd: deployed,
			encoding: "utf8",
		});
		expect(checked.status, checked.stdout + checked.stderr).toBe(0);
		const run = spawnSync(path.join(deployed, "bin/greeter"), [], {
			cwd: "/",
			env: {},
			encoding: "utf8",
		});
		expect(run.stderr).toBe("");
		expect(run.stdout).toBe("page a.txt job\n");
	});

	test("a build that fails to compile leaves no artifact", () => {
		const root = projectWith({ "main.mjs": "const = 1;\n" });
		expect(buildArtifact(root, "dist/app").status).toBe(1);
		expect(existsSync(path.join(root, "dist"))).toBe(false);
	});
});

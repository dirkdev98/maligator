import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const repositoryRoot = path.resolve(import.meta.dirname, "../..");
// The child resolves its own cwd through symlinks, so the fixture directory has
// to be compared in its real form.
const directory = realpathSync(mkdtempSync(path.join(tmpdir(), "mal-dev-runner-")));

afterAll(() => {
	rmSync(directory, { recursive: true, force: true });
});

describe("maligator run", () => {
	it("runs Node host modules and preserves the source entry without generated C", () => {
		const entrypoint = path.join(directory, "entry.mjs");
		const dependencyDirectory = path.join(directory, "node_modules/example-dependency");
		mkdirSync(dependencyDirectory, { recursive: true });
		writeFileSync(
			path.join(dependencyDirectory, "package.json"),
			`{"type":"module","exports":"./index.mjs"}\n`,
		);
		writeFileSync(
			path.join(dependencyDirectory, "index.mjs"),
			"export const answer = 42;\n",
		);
		writeFileSync(
			entrypoint,
			'import process from "node:process";\n' +
				'import { answer } from "example-dependency";\n' +
				"setTimeout(\n" +
				"	() =>\n" +
				"		console.log(\n" +
				"			JSON.stringify({ answer, cwd: process.cwd(), argv: process.argv.slice(1) }),\n" +
				"		),\n" +
				"	1,\n" +
				");\n",
		);
		writeFileSync(path.join(directory, "maligator.build.mjs"), "export default {};\n");

		const result = spawnSync(
			process.execPath,
			[
				path.join(repositoryRoot, "src/index.ts"),
				"run",
				"entry.mjs",
				"--config",
				"maligator.build.mjs",
				"--",
				"two words",
				"--flag",
			],
			{
				// The project is the cwd a user would run from; the shared cache is
				// deliberately not isolated so this stays a warm smoke measurement.
				cwd: directory,
				env: process.env,
				encoding: "utf-8",
				timeout: 300_000,
			},
		);

		expect(result.status, result.stderr || result.stdout).toBe(0);
		expect(JSON.parse(result.stdout)).toEqual({
			answer: 42,
			cwd: directory,
			argv: [entrypoint, "two words", "--flag"],
		});
		const buildFiles = readdirSync(path.join(directory, ".cache", "mal-build"), {
			recursive: true,
			withFileTypes: true,
		});
		expect(
			buildFiles.filter((file) => file.isFile() && /\.(c|image|wire)$/.test(file.name)),
		).toEqual([]);
	}, 300_000);

	it("runs applications that use the text encoding globals", () => {
		const projectDirectory = path.join(directory, "node-text-encoding");
		mkdirSync(projectDirectory, { recursive: true });
		writeFileSync(
			path.join(projectDirectory, "entry.mjs"),
			'const Encoder = globalThis["TextEncoder"];\n' +
				'const Decoder = globalThis["TextDecoder"];\n' +
				"console.log(JSON.stringify({\n" +
				"\ttypes: [typeof Encoder, typeof Decoder],\n" +
				'\tdecoded: new Decoder().decode(new Encoder().encode("Maligator")),\n' +
				"}));\n",
		);
		writeFileSync(
			path.join(projectDirectory, "maligator.build.mjs"),
			"export default {};\n",
		);

		const result = spawnSync(
			process.execPath,
			[
				path.join(repositoryRoot, "src/index.ts"),
				"run",
				"entry.mjs",
				"--config",
				"maligator.build.mjs",
			],
			{
				cwd: projectDirectory,
				env: process.env,
				encoding: "utf-8",
				timeout: 300_000,
			},
		);

		expect(result.status, result.stderr || result.stdout).toBe(0);
		expect(JSON.parse(result.stdout)).toEqual({
			types: ["function", "function"],
			decoded: "Maligator",
		});
	}, 300_000);
});

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import {
	addDevDependencyCommand,
	detectPackageManager,
	formatCommand,
} from "../src/package-manager.ts";

let root: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "maligator-package-manager-"));
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

function writeFiles(files: Record<string, string>): void {
	for (const [file, contents] of Object.entries(files)) {
		const destination = join(root, file);
		mkdirSync(dirname(destination), { recursive: true });
		writeFileSync(destination, contents);
	}
}

test("requires a package manifest in the project that would change", () => {
	writeFiles({
		"package.json": "{}",
		"pnpm-lock.yaml": "",
		"packages/widget/main.ts": "",
	});
	const project = join(root, "packages/widget");
	expect(detectPackageManager(project, {})).toMatchObject({
		kind: "none",
		reason: "missing-package-json",
		evidence: [join(project, "package.json")],
	});
});

test("names no manager when the manifest is the only evidence", () => {
	writeFiles({ "package.json": "{}", ".git/HEAD": "" });
	expect(
		detectPackageManager(root, { npm_config_user_agent: "pnpm/10.0.0" }),
	).toMatchObject({ kind: "none", reason: "no-manager" });
});

test("uses a hashed packageManager declaration to settle competing lockfiles", () => {
	writeFiles({
		"package.json": '{"packageManager":"pnpm@10.0.0+sha224.012345abcdef"}',
		"package-lock.json": "",
		"pnpm-lock.yaml": "",
	});
	expect(detectPackageManager(root, {})).toMatchObject({
		kind: "found",
		manager: { name: "pnpm" },
		reason: "package-manager-field",
		evidence: [join(root, "package.json")],
	});
});

test.each([
	["package-lock.json", "npm"],
	["npm-shrinkwrap.json", "npm"],
	["pnpm-lock.yaml", "pnpm"],
	["bun.lock", "bun"],
	["bun.lockb", "bun"],
])("uses %s as evidence for %s", (lockfile, name) => {
	writeFiles({ "package.json": "{}", [lockfile]: "" });
	expect(detectPackageManager(root, {})).toMatchObject({
		kind: "found",
		manager: { name },
		reason: "lockfile",
		evidence: [join(root, lockfile)],
	});
});

test("reports all conflicting lockfiles in the nearest directory", () => {
	writeFiles({
		"package.json": '{"packageManager":"pnpm@10.0.0"}',
		"packages/widget/package.json": '{"packageManager":"invalid"}',
		"packages/widget/package-lock.json": "",
		"packages/widget/bun.lock": "",
	});
	const member = join(root, "packages/widget");
	expect(detectPackageManager(member, {})).toEqual({
		kind: "ambiguous",
		evidence: [join(member, "package-lock.json"), join(member, "bun.lock")],
	});
});

test("accepts distinct lockfile formats from the same manager", () => {
	writeFiles({ "package.json": "{}", "bun.lock": "", "bun.lockb": "" });
	expect(detectPackageManager(root, {})).toMatchObject({
		kind: "found",
		manager: { name: "bun" },
		evidence: [join(root, "bun.lock"), join(root, "bun.lockb")],
	});
});

test("reports an explicitly selected unsupported manager", () => {
	writeFiles({
		"package.json": '{"packageManager":"deno@2.1.0"}',
		"package-lock.json": "",
	});
	expect(detectPackageManager(root, {})).toMatchObject({
		kind: "unsupported",
		name: "deno",
		reason: "unknown-package-manager",
	});
});

test("finds a pnpm workspace without a lockfile and keeps the member as the install target", () => {
	writeFiles({
		"package.json": "{}",
		"pnpm-workspace.yaml": "packages:\n  - packages/*\n",
		"packages/widget/package.json": "{}",
	});
	const member = join(root, "packages/widget");
	expect(detectPackageManager(member, {})).toMatchObject({
		kind: "found",
		manager: { name: "pnpm" },
		atWorkspaceRoot: false,
		evidence: [join(root, "pnpm-workspace.yaml")],
	});
	expect(detectPackageManager(root, {})).toMatchObject({ atWorkspaceRoot: true });
});

test("reports a pnpm workspace file that conflicts with another manager's lockfile", () => {
	writeFiles({
		"package.json": "{}",
		"package-lock.json": "",
		"pnpm-workspace.yaml": "packages: []\n",
	});
	expect(detectPackageManager(root, {})).toEqual({
		kind: "ambiguous",
		evidence: [join(root, "package-lock.json"), join(root, "pnpm-workspace.yaml")],
	});
});

test("uses the pnpm workspace root flag only when a pnpm workspace file exists", () => {
	writeFiles({
		"package.json": '{"packageManager":"pnpm@10.0.0","workspaces":["packages/*"]}',
	});
	expect(detectPackageManager(root, {})).toMatchObject({
		kind: "found",
		manager: { name: "pnpm" },
		atWorkspaceRoot: false,
	});
});

test("stops the evidence search at an inner workspace boundary", () => {
	writeFiles({
		"package.json": '{"packageManager":"bun@1.2.0"}',
		"inside/package.json": '{"workspaces":{"packages":["packages/*"]}}',
		"inside/packages/widget/package.json": "{}",
	});
	expect(detectPackageManager(join(root, "inside/packages/widget"), {})).toMatchObject({
		kind: "none",
		reason: "no-manager",
	});
});

test("stops at a repository whose .git marker points to another directory", () => {
	writeFiles({
		"pnpm-lock.yaml": "",
		"inside/.git": "gitdir: ../elsewhere",
		"inside/packages/widget/package.json": "{}",
	});
	expect(detectPackageManager(join(root, "inside/packages/widget"), {})).toMatchObject({
		kind: "none",
		reason: "no-manager",
	});
});

test("uses the Yarn Classic lockfile header and recognizes its workspace root", () => {
	writeFiles({
		"package.json": '{"private":true,"workspaces":["packages/*"]}',
		"yarn.lock":
			"# THIS IS AN AUTOGENERATED FILE. DO NOT EDIT THIS FILE DIRECTLY.\n# yarn lockfile v1\n",
		".yarnrc.yml": "nodeLinker: pnp\n",
	});
	expect(detectPackageManager(root, {})).toMatchObject({
		kind: "found",
		manager: { name: "yarn", generation: "classic" },
		atWorkspaceRoot: true,
	});
});

test("uses the declared Yarn release ahead of a stale classic lockfile header", () => {
	writeFiles({
		"package.json": '{"packageManager":"yarn@4.1.0"}',
		"yarn.lock": "# yarn lockfile v1\n",
		".yarnrc.yml": 'nodeLinker: "node-modules" # installs on disk\n',
	});
	expect(detectPackageManager(root, {})).toMatchObject({
		kind: "found",
		manager: { name: "yarn", generation: "modern" },
	});
});

test("finds an inherited Yarn config when a member declares Yarn itself", () => {
	writeFiles({
		"package.json": '{"workspaces":["packages/*"]}',
		".yarnrc.yml": "nodeLinker: 'pnpm'\n",
		"packages/widget/package.json": '{"packageManager":"yarn@4.1.0"}',
	});
	expect(detectPackageManager(join(root, "packages/widget"), {})).toMatchObject({
		kind: "found",
		manager: { name: "yarn", generation: "modern" },
		atWorkspaceRoot: false,
	});
});

test("uses a Yarn config to identify a modern empty lockfile", () => {
	writeFiles({
		"package.json": "{}",
		"yarn.lock": "",
		".yarnrc.yml": "nodeLinker: node-modules\n",
	});
	expect(detectPackageManager(root, {})).toMatchObject({
		kind: "found",
		manager: { name: "yarn", generation: "modern" },
	});
});

test("reports modern Yarn's default Plug'n'Play linker", () => {
	writeFiles({
		"package.json": "{}",
		"yarn.lock": "# generated\n\n__metadata:\n  version: 8\n",
	});
	expect(detectPackageManager(root, {})).toMatchObject({
		kind: "unsupported",
		name: "yarn",
		reason: "plug-n-play",
		evidence: [join(root, "yarn.lock")],
	});
});

test("reports an existing Plug'n'Play loader even when Yarn is configured for node_modules", () => {
	writeFiles({
		"package.json": '{"packageManager":"yarn@4.1.0"}',
		".yarnrc.yml": "nodeLinker: node-modules\n",
		".pnp.cjs": "",
	});
	expect(detectPackageManager(root, {})).toMatchObject({
		kind: "unsupported",
		name: "yarn",
		reason: "plug-n-play",
		evidence: [join(root, "package.json"), join(root, ".pnp.cjs")],
	});
});

test("reports the Yarn Classic Plug'n'Play loader", () => {
	writeFiles({
		"package.json": "{}",
		"yarn.lock": "# yarn lockfile v1\n",
		".pnp.js": "",
	});
	expect(detectPackageManager(root, {})).toMatchObject({
		kind: "unsupported",
		reason: "plug-n-play",
		evidence: [join(root, "yarn.lock"), join(root, ".pnp.js")],
	});
});

test("reports Yarn Classic Plug'n'Play before its workspace loader is generated", () => {
	writeFiles({
		"package.json":
			'{"packageManager":"yarn@1.22.22","private":true,"workspaces":["packages/*"],"installConfig":{"pnp":true}}',
		"packages/widget/package.json": "{}",
	});
	expect(detectPackageManager(join(root, "packages/widget"), {})).toMatchObject({
		kind: "unsupported",
		reason: "plug-n-play",
		evidence: [join(root, "package.json")],
	});
});

test("reports when a declared Yarn 2 cannot skip lifecycle scripts during add", () => {
	writeFiles({
		"package.json": '{"packageManager":"yarn@2.4.3"}',
		".yarnrc.yml": "nodeLinker: node-modules\n",
	});
	expect(detectPackageManager(root, {})).toMatchObject({
		kind: "unsupported",
		name: "yarn",
		reason: "yarn-2-scripts",
		evidence: [join(root, "package.json")],
	});
});

test("applies Yarn's environment override ahead of the linker file", () => {
	writeFiles({
		"package.json": '{"packageManager":"yarn@4.1.0"}',
		".yarnrc.yml": "nodeLinker: node-modules\n",
	});
	expect(detectPackageManager(root, { YARN_NODE_LINKER: "pnp" })).toMatchObject({
		kind: "unsupported",
		reason: "plug-n-play",
	});
});

test.each([
	[
		{ name: "npm" } as const,
		["install", "--save-dev", "--save-exact", "--ignore-scripts", "--include=dev"],
	],
	[
		{ name: "pnpm" } as const,
		["add", "--save-dev", "--save-exact", "--ignore-scripts", "-w"],
	],
	[
		{ name: "yarn", generation: "classic" } as const,
		["add", "--dev", "--exact", "--ignore-scripts", "-W"],
	],
	[
		{ name: "yarn", generation: "modern" } as const,
		["add", "--dev", "--exact", "--mode=skip-build"],
	],
	[{ name: "bun" } as const, ["add", "--dev", "--exact", "--ignore-scripts"]],
])(
	"returns a script-free exact dev install with %j at a workspace root",
	(manager, args) => {
		const spec = "@example/widgets@1.2.3";
		expect(addDevDependencyCommand(manager, spec, { atWorkspaceRoot: true })).toEqual({
			command: manager.name,
			args: [...args, spec],
		});
	},
);

test.each([
	[{ name: "pnpm" } as const, "-w"],
	[{ name: "yarn", generation: "classic" } as const, "-W"],
])("allows %j to add to a workspace member", (manager, rootFlag) => {
	const result = addDevDependencyCommand(manager, "@example/widgets@1.2.3", {
		atWorkspaceRoot: false,
	});
	expect(result.args).not.toContain(rootFlag);
});

test("formats a pasteable command with quoted shell metacharacters and empty arguments", () => {
	const args = ["@example/widgets@1.2.3", "a b'c$(printf changed)", ""];
	const command = formatCommand({
		command: process.execPath,
		args: ["-e", "console.log(JSON.stringify(process.argv.slice(1)))", "--", ...args],
	});
	expect(
		JSON.parse(execFileSync("/bin/sh", ["-c", command], { cwd: root, encoding: "utf8" })),
	).toEqual(args);
});

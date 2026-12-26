import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { bindingCompiler } from "../src/ffi/compiler.ts";
import { PINNED_ZIG_VERSION, pinnedZigDownload } from "../src/toolchain-fetch.ts";
import { writeExecutableFixture } from "./helpers/executable-fixture.ts";

const linux = "aarch64-unknown-linux-gnu";
const macos = "aarch64-apple-darwin";
let root: string;

beforeEach(() => {
	root = mkdtempSync(path.join(os.tmpdir(), "mal-ffi-compiler-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** A tool that logs each start before it answers. */
function tool(name: string, script: string) {
	const file = path.join(root, name);
	const log = `${file}.log`;
	writeFileSync(log, "");
	writeExecutableFixture(file, `#!/bin/sh\necho start >> '${log}'\n${script}\n`);
	return { file, starts: () => readFileSync(log, "utf8").split("\n").length - 1 };
}

test("a Linux program's C libraries need Zig, which a command downloads", () => {
	expect(() => bindingCompiler(linux, { MALIGATOR_CACHE_DIR: root })).toThrow(
		`compile with Zig ${PINNED_ZIG_VERSION}; run 'maligator ffi setup' to download it`,
	);
});

test("the downloaded Zig is used without starting it", () => {
	const zig = pinnedZigDownload(process.platform, process.arch, path.join(root, "v1"))!;
	mkdirSync(zig.directory, { recursive: true });
	writeFileSync(zig.executable, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
	const { tool: found, platform } = bindingCompiler(linux, { MALIGATOR_CACHE_DIR: root });
	expect(found.path).toBe(zig.executable);
	expect(platform).toBe("linux");
});

test("ZIG is asked for its version once, and again when it changes", () => {
	const zig = tool("zig", `echo ${PINNED_ZIG_VERSION}`);
	const environment = { MALIGATOR_CACHE_DIR: root, ZIG: zig.file };
	bindingCompiler(linux, environment);
	bindingCompiler(linux, environment);
	expect(zig.starts()).toBe(1);
	tool("zig", "echo 0.1.0");
	expect(() => bindingCompiler(linux, environment)).toThrow(
		"ZIG names version 0.1.0; unset ZIG and run 'maligator ffi setup'",
	);
});

test.runIf(process.platform === "darwin")(
	"a Mac without developer tools says what to install and starts no compiler",
	() => {
		const compiler = tool("clang", "echo clang version 21.0.0");
		expect(() =>
			bindingCompiler(macos, {
				MALIGATOR_CACHE_DIR: root,
				DEVELOPER_DIR: root,
				CC: compiler.file,
			}),
		).toThrow("xcode-select --install");
		expect(compiler.starts()).toBe(0);
	},
);

test.runIf(process.platform === "darwin")(
	"a Mac's compiler is asked for its version once, and again when it changes",
	() => {
		const compiler = tool("clang", "echo clang version 21.0.0");
		const environment = { ...process.env, MALIGATOR_CACHE_DIR: root, CC: compiler.file };
		const first = bindingCompiler(macos, environment);
		expect(bindingCompiler(macos, environment)).toEqual(first);
		expect(compiler.starts()).toBe(1);
		tool("clang", "echo clang version 22.0.0");
		expect(bindingCompiler(macos, environment).tool.version).toBe("clang version 22.0.0");
	},
);

test.runIf(process.platform === "darwin")(
	"a compiler other than Clang is refused",
	() => {
		const compiler = tool("gcc", "echo gcc 15.1.0");
		expect(() =>
			bindingCompiler(macos, {
				...process.env,
				MALIGATOR_CACHE_DIR: root,
				CC: compiler.file,
			}),
		).toThrow(`CC names ${compiler.file}; set CC to a Clang compiler`);
	},
);

test.runIf(process.platform !== "darwin")(
	"a macOS program's C libraries compile on a Mac",
	() => {
		expect(() => bindingCompiler(macos, { MALIGATOR_CACHE_DIR: root })).toThrow(
			"build this target on a Mac",
		);
	},
);

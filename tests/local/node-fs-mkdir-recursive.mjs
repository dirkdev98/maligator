import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const root = fs.realpathSync(
	fs.mkdtempSync(path.join(os.tmpdir(), "mal-mkdir-recursive-")),
);
const at = (...parts) => path.join(root, ...parts);
const shown = (value) =>
	typeof value === "string" && path.isAbsolute(value)
		? path.relative(root, value) || "."
		: String(value);

function report(label, action) {
	try {
		console.log(label, shown(action()));
	} catch (error) {
		console.log(label, error.code, error.syscall, shown(error.path));
	}
}

try {
	fs.writeFileSync(at("file"), "");
	fs.mkdirSync(at("a", "b"), { recursive: true });
	report("one level", () => fs.mkdirSync(at("one"), { recursive: true }));
	report("below existing", () =>
		fs.mkdirSync(at("a", "b", "c", "d"), { recursive: true }),
	);
	report("trailing slash", () => fs.mkdirSync(`${at("t", "u")}/`, { recursive: true }));
	report("doubled slash", () => fs.mkdirSync(`${at("v")}//w`, { recursive: true }));
	report("relative", () => {
		const cwd = process.cwd();
		process.chdir(root);
		try {
			return fs.mkdirSync(path.join("rel", "inner"), { recursive: true });
		} finally {
			process.chdir(cwd);
		}
	});
	report("existing file", () => fs.mkdirSync(at("file"), { recursive: true }));
	report("below a file", () => fs.mkdirSync(at("file", "x", "y"), { recursive: true }));
	for (const directory of ["one", "a/b/c/d", "t/u", "v/w", "rel/inner"])
		console.log(directory, fs.statSync(at(directory)).isDirectory());
} finally {
	fs.rmSync(root, { recursive: true, force: true });
}

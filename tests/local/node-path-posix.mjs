import path from "node:path";
import * as canonical from "node:path/posix";
import posix, { join, normalize, resolve, parse, relative } from "path/posix";
const results = [
	[
		"identity",
		path.posix === posix,
		canonical.default === posix,
		canonical.join === join,
		path.posix.join === join,
	],
	[
		"values",
		join("a", "..", "b"),
		normalize("/a//b/../"),
		resolve("/a", "../b"),
		parse("/a/file.ext"),
		relative("/a/b", "/a/c"),
	],
];
const first = parse("");
const second = parse("");
first.name = "leaf";
first.ext = ".txt";
results.push([
	"independent",
	posix.format(first),
	posix.format(second),
	Object.keys(first),
]);
Object.defineProperty(first, "dir", {
	get() {
		this.base = "from-getter";
		return "branch";
	},
});
results.push(["redefined", posix.format(first)]);
delete second.base;
Object.setPrototypeOf(second, { base: "from-prototype" });
results.push(["inherited", posix.format(second)]);
Object.defineProperty(path, "posix", {
	get() {
		throw new Error("read");
	},
});
results.push([
	"cached",
	process.getBuiltinModule("path/posix") === posix,
	process.getBuiltinModule("node:path/posix") === posix,
]);
console.log(JSON.stringify(results));

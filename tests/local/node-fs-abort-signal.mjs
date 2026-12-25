import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";

const root = fs.mkdtempSync(path.join(tmpdir(), "mal-fs-abort-"));
const file = path.join(root, "file.txt");
const absent = path.join(root, "absent.txt");
const reason = new RangeError("stop");
fs.writeFileSync(file, "old");
const handle = await fsp.open(file, "r+");

const describe = (error) =>
	[error.name, error.code, error.message, error.cause === reason].join(" | ");
const outcome = (promise) => promise.then((value) => `resolved ${value}`, describe);
const callback = (start) =>
	new Promise((resolve, reject) =>
		start((error, value) => (error ? reject(error) : resolve(value))),
	);
const operations = {
	"promises.readFile": (options) => fsp.readFile(file, { encoding: "utf8", ...options }),
	"promises.readFile of a missing file": (options) => fsp.readFile(absent, options),
	"promises.readFile of a FileHandle": (options) => fsp.readFile(handle, options),
	"FileHandle.readFile": (options) => handle.readFile(options),
	"promises.writeFile": (options) => fsp.writeFile(file, "new", options),
	"promises.writeFile of a new file": (options) => fsp.writeFile(absent, "new", options),
	"promises.appendFile": (options) => fsp.appendFile(file, "new", options),
	"FileHandle.writeFile": (options) => handle.writeFile("new", options),
	readFile: (options) => callback((done) => fs.readFile(file, options, done)),
	writeFile: (options) => callback((done) => fs.writeFile(file, "new", options, done)),
	appendFile: (options) => callback((done) => fs.appendFile(file, "new", options, done)),
};
try {
	const mode = process.argv[2] ?? process.env.FS_ABORT_CASE;
	if (mode === "aborted") {
		const signal = AbortSignal.abort(reason);
		for (const [name, start] of Object.entries(operations)) {
			console.log(name, await outcome(start({ signal })));
			console.log(fs.readFileSync(file, "utf8"), fs.existsSync(absent));
		}
	} else if (mode === "during") {
		for (const [name, start] of Object.entries(operations)) {
			if (name.includes("missing") || name.includes("Handle")) continue;
			const controller = new AbortController();
			const result = outcome(start({ signal: controller.signal }));
			controller.abort(reason);
			console.log(name, await result);
		}
	} else if (mode === "live") {
		const { signal } = new AbortController();
		console.log(await outcome(operations["promises.writeFile"]({ signal })));
		console.log(await outcome(operations["promises.readFile"]({ signal })));
	} else if (mode === "invalid") {
		for (const signal of [null, {}, "abort", 1])
			for (const [name, start] of Object.entries(operations))
				console.log(name, await outcome((async () => start({ signal }))()));
	}
} finally {
	await handle.close();
	fs.rmSync(root, { recursive: true, force: true });
}

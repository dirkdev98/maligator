import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { watch } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";

const dir = mkdtempSync(path.join(tmpdir(), "mal-fs-promises-watch-"));
const controller = new AbortController();
const deadline = setTimeout(() => controller.abort(), 10_000);
let renamed = false;
// Repeat the expected rename so losing the first event cannot strand the iterator.
const timer = setInterval(() => {
	const replacement = path.join(dir, "next.txt");
	writeFileSync(replacement, "x");
	renameSync(replacement, path.join(dir, "f0.txt"));
}, 50);
try {
	const iterator = watch(dir, { signal: controller.signal });
	for await (const event of iterator) {
		if (event.eventType === "rename" && event.filename === "f0.txt") {
			renamed = true;
			console.log("promises event", event.eventType, event.filename);
			controller.abort();
		}
	}
} catch (error) {
	if (error.code !== "ABORT_ERR") throw error;
	console.log("promises abort", error.name, error.code);
} finally {
	clearTimeout(deadline);
	clearInterval(timer);
	rmSync(dir, { recursive: true, force: true });
}
const aborted = mkdtempSync(path.join(tmpdir(), "mal-fs-promises-watch-"));
const hang = setTimeout(() => {
	throw new Error("promises.watch ignored an aborted signal");
}, 10_000);
try {
	for await (const _ of watch(aborted, { signal: AbortSignal.abort() }));
} catch (error) {
	console.log("promises already aborted", error.name, error.code, JSON.stringify(error));
} finally {
	clearTimeout(hang);
	rmSync(aborted, { recursive: true, force: true });
}
for (const options of [
	{ encoding: "bogus" },
	{ encoding: 5 },
	{ encoding: "buffer" },
	{ encoding: "hex" },
	{ encoding: "" },
	"utf8",
]) {
	const stop = new AbortController();
	try {
		const iterator = watch(
			tmpdir(),
			typeof options === "string" ? options : { ...options, signal: stop.signal },
		);
		const next = iterator.next();
		stop.abort();
		await next;
	} catch (error) {
		console.log(
			"promises encoding",
			JSON.stringify(options),
			error.code === "ABORT_ERR" ? "watches" : error.message,
		);
	}
}
const missing = path.join(tmpdir(), "mal-never-there");
for (const [label, ...input] of [
	["a missing file", missing],
	["a number", 5],
	["a bad option", tmpdir(), { persistent: 1 }],
]) {
	const iterator = watch(...input);
	console.log(
		"promises first next of",
		label,
		await iterator.next().catch((error) => `${error.name} ${error.code}`),
	);
}
const unused = watch(missing);
console.log("promises unused", await unused.return(), await unused.next());
if (!renamed) throw new Error("Timed out waiting for a promises.watch notification");

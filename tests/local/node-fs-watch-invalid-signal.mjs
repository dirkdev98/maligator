import { mkdtempSync, rmSync, watch } from "node:fs";
import { watch as watchPromise } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const root = mkdtempSync(path.join(tmpdir(), "mal-watch-signal-"));
const starts = {
	watch: (signal) => watch(root, { signal }),
	"promises.watch": (signal) =>
		watchPromise(root, { signal })[Symbol.asyncIterator]().next(),
};
// The last one passes for a signal until a listener is added to it.
const signals = {
	object: {},
	string: "abort",
	number: 1,
	listenerless: { aborted: false },
};
for (const [name, start] of Object.entries(starts))
	for (const [kind, signal] of Object.entries(signals))
		try {
			await start(signal);
			console.log(name, kind, "started");
		} catch (error) {
			console.log(name, kind, error.name, error.code);
		}
rmSync(root, { recursive: true });

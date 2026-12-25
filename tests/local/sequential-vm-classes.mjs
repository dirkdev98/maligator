import { mkdtempSync, rmSync, unwatchFile, watch, watchFile } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

globalThis.__mal_collect_garbage();
const message = new MessageEvent("message", { data: 42 });
console.log(message instanceof MessageEvent, message instanceof Event, message.data);

const directory = mkdtempSync(join(tmpdir(), "mal-sequential-vm-"));
try {
	const watcher = watch(directory);
	console.log(typeof watcher.on);
	watcher.close();
	const missing = join(directory, "missing");
	console.log(typeof watchFile(missing, () => {}).on);
	unwatchFile(missing);
} finally {
	rmSync(directory, { recursive: true, force: true });
}

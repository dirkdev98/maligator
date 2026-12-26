import { mkdirSync, rmdirSync, watch } from "node:fs";
import { dirname } from "node:path";

const subtree = process.env.MAL_TEST_WATCH_READ_ERROR;
const root = dirname(subtree);
mkdirSync(subtree);
try {
	watch(root, { recursive: true }).close();
	console.log("started without reporting an error");
} catch (error) {
	console.log("startup", error.code);
}
rmdirSync(subtree);

const watcher = watch(root, { recursive: true });
watcher.on("error", (error) => console.log("new subtree", error.code));
mkdirSync(subtree);

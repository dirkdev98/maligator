import { createPool, createWorkerUrl } from "maligator:workers";

const [root, artifact] = process.argv.slice(2);
const pool = createPool(
	createWorkerUrl("./pool-exit-cleanup-worker.mjs", import.meta.url),
	{ size: 2 },
);
await Promise.all([
	pool.run("hold", [root, artifact]),
	pool.run("hold", [root, artifact]),
]);
await pool.close();
console.log(process.pid);

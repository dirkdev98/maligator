import { resolveObjectURL } from "node:buffer";
import { Worker } from "node:worker_threads";

function errorName(fn) {
	try {
		fn();
	} catch (error) {
		return error.name;
	}
}

async function body(input, init) {
	try {
		return await (await fetch(input, init)).text();
	} catch (error) {
		return error.name;
	}
}

console.log(
	Object.keys(URL).includes("createObjectURL"),
	Object.keys(URL).includes("revokeObjectURL"),
);
const file = new File(["abc"], "sample.txt", { type: "text/plain" });
const id = URL.createObjectURL(file);
const other = URL.createObjectURL(file);
const resolved = resolveObjectURL(id);
console.log(
	/^blob:nodedata:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
		id,
	),
	id !== other,
	resolved !== resolveObjectURL(id),
	resolved instanceof Blob,
	resolved instanceof File,
	resolved.type,
	await resolved.text(),
	errorName(() => URL.createObjectURL({})),
);
const response = await fetch(id + "#fragment");
console.log(
	response.type,
	response.url === id,
	response.status,
	response.statusText,
	response.headers.get("content-type"),
	response.headers.get("content-length"),
	errorName(() => response.headers.set("x-extra", "yes")),
	await response.text(),
);
for (const range of ["bytes = 1 - 90", "bytes=-2", "bytes=-0", "bytes=-4"]) {
	const partial = await fetch(id, { headers: { range } });
	console.log(
		partial.status,
		partial.statusText,
		partial.headers.get("content-range"),
		partial.headers.get("content-length"),
		await partial.text(),
	);
}
console.log(
	await body(id, { headers: { range: "bytes=3-" } }),
	await body(id, { headers: { range: "bytes=1-2,0-1" } }),
	await body(id, { method: "HEAD" }),
);
const request = new Request(id);
const started = fetch(id);
URL.revokeObjectURL(id);
URL.revokeObjectURL(id);
URL.revokeObjectURL("unknown");
console.log(
	resolveObjectURL(id),
	await body(id),
	await body(other),
	await (await started).text(),
);
// Node looks the URL up again at fetch time. File API keeps the Blob in the Request's URL record.
const retained = process.argv.includes("--node-oracle") ? "TypeError" : "abc";
for (const held of [request, request.clone()]) {
	const actual = await body(held);
	if (actual !== retained)
		throw new Error(`revoked Request returned ${actual}, expected ${retained}`);
}
const worker = new Worker(new URL("./blob-object-url-worker.mjs", import.meta.url), {
	workerData: other,
});
console.log(
	await new Promise((resolve) => worker.once("message", resolve)),
	await body(other),
);
URL.revokeObjectURL(other);

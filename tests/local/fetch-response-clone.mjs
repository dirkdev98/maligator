function errorName(fn) {
	try {
		fn();
	} catch (error) {
		return error.name;
	}
}

const original = new Response("abc", {
	status: 201,
	statusText: "Created",
	headers: { "x-id": "old" },
});
const clone = original.clone();
clone.headers.set("x-id", "new");
console.log(
	clone.status,
	clone.statusText,
	original.headers.get("x-id"),
	clone.headers.get("x-id"),
);
console.log(
	await clone.text(),
	original.bodyUsed,
	await original.text(),
	errorName(() => original.clone()),
);

const exposed = new Response("bytes");
const old = exposed.body;
const reader = old.getReader();
console.log(errorName(() => exposed.clone()));
reader.releaseLock();
const other = exposed.clone();
console.log(old.locked, old === exposed.body, await exposed.text(), await other.text());

const streamed = new Response(
	new ReadableStream({
		start(controller) {
			controller.enqueue(Uint8Array.of(7, 9));
			controller.close();
		},
	}),
);
const branch = streamed.clone();
const chunk = (await streamed.body.getReader().read()).value;
chunk[0] = 4;
console.log(chunk.join(), (await branch.bytes()).join());

const failed = Response.error().clone();
console.log(
	failed.type,
	failed.status,
	failed.body,
	errorName(() => failed.headers.set("x", "y")),
);
console.log(errorName(() => Response.prototype.clone.call({})));

const canceled = new Response("retained");
const remaining = canceled.clone();
let settled = false;
const cancel = canceled.body.cancel().then(() => {
	settled = true;
});
await Promise.resolve();
console.log(settled, await remaining.text());
await cancel;
console.log(settled);

// A tee and a Request body proxy read their source with read requests, which never
// build a {value, done} result. With Object.prototype.then hooked, only the reads this
// program makes itself may look `then` up.
const lookups = [];
let counting = false;
Object.defineProperty(Object.prototype, "then", {
	configurable: true,
	get() {
		if (counting) lookups.push("done" in this ? `read result ${this.done}` : "other");
		return undefined;
	},
});

function source(chunks, { bytes = false, error } = {}) {
	return new ReadableStream({
		type: bytes ? "bytes" : undefined,
		start(controller) {
			for (const chunk of chunks) controller.enqueue(chunk);
			if (error) controller.error(error);
			else controller.close();
		},
	});
}

// A byte source that answers each pull a turn later, through its BYOB request when one
// is pending, so a tee's read-into request waits for the source.
function pulled(chunks) {
	let index = 0;
	return new ReadableStream({
		type: "bytes",
		async pull(controller) {
			await null;
			const request = controller.byobRequest;
			if (index === chunks.length) {
				controller.close();
				request?.respond(0);
				return;
			}
			const chunk = chunks[index++];
			if (request === null) {
				controller.enqueue(chunk);
				return;
			}
			request.view.set(chunk);
			request.respond(chunk.byteLength);
		},
	});
}

async function drainInto(stream, size) {
	const reader = stream.getReader({ mode: "byob" });
	const out = [];
	for (;;) {
		const { done, value } = await reader.read(new Uint8Array(size));
		if (done) return out;
		out.push([...value]);
	}
}

async function drain(stream) {
	const reader = stream.getReader();
	const out = [];
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) return out;
			out.push(value instanceof Uint8Array ? [...value] : value);
		}
	} catch (error) {
		out.push(`error ${error.message}`);
		return out;
	}
}

async function observe(label, run) {
	counting = true;
	const result = await run();
	counting = false;
	const reads = lookups.splice(0).filter((lookup) => lookup !== "other");
	console.log(label, JSON.stringify(result), reads);
}

await observe("tee", async () => {
	const [first, second] = source(["x", "y"]).tee();
	return [await drain(first), await drain(second)];
});
await observe("byte tee", async () => {
	const [first, second] = source([new Uint8Array([1, 2]), new Uint8Array([3])], {
		bytes: true,
	}).tee();
	return [await drain(first), await drain(second)];
});
await observe("byte tee BYOB branch", async () => {
	const [first, second] = source([new Uint8Array([1, 2, 3]), new Uint8Array([4])], {
		bytes: true,
	}).tee();
	return [await drainInto(first, 2), await drain(second)];
});
await observe("byte tee BYOB branch of a pulled source", async () => {
	const [first, second] = pulled([new Uint8Array([5, 6]), new Uint8Array([7])]).tee();
	return Promise.all([drainInto(first, 4), drainInto(second, 1)]);
});
await observe("byte tee BYOB branch after the other is canceled", async () => {
	const [first, second] = pulled([new Uint8Array([8, 9])]).tee();
	const canceled = second.cancel("not needed");
	const result = await drainInto(first, 4);
	await canceled;
	return result;
});
await observe("errored tee", async () => {
	const [first, second] = source(["x"], { error: new Error("source failed") }).tee();
	return [await drain(first), await drain(second)];
});
await observe("canceled tee branch", async () => {
	const [first, second] = source(["x", "y"]).tee();
	const canceled = first.cancel("not needed");
	const result = await drain(second);
	await canceled;
	return result;
});
await observe("request body proxy", async () => {
	const request = new Request("https://example.test/upload", {
		method: "POST",
		body: source([new Uint8Array([4, 5]), new Uint8Array([6])]),
		duplex: "half",
	});
	return drain(new Request(request).body);
});
await observe("response clone", async () => {
	const response = new Response(source([new Uint8Array([7, 8])]));
	const clone = response.clone();
	return [await drain(response.body), await drain(clone.body)];
});

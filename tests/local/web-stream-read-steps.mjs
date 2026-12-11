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

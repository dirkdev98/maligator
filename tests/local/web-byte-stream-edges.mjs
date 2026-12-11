// Byte stream BYOB request cases around release, respond, close and cancel that the
// upstream Streams WPT files leave out. Node produces the expected output.
function describe(value) {
	if (!ArrayBuffer.isView(value)) return value;
	const bytes = [...new Uint8Array(value.buffer, value.byteOffset, value.byteLength)];
	return `${value.constructor.name}(${value.byteOffset},${value.byteLength})[${bytes}]`;
}
const log = (label, ...values) =>
	console.log(
		label,
		JSON.stringify(values, (key, value) => describe(value)),
	);
const result = ({ done, value }) => ({ done, value });

function byteStream(source = {}) {
	let controller;
	const stream = new ReadableStream({
		type: "bytes",
		start(c) {
			controller = c;
		},
		...source,
	});
	return { stream, controller: () => controller };
}

async function releasedBYOBRead() {
	const { stream, controller } = byteStream();
	const reader = stream.getReader({ mode: "byob" });
	reader.read(new Uint8Array(4)).catch(() => {});
	reader.releaseLock();
	const request = controller().byobRequest;
	const next = stream.getReader({ mode: "byob" });
	const read = next.read(new Uint8Array(2));
	request.view.set([9, 8, 7]);
	request.respond(3);
	log("next reader", result(await read), result(await next.read(new Uint8Array(4))));
}

async function releasedThenQueued() {
	const { stream, controller } = byteStream();
	const reader = stream.getReader({ mode: "byob" });
	reader.read(new Uint8Array(4)).catch(() => {});
	reader.releaseLock();
	const request = controller().byobRequest;
	const next = stream.getReader();
	request.view[0] = 5;
	request.respond(1);
	log("default reader after release", result(await next.read()));
}

async function releasedThenErrored() {
	const { stream, controller } = byteStream();
	const reader = stream.getReader({ mode: "byob" });
	reader.read(new Uint8Array(4)).catch(() => {});
	reader.releaseLock();
	controller().error(new Error("source failed"));
	log("errored after release", controller().byobRequest);
}

async function respondCounts() {
	const { stream, controller } = byteStream();
	const reader = stream.getReader({ mode: "byob" });
	const pending = reader.read(new Uint8Array(4));
	const request = controller().byobRequest;
	const outcomes = [];
	for (const count of [0, 5]) {
		try {
			request.respond(count);
			outcomes.push("ok");
		} catch (error) {
			outcomes.push(`${error.name} detached ${request.view.buffer.detached}`);
		}
	}
	request.view[0] = 3;
	request.respond(1);
	log("respond while readable", outcomes, result(await pending));
}

async function respondAfterClose() {
	const { stream, controller } = byteStream();
	const reader = stream.getReader({ mode: "byob" });
	const pending = reader.read(new Uint8Array(3));
	controller().close();
	const request = controller().byobRequest;
	let refused;
	try {
		request.respond(1);
	} catch (error) {
		refused = error.name;
	}
	request.respond(0);
	log("respond after close", request.view, refused, result(await pending));
}

async function releasedThenCanceled() {
	let reason;
	const { stream, controller } = byteStream({
		cancel(value) {
			reason = value;
		},
	});
	const reader = stream.getReader({ mode: "byob" });
	reader.read(new Uint8Array(4)).catch(() => {});
	reader.releaseLock();
	await stream.cancel("not needed");
	log("canceled after release", controller().byobRequest, reason);
}

for (const scenario of [
	releasedBYOBRead,
	releasedThenQueued,
	releasedThenErrored,
	respondCounts,
	respondAfterClose,
	releasedThenCanceled,
]) {
	try {
		await scenario();
	} catch (error) {
		console.log(scenario.name, "threw", error.name, error.message);
	}
}

import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createConnection } from "node:net";
for (const [requestSize, responseSize, delayed, keepOpen, socketHalfOpen = true] of [
	[128, 2, false],
	[4096, 2, false],
	[8192, 2, false, false, false],
	[4096, 512 * 1024, false],
	[128, 2, true],
	[4096, 2, true],
	[128, 2, true, true],
]) {
	const body = "x".repeat(responseSize);
	let peerEnded = false;
	let checkDelayed;
	const delayedChecked = new Promise((resolve) => {
		checkDelayed = resolve;
	});
	const server = createServer((request, response) => {
		assert.equal(request.socket.allowHalfOpen, socketHalfOpen);
		if (delayed)
			request.socket.on("end", () => {
				peerEnded = true;
				assert.equal(request.socket.readable, false);
				assert.equal(request.socket.writable, Boolean(keepOpen));
				if (keepOpen) response.end(body);
			});
		if (delayed)
			response.on("close", () => {
				assert.equal(response.destroyed, true);
				assert.equal(peerEnded, true);
				checkDelayed();
			});
		else response.end(body);
	});
	assert.equal(server.allowHalfOpen, true);
	assert.equal(server.httpAllowHalfOpen, false);
	if (keepOpen) server.httpAllowHalfOpen = true;
	server.allowHalfOpen = socketHalfOpen;
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	try {
		const received = await new Promise((resolve, reject) => {
			const socket = createConnection(server.address().port, "127.0.0.1");
			let text = "";
			socket.on("data", (chunk) => {
				text += chunk.toString();
			});
			socket.once("error", reject);
			socket.once("close", () => resolve(text));
			const prefix = "GET / HTTP/1.1\r\nHost: example.test\r\nX-Padding: ";
			const suffix = "\r\nConnection: close\r\n\r\n";
			const wire =
				prefix + "a".repeat(requestSize - prefix.length - suffix.length) + suffix;
			assert.equal(wire.length, requestSize);
			socket.end(wire);
		});
		if (delayed) await delayedChecked;
		if (delayed && !keepOpen) assert.equal(received, "");
		else {
			const bodyStart = received.indexOf("\r\n\r\n");
			assert.ok(bodyStart >= 0);
			assert.equal(received.slice(bodyStart + 4), body);
		}
	} finally {
		await new Promise((resolve) => server.close(resolve));
	}
}
console.log("HTTP HALF CLOSE PASS");

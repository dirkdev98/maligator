export const CHUNK_BYTES = 64 * 1024;
const PATTERN_COUNT = 16;

function marker(index) {
	return (index % PATTERN_COUNT) + 1;
}

export function streamPatterns() {
	return Array.from({ length: PATTERN_COUNT }, (_, index) => {
		return new Uint8Array(CHUNK_BYTES).fill(marker(index));
	});
}

export function makeSource(patterns, count, byob) {
	let sent = 0;
	if (!byob) {
		return new ReadableStream({
			pull(controller) {
				controller.enqueue(patterns[sent++ % PATTERN_COUNT]);
				if (sent === count) controller.close();
			},
		});
	}
	const bytes = new ReadableStream({
		type: "bytes",
		pull(controller) {
			const request = controller.byobRequest;
			request.view.set(patterns[sent++ % PATTERN_COUNT]);
			request.respond(CHUNK_BYTES);
			if (sent === count) controller.close();
		},
	});
	const reader = bytes.getReader({ mode: "byob" });
	// The receiving end of a transferred ReadableStream is a default stream.
	return new ReadableStream({
		async pull(controller) {
			const { done, value } = await reader.read(new Uint8Array(CHUNK_BYTES));
			if (done) controller.close();
			else controller.enqueue(value);
		},
		cancel(reason) {
			return reader.cancel(reason);
		},
	});
}

export async function consumeStream(stream, count) {
	let received = 0;
	let checksum = 0;
	await stream.pipeTo(
		new WritableStream({
			write(chunk) {
				const expected = marker(received);
				if (
					chunk.byteLength !== CHUNK_BYTES ||
					chunk[0] !== expected ||
					chunk[CHUNK_BYTES / 2] !== expected ||
					chunk[CHUNK_BYTES - 1] !== expected
				)
					throw new Error(`Stream payload mismatch at chunk ${received}`);
				checksum += chunk[0] + chunk[CHUNK_BYTES / 2] + chunk[CHUNK_BYTES - 1];
				received++;
			},
		}),
	);
	if (received !== count)
		throw new Error(`Expected ${count} stream chunks, got ${received}`);
	return checksum;
}

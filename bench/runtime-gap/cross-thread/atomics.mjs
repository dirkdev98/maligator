const WAIT_MS = 3000;
const CURSOR_READ = 0;
const CURSOR_WRITE = 16;
const DATA = 32;
const CAPACITY = 1024;
const BATCH = 64;

function waitUntilChanged(state, slot, before) {
	if (Atomics.wait(state, slot, before, WAIT_MS) === "timed-out") {
		throw new Error(`Timed out waiting for shared slot ${slot}`);
	}
}

export function pingPong(state, count, initiator) {
	const own = initiator ? 0 : 1;
	let checksum = 0;
	for (let index = 0; index < count; index++) {
		while (Atomics.load(state, 0) !== own) waitUntilChanged(state, 0, 1 - own);
		if (initiator) state[1] = index;
		else {
			if (state[1] !== index) throw new Error(`Atomics payload mismatch at ${index}`);
			checksum += state[1];
		}
		Atomics.store(state, 0, 1 - own);
		Atomics.notify(state, 0, 1);
	}
	return checksum;
}

export function ringState() {
	return new Int32Array(
		new SharedArrayBuffer((DATA + CAPACITY) * Int32Array.BYTES_PER_ELEMENT),
	);
}

export function produceRing(state, count) {
	let written = 0;
	let read = 0;
	while (written < count) {
		const end = Math.min(count, written + BATCH);
		while (end - read > CAPACITY) {
			read = Atomics.load(state, CURSOR_READ);
			if (end - read > CAPACITY) waitUntilChanged(state, CURSOR_READ, read);
		}
		for (let index = written; index < end; index++) {
			state[DATA + (index & (CAPACITY - 1))] = index;
		}
		written = end;
		Atomics.store(state, CURSOR_WRITE, written);
		Atomics.notify(state, CURSOR_WRITE, 1);
	}
}

export function consumeRing(state, count) {
	let read = 0;
	let written = 0;
	let checksum = 0;
	while (read < count) {
		if (read === written) {
			written = Atomics.load(state, CURSOR_WRITE);
			if (read === written) {
				waitUntilChanged(state, CURSOR_WRITE, written);
				continue;
			}
		}
		const end = Math.min(written, read + BATCH);
		for (let index = read; index < end; index++) {
			const received = state[DATA + (index & (CAPACITY - 1))];
			if (received !== index) throw new Error(`Ring payload mismatch at ${index}`);
			checksum += received;
		}
		read = end;
		Atomics.store(state, CURSOR_READ, read);
		Atomics.notify(state, CURSOR_READ, 1);
	}
	return checksum;
}

import { Buffer } from "node:buffer";

function at(backing, start) {
	const bytes = new Uint8Array(backing, start, 8);
	return {
		write(target, index) {
			target[index] = bytes[0];
			target[index + 1] = bytes[1];
			target[index + 2] = bytes[2];
			target[index + 3] = bytes[3];
			target[index + 4] = bytes[4];
			target[index + 5] = bytes[5];
			target[index + 6] = bytes[6];
			target[index + 7] = bytes[7];
		},
		read(source, index) {
			bytes[0] = source[index];
			bytes[1] = source[index + 1];
			bytes[2] = source[index + 2];
			bytes[3] = source[index + 3];
		},
	};
}

const values = [18, 19, 20, 21, 22, 23, 24, 25, 26, 27];
const backing = Uint8Array.from(values).buffer;
const { read, write } = at(backing, 1);
const cases = {
	unaligned() {
		const target = Buffer.alloc(13);
		write(target, 3);
		read(target, 4);
		return [Array.from(target), Array.from(new Uint8Array(backing))];
	},
	overlap() {
		write(new Uint8Array(backing), 2);
		const written = Array.from(new Uint8Array(backing));
		new Uint8Array(backing).set(values);
		read(new Uint8Array(backing), 0);
		return [written, Array.from(new Uint8Array(backing))];
	},
	shortView() {
		const target = Buffer.alloc(4);
		write(target, 1);
		read(target, 2);
		return [Array.from(target), Array.from(new Uint8Array(backing))];
	},
	detached() {
		const detached = Uint8Array.from(values);
		const detachedWriter = at(detached.buffer, 0).write;
		detached.buffer.transfer();
		const target = Buffer.alloc(8, 77);
		detachedWriter(target, 0);
		return Array.from(target);
	},
	resizable() {
		const store = new ArrayBuffer(8, { maxByteLength: 12 });
		const target = new Uint8Array(store);
		store.resize(4);
		write(target, 1);
		store.resize(10);
		return Array.from(target);
	},
	detachDuringRead() {
		const storage = new Uint8Array(512);
		storage.set(values);
		const copyFrom = at(storage.buffer, 1).read;
		let moved;
		let reads = 0;
		const source = new Proxy(
			{},
			{
				get() {
					if (reads++ === 0) moved = storage.buffer.transfer();
					return 200 + reads;
				},
			},
		);
		copyFrom(source, 0);
		return [reads, Array.from(new Uint8Array(moved, 0, values.length))];
	},
	wideSource() {
		read(new Uint16Array([0x104, 0x205, 0x306, 0x407]), 0);
		return Array.from(new Uint8Array(backing));
	},
	coercion() {
		const events = [];
		const index = {
			[Symbol.toPrimitive](hint) {
				events.push(hint);
				return 2;
			},
		};
		const target = new Proxy(
			{},
			{
				set(object, key, value) {
					events.push([key, value]);
					return Reflect.set(object, key, value);
				},
			},
		);
		write(target, index);
		return events;
	},
};
console.log(JSON.stringify(cases[process.env.MAL_TEST_CASE]()));

import { Readable } from "node:stream";

const show = (label, value) => console.log(`${label} ${JSON.stringify(value)}`);
const tick = () => new Promise((resolve) => setImmediate(resolve));

function counter(limit, options = {}) {
	let sent = 0;
	return new Readable({
		objectMode: true,
		...options,
		read() {
			for (let i = 0; i < 3 && sent < limit; i++) this.push(sent++);
			if (sent >= limit) this.push(null);
		},
	});
}

function events(stream) {
	const seen = [];
	for (const name of ["end", "close"]) stream.on(name, () => seen.push(name));
	stream.on("error", (error) => seen.push(`error ${error.name}`));
	return seen;
}

{
	const stream = counter(10);
	const seen = events(stream);
	const values = [];
	for await (const value of stream) values.push(value);
	await tick();
	show("drained", [values, seen, stream.destroyed, stream.readableEnded]);
}

{
	const stream = counter(10);
	const seen = events(stream);
	const values = [];
	for await (const value of stream) {
		values.push(value);
		if (value === 4) break;
	}
	await tick();
	show("break destroys", [values, seen, stream.destroyed, stream.readableEnded]);
}

{
	const stream = counter(10);
	const seen = events(stream);
	const iterator = stream[Symbol.asyncIterator]();
	const returned = await iterator.return("early");
	await tick();
	show("return before start", [returned, seen, stream.destroyed, Object.keys(iterator)]);
	const after = await iterator.next();
	show("next after return", after);
}

{
	const stream = counter(10);
	const seen = events(stream);
	const iterator = stream[Symbol.asyncIterator]();
	const first = await iterator.next();
	const thrown = await iterator.throw(new Error("stop")).then(
		(result) => ["fulfilled", result],
		(error) => ["rejected", error.message],
	);
	await tick();
	show("throw after start", [first, thrown, seen, stream.destroyed]);
	show("next after throw", await iterator.next());
}

{
	let sent = 0;
	const stream = new Readable({
		objectMode: true,
		read() {
			if (sent === 3) {
				setTimeout(() => this.destroy(new Error("late failure")), 1);
				return;
			}
			this.push(sent++);
		},
	});
	const seen = events(stream);
	const values = [];
	let caught;
	try {
		for await (const value of stream) values.push(value);
	} catch (error) {
		caught = error.message;
	}
	await tick();
	show("error rejects pending next", [values, caught, seen, stream.destroyed]);
}

{
	const stream = new Readable({
		objectMode: true,
		read() {
			this.push("a");
			this.destroy(new Error("sync failure"));
		},
	});
	const values = [];
	let caught;
	try {
		for await (const value of stream) values.push(value);
	} catch (error) {
		caught = error.message;
	}
	show("error after buffered chunk", [values, caught]);
}

{
	const stream = counter(5);
	const iterator = stream[Symbol.asyncIterator]();
	const results = await Promise.all([
		iterator.next(),
		iterator.next(),
		iterator.next(),
		iterator.next(),
		iterator.next(),
		iterator.next(),
		iterator.next(),
	]);
	show("concurrent next", results);
}

{
	let sent = 0;
	const stream = new Readable({
		objectMode: true,
		read() {
			setTimeout(() => this.push(sent < 4 ? sent++ : null), 1);
		},
	});
	const values = [];
	for await (const value of stream) values.push(value);
	show("async producer", values);
}

{
	const stream = new Readable({ read() {} });
	stream.setEncoding("utf8");
	stream.push(Buffer.from([0x68, 0xc3]));
	stream.push(Buffer.from([0xa9, 0x21]));
	stream.push(Buffer.from("tail"));
	stream.push(null);
	const chunks = [];
	for await (const chunk of stream) chunks.push(chunk);
	show("decoded chunks", chunks.join(""));
}

{
	const stream = new Readable({ highWaterMark: 4, read() {} });
	stream.push(Buffer.from("abcdef"));
	stream.push(Buffer.from("gh"));
	stream.push(null);
	const chunks = [];
	for await (const chunk of stream) chunks.push(chunk.toString());
	show("byte chunks", chunks);
}

{
	const stream = new Readable({ objectMode: true, read() {} });
	stream.on("error", () => {});
	stream.push(Promise.resolve("resolved"));
	stream.push({ then: (resolve) => resolve("thenable") });
	setTimeout(() => {
		stream.push(new Promise((resolve) => setTimeout(() => resolve("late"), 1)));
		stream.push({ then: (resolve, reject) => reject(new Error("rejected chunk")) });
	}, 1);
	const values = [];
	let caught;
	try {
		for await (const value of stream) values.push(value);
	} catch (error) {
		caught = error.message;
	}
	show("thenable chunks", [values, caught, stream.destroyed]);
}

{
	const stream = counter(6);
	const values = [];
	for await (const value of stream.iterator({ destroyOnReturn: false })) {
		values.push(value);
		if (value === 1) break;
	}
	const destroyedAfterBreak = stream.destroyed;
	for await (const value of stream) values.push(value);
	show("destroyOnReturn false", [values, destroyedAfterBreak, stream.destroyed]);
}

{
	const stream = counter(3);
	const values = [];
	for await (const value of stream.iterator()) values.push(value);
	show("iterator()", [values, stream.destroyed]);
	try {
		stream.iterator(1);
	} catch (error) {
		show("iterator options", error.code);
	}
}

{
	const stream = counter(5000);
	let longest = 0;
	let count = 0;
	for await (const value of stream) {
		count += value === count ? 1 : 0;
		longest = Math.max(longest, stream._readableState.buffer.length);
	}
	show("undrained buffer stays bounded", [count, longest < 2048]);
}

async function collect(stream) {
	const values = [];
	for await (const value of stream) values.push(value);
	return values;
}

show("from array", await collect(Readable.from([1, 2, 3])));
show("from string", await collect(Readable.from("whole")));
show("from buffer", (await collect(Readable.from(Buffer.from("bytes")))).map(String));
show("from promises", await collect(Readable.from([Promise.resolve("p"), "q"])));

{
	async function* source() {
		yield "x";
		yield "y";
	}
	const values = [];
	for await (const value of Readable.from(source())) values.push(value);
	show("from async generator", values);
}

{
	const log = [];
	function* source() {
		try {
			for (let i = 0; ; i++) {
				log.push(`yield ${i}`);
				yield i;
			}
		} finally {
			log.push("finally");
		}
	}
	const stream = Readable.from(source());
	const values = [];
	for await (const value of stream) {
		values.push(value);
		if (value === 2) break;
	}
	await tick();
	show("from break closes source", [values, log.includes("finally"), stream.destroyed]);
}

{
	async function* source() {
		yield 1;
		throw new Error("source failure");
	}
	const values = [];
	let caught;
	try {
		for await (const value of Readable.from(source())) values.push(value);
	} catch (error) {
		caught = error.message;
	}
	show("from source error", [values, caught]);
}

{
	let caught;
	try {
		for await (const value of Readable.from([1, null, 2])) void value;
	} catch (error) {
		caught = error.code;
	}
	show("from null value", caught);
}

{
	const stream = Readable.from(["a", "b"], { objectMode: false });
	const chunks = [];
	for await (const chunk of stream)
		chunks.push(Buffer.isBuffer(chunk) ? `buffer ${chunk}` : chunk);
	show("from byte mode", chunks);
}

show(
	"from own keys",
	Object.keys(Readable.from([1])).filter(
		(key) =>
			key.startsWith("_mal") || key.startsWith("_read") || key.startsWith("_destroy"),
	),
);

{
	const order = [];
	const result = {
		get value() {
			order.push("value");
			return 1;
		},
		get done() {
			order.push("done");
			return order.length > 2;
		},
	};
	const source = { [Symbol.iterator]: () => ({ next: () => result }) };
	show("from result read order", [await collect(Readable.from(source)), order]);
}

{
	let sent = 0;
	const source = {
		[Symbol.asyncIterator]: () => ({
			next: async () =>
				sent < 2 ? { value: Promise.resolve(`v${sent++}`), done: false } : { done: true },
		}),
	};
	show("from async thenable values", await collect(Readable.from(source)));
}

{
	let calls = 0;
	const source = {
		[Symbol.iterator]: () => ({
			next: () => {
				if (++calls === 2) throw new Error("next failed");
				return { value: calls, done: false };
			},
		}),
	};
	const values = [];
	let caught;
	try {
		for await (const value of Readable.from(source)) values.push(value);
	} catch (error) {
		caught = error.message;
	}
	show("from next throws", [values, caught]);
}

{
	// A Buffer chunk turns thenable once its prototype chain gains `then`, after reads
	// that found none.
	const readBytes = async () => {
		let sent = 0;
		const stream = new Readable({
			read() {
				this.push(sent < 2 ? Buffer.from([++sent]) : null);
			},
		});
		const seen = [];
		for await (const chunk of stream)
			seen.push(Buffer.isBuffer(chunk) ? chunk[0] : chunk);
		return seen;
	};
	const rounds = [await readBytes(), await readBytes()];
	// next() returns what the chunk's then returns, as in Node.
	Buffer.prototype.then = function (resolve) {
		return Promise.resolve(resolve(`buffer ${this[0]}`));
	};
	rounds.push(await readBytes());
	delete Buffer.prototype.then;
	Uint8Array.prototype.then = function (resolve) {
		return Promise.resolve(resolve(`uint8 ${this[0]}`));
	};
	rounds.push(await readBytes());
	delete Uint8Array.prototype.then;
	rounds.push(await readBytes());
	show("buffer chunks with a then on their chain", rounds);
}

import { PassThrough, Readable, Transform, Writable } from "node:stream";

const tick = () => new Promise((resolve) => setImmediate(resolve));
const delay = (ms, value) => new Promise((resolve) => setTimeout(resolve, ms, value));

function describeError(error) {
	return `${error.name}${error.code ? ` ${error.code}` : ""}: ${error.message}`;
}

async function check(name, run) {
	try {
		console.log(name, JSON.stringify(await run()));
	} catch (error) {
		console.log(name, "rejects", describeError(error));
	}
}

function syncThrow(name, run) {
	try {
		run();
		console.log(name, "no throw");
	} catch (error) {
		console.log(name, "throws", describeError(error));
	}
}

function track(name, stream) {
	const events = [];
	for (const event of ["end", "close", "error"]) {
		stream.on(event, (error) =>
			events.push(event === "error" ? `error:${error.name}` : event),
		);
	}
	return () => `${name}: ${events.join(",")} destroyed=${stream.destroyed}`;
}

console.log(
	"methods",
	[
		"map",
		"filter",
		"flatMap",
		"drop",
		"take",
		"forEach",
		"toArray",
		"some",
		"every",
		"find",
		"reduce",
	]
		.map(
			(key) => `${key}/${Readable.prototype[key].length}/${Readable.prototype[key].name}`,
		)
		.join(" "),
);
const descriptor = Object.getOwnPropertyDescriptor(Readable.prototype, "map");
console.log(
	"descriptor",
	descriptor.enumerable,
	descriptor.configurable,
	descriptor.writable,
);
console.log(
	"asIndexedPairs",
	typeof Readable.prototype.asIndexedPairs,
	"compose",
	typeof Readable.prototype.compose,
);
syncThrow("new map", () => new Readable.prototype.map((x) => x));

await check("toArray", () => Readable.from([1, 2, 3]).toArray());
await check("toArray bytes", async () =>
	(
		await Readable.from([Buffer.from("ab"), Buffer.from("c")], {
			objectMode: false,
		}).toArray()
	).map(String),
);
await check("map", () =>
	Readable.from([1, 2, 3])
		.map((x) => x * 2)
		.toArray(),
);
await check("map async", () =>
	Readable.from([1, 2, 3])
		.map(async (x) => {
			await tick();
			return x + 1;
		})
		.toArray(),
);
await check("map stream shape", async () => {
	const mapped = Readable.from([1]).map((x) => x);
	return [
		mapped instanceof Readable,
		mapped.readableObjectMode,
		mapped.readableHighWaterMark,
		await mapped.toArray(),
	];
});
await check("filter", () =>
	Readable.from([1, 2, 3, 4])
		.filter((x) => x % 2 === 0)
		.toArray(),
);
await check("filter async", () =>
	Readable.from([1, 2, 3, 4])
		.filter(async (x) => x > 2)
		.toArray(),
);
await check("flatMap", () =>
	Readable.from([1, 2])
		.flatMap((x) => [x, x * 10])
		.toArray(),
);
await check("flatMap string", () =>
	Readable.from(["ab", "c"])
		.flatMap((x) => x)
		.toArray(),
);
await check("flatMap async", () =>
	Readable.from([1, 2])
		.flatMap(async function* (x) {
			yield x;
			await tick();
			yield -x;
		})
		.toArray(),
);
await check("flatMap stream", () =>
	Readable.from([1])
		.flatMap((x) => Readable.from([x, x + 1]))
		.toArray(),
);
await check("flatMap non-iterable", async () => {
	try {
		await Readable.from([1])
			.flatMap((x) => x)
			.toArray();
		return "no error";
	} catch (error) {
		return error.name;
	}
});
await check("drop", () => Readable.from([1, 2, 3, 4]).drop(2).toArray());
await check("drop fraction", () => Readable.from([1, 2, 3, 4]).drop(1.5).toArray());
await check("drop NaN", () => Readable.from([1, 2]).drop("x").toArray());
await check("take", () => Readable.from([1, 2, 3, 4]).take(2).toArray());
await check("take fraction", () => Readable.from([1, 2, 3, 4]).take(1.5).toArray());
await check("take zero", () => Readable.from([1, 2, 3]).take(0).toArray());
await check("chained", () =>
	Readable.from([1, 2, 3, 4, 5, 6])
		.filter((x) => x % 2)
		.map((x) => x * x)
		.drop(1)
		.take(5)
		.toArray(),
);

await check("take destroys source", async () => {
	const source = Readable.from([1, 2, 3, 4]);
	const report = track("source", source);
	const taken = await source.take(2).toArray();
	await tick();
	return [taken, report()];
});

await check("forEach", async () => {
	const seen = [];
	const result = await Readable.from([1, 2, 3]).forEach((x, options) => {
		seen.push([x, options.signal instanceof AbortSignal, options.signal.aborted]);
	});
	return [result, seen];
});
await check("forEach async sequential", async () => {
	const log = [];
	await Readable.from([1, 2, 3]).forEach(async (x) => {
		log.push(`start ${x}`);
		await tick();
		log.push(`end ${x}`);
	});
	return log;
});
await check("forEach concurrency", async () => {
	let active = 0;
	let peak = 0;
	await Readable.from([1, 2, 3, 4, 5, 6]).forEach(
		async () => {
			peak = Math.max(peak, ++active);
			await delay(5);
			active--;
		},
		{ concurrency: 3 },
	);
	return peak;
});
await check("map concurrency keeps order", async () => {
	let active = 0;
	let peak = 0;
	const out = await Readable.from([30, 10, 20, 5])
		.map(
			async (ms) => {
				peak = Math.max(peak, ++active);
				await delay(ms);
				active--;
				return ms;
			},
			{ concurrency: 2 },
		)
		.toArray();
	return [out, peak];
});
await check("map highWaterMark", async () => {
	const calls = [];
	const mapped = Readable.from([1, 2, 3, 4, 5, 6, 7, 8]).map(
		(x) => {
			calls.push(x);
			return x;
		},
		{ highWaterMark: 3 },
	);
	const iterator = mapped[Symbol.asyncIterator]();
	await iterator.next();
	await tick();
	const first = calls.length;
	await iterator.return();
	return [first > 1, calls.length < 8];
});
await check("forEach throws", async () => {
	const source = Readable.from([1, 2, 3]);
	const report = track("source", source);
	try {
		await source.forEach((x) => {
			if (x === 2) throw new Error("bad " + x);
		});
	} catch (error) {
		await tick();
		return [error.message, report()];
	}
});
await check("map rejects", async () => {
	const out = [];
	try {
		for await (const value of Readable.from([1, 2, 3]).map(async (x) => {
			if (x === 2) throw new Error("no");
			return x;
		}))
			out.push(value);
	} catch (error) {
		return [out, error.message];
	}
});
await check("source error", async () => {
	const source = new Readable({ objectMode: true, read() {} });
	source.push(1);
	setImmediate(() => source.destroy(new Error("source broke")));
	try {
		await source.map((x) => x).toArray();
	} catch (error) {
		return error.message;
	}
});
await check("map null", async () => {
	try {
		await Readable.from([1])
			.map(() => null)
			.toArray();
	} catch (error) {
		return describeError(error);
	}
});

await check("some", () => Readable.from([1, 2, 3]).some((x) => x > 1));
await check("some none", () => Readable.from([1, 2, 3]).some((x) => x > 5));
await check("some destroys", async () => {
	const source = Readable.from([1, 2, 3, 4]);
	const report = track("source", source);
	const seen = [];
	const result = await source.some((x) => {
		seen.push(x);
		return x === 2;
	});
	await tick();
	return [result, seen, report()];
});
await check("every", () => Readable.from([2, 4]).every((x) => x % 2 === 0));
await check("every false", () =>
	Readable.from([2, 3, 4]).every(async (x) => x % 2 === 0),
);
await check("every empty", () => Readable.from([]).every(() => false));
await check("find", () => Readable.from([1, 2, 3]).find((x) => x > 1));
await check("find none", () => Readable.from([1, 2, 3]).find((x) => x > 5));
await check("reduce", () => Readable.from([1, 2, 3]).reduce((a, b) => a + b));
await check("reduce initial", () => Readable.from([1, 2, 3]).reduce((a, b) => a + b, 10));
await check("reduce async", () =>
	Readable.from(["a", "b"]).reduce(async (a, b) => {
		await tick();
		return a + b;
	}, ""),
);
await check("reduce empty", () => Readable.from([]).reduce((a, b) => a + b));
await check("reduce empty initial", () => Readable.from([]).reduce((a, b) => a + b, 7));
await check("reduce undefined initial", () =>
	Readable.from([1]).reduce((a, b) => [a, b], undefined),
);
await check("reduce thenable initial", () =>
	Readable.from([]).reduce((a, b) => a + b, Promise.resolve(5)),
);
await check("reduce signal", async () => {
	let signal;
	const result = await Readable.from([1, 2]).reduce((a, b, options) => {
		signal = options.signal;
		return a + b;
	}, 0);
	return [result, signal instanceof AbortSignal, signal.aborted];
});
await check("reduce throws", async () => {
	const source = Readable.from([1, 2, 3]);
	const report = track("source", source);
	try {
		await source.reduce(() => {
			throw new Error("reducer");
		}, 0);
	} catch (error) {
		await tick();
		return [error.message, report()];
	}
});

await check("toArray aborted", async () => {
	const controller = new AbortController();
	const source = new Readable({ objectMode: true, read() {} });
	source.push(1);
	setImmediate(() => {
		controller.abort("why");
		source.push(2);
	});
	try {
		await source.toArray({ signal: controller.signal });
	} catch (error) {
		return [describeError(error), error.cause];
	}
});
await check("reduce pre-aborted", async () => {
	const source = Readable.from([1, 2]);
	const report = track("source", source);
	try {
		await source.reduce((a, b) => a + b, 0, { signal: AbortSignal.abort("early") });
	} catch (error) {
		return [describeError(error), error.cause, report()];
	}
});
await check("map aborted", async () => {
	const controller = new AbortController();
	const mapped = Readable.from([1, 2, 3, 4]).map(
		async (x) => {
			if (x === 2) controller.abort();
			return x;
		},
		{ signal: controller.signal },
	);
	try {
		await mapped.toArray();
	} catch (error) {
		return describeError(error);
	}
});
await check("take pre-aborted", async () => {
	try {
		await Readable.from([1]).take(1, { signal: AbortSignal.abort() }).toArray();
	} catch (error) {
		return describeError(error);
	}
});
await check("drop aborted mid", async () => {
	const controller = new AbortController();
	const source = Readable.from([1, 2, 3]);
	try {
		await source
			.map((x) => {
				if (x === 2) controller.abort();
				return x;
			})
			.drop(0, { signal: controller.signal })
			.toArray();
	} catch (error) {
		return describeError(error);
	}
});

syncThrow("map fn", () => Readable.from([]).map(1));
syncThrow("map options", () => Readable.from([]).map((x) => x, 1));
syncThrow("map signal", () => Readable.from([]).map((x) => x, { signal: {} }));
syncThrow("map concurrency", () => Readable.from([]).map((x) => x, { concurrency: 0 }));
syncThrow("map concurrency NaN", () =>
	Readable.from([]).map((x) => x, { concurrency: "a" }),
);
syncThrow("map concurrency Infinity", () =>
	Readable.from([]).map((x) => x, { concurrency: Infinity }),
);
syncThrow("map concurrency float", () =>
	Readable.from([]).map((x) => x, { concurrency: 2.7 }),
);
syncThrow("map highWaterMark", () =>
	Readable.from([]).map((x) => x, { highWaterMark: -1 }),
);
syncThrow("filter fn", () => Readable.from([]).filter("x"));
syncThrow("flatMap fn", () => Readable.from([]).flatMap());
syncThrow("take negative", () => Readable.from([]).take(-1));
syncThrow("drop options", () => Readable.from([]).drop(1, "x"));
await check("forEach fn", () => Readable.from([]).forEach(1));
await check("toArray options", () => Readable.from([]).toArray(1));
await check("reduce fn", () => Readable.from([]).reduce(1));
await check("some fn", () => Readable.from([]).some(1));
await check("every fn", () => Readable.from([]).every(1));
await check("find options", () =>
	Readable.from([]).find(() => true, { concurrency: -1 }),
);

await check("generic async iterable", () =>
	Readable.prototype.toArray.call(
		(async function* () {
			yield 1;
			yield 2;
		})(),
	),
);
await check("map over generic", () =>
	Readable.prototype.map.call([5, 6], (x) => x + 1).toArray(),
);
await check("byte stream map", async () => {
	const input = new PassThrough();
	setImmediate(() => {
		input.write("ab");
		input.end("cd");
	});
	return (await input.map((chunk) => chunk.toString().toUpperCase()).toArray()).join("");
});
await check("errored accessors", async () => {
	const readable = new Readable({ read() {} });
	const writable = new PassThrough();
	const values = [readable.errored, writable.errored];
	readable.on("error", () => {});
	readable.destroy(new Error("r"));
	const plain = new Writable({
		write(c, e, cb) {
			cb(new Error("w"));
		},
	});
	plain.on("error", () => {});
	plain.write("x");
	await tick();
	const readableDescriptor = Object.getOwnPropertyDescriptor(
		Readable.prototype,
		"errored",
	);
	const writableDescriptor = Object.getOwnPropertyDescriptor(
		Writable.prototype,
		"errored",
	);
	return [
		values,
		readable.errored.message,
		plain.errored.message,
		readable._readableState.errored.message,
		typeof readableDescriptor.get,
		readableDescriptor.enumerable,
		readableDescriptor.configurable,
		typeof writableDescriptor.get,
		Object.prototype.hasOwnProperty.call(PassThrough.prototype, "errored"),
		Readable.prototype.errored,
		Writable.prototype.errored,
	];
});
await check("compose", async () => {
	const upper = new Transform({
		transform(chunk, encoding, callback) {
			callback(null, String(chunk).toUpperCase());
		},
	});
	const composed = Readable.from(["a", "b"]).compose(upper);
	const descriptor = Object.getOwnPropertyDescriptor(Readable.prototype, "compose");
	return [
		(await composed.toArray()).map(String),
		descriptor.enumerable,
		Readable.prototype.compose.length,
	];
});
syncThrow("compose options", () => Readable.from([]).compose(new PassThrough(), 1));
await check("compose aborted", async () => {
	const composed = Readable.from(["a"]).compose(new PassThrough(), {
		signal: AbortSignal.abort(),
	});
	try {
		await composed.toArray();
		return "no error";
	} catch (error) {
		return error.name;
	}
});

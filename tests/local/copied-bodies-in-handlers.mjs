// Small functions that are called where a handler surrounds the call: whatever they throw, and
// wherever they do, the handler has to find everything as it was then.
const attempt = (run, ...given) => {
	try {
		return JSON.stringify(run(...given));
	} catch (error) {
		return `${error?.constructor?.name}: ${typeof error === "object" ? "object" : error}`;
	}
};
const inputs = [
	{ x: 1, y: 2 },
	{ x: "a", y: null },
	{},
	null,
	undefined,
	{
		get x() {
			throw new RangeError("x");
		},
		y: 1,
	},
	{
		x: 3,
		get y() {
			throw "y";
		},
	},
	{ x: 1n, y: 2 },
];
const report = (name, run, ...more) => {
	for (const input of inputs) console.log(name, attempt(run, input, ...more));
};

const add = (record) => record.x + record.y;
report("the handler takes over", (record) => {
	try {
		return [add(record), "fine"];
	} catch (error) {
		return [String(error?.constructor?.name ?? error), "caught"];
	}
});
report("the handler has nothing to do with the error", (record) => {
	let step = 0;
	try {
		step = 1;
		const first = add(record);
		step = 2;
		return [first, add(record), step];
	} catch {
		return step;
	}
});
report("a finally block runs", (record) => {
	const seen = [];
	try {
		seen.push(add(record));
	} finally {
		seen.push("finally");
		console.log(seen.length, seen.at(-1));
	}
	return seen;
});

const positive = (value) => {
	if (typeof value !== "number") throw value;
	return value > 1 ? value : -value;
};
report("a body that throws its argument", (record) => {
	let last = "none";
	try {
		last = positive(record.x);
		last = positive(record.y);
	} catch (error) {
		return [last, typeof error];
	}
	return last;
});
report("a body that throws from a loop", (record) => {
	let sum = 0;
	let caught = 0;
	for (const value of [record?.x, 2, record?.y, 3]) {
		try {
			sum += positive(value);
		} catch (error) {
			caught += error === null || error === undefined ? 100 : 1;
		}
	}
	return [sum, caught];
});
report("a body in a handler of a handler", (record) => {
	try {
		try {
			return positive(record.x);
		} catch {
			return positive(record.y);
		} finally {
			record.z = 1;
		}
	} catch (error) {
		return ["outer", typeof error];
	}
});

// Records of the caller that only the small function reads or writes.
const area = (box) => box.width * box.height;
const grow = (box, by) => {
	box.width += by;
	box.height = by.x;
	return box.width;
};
report("a record that a body reads", (record) => {
	const box = { width: record?.x, height: 2 };
	try {
		return area(box);
	} catch {
		return box.width === 1n ? "bigint" : "other";
	}
});
report(
	"a record with fields that differ per place the handler is entered from",
	(record) => {
		const box = { width: 1, height: 2 };
		try {
			const first = area(box);
			box.width = record.x;
			const second = area(box);
			box.height = positive(record.y);
			return [first, second, area(box)];
		} catch {
			return [String(box.width), String(box.height)];
		}
	},
);
report("a record that a body writes before it throws", (record) => {
	const box = { width: 1, height: 2 };
	try {
		return [grow(box, record), box.height];
	} catch {
		return [typeof box.width, String(box.height)];
	}
});
const pair = (value) => ({ low: value.x, high: value.y });
report("a record that a body returns", (record) => {
	let low = 0;
	let high = 0;
	try {
		({ low, high } = pair(record));
	} catch {
		return [String(low), String(high), "caught"];
	}
	return [String(low), String(high)];
});
report(
	"a record on both sides of a handler",
	(record, flag) => {
		const box = { width: 1, height: 2 };
		try {
			if (flag) box.width = positive(record.x);
			else box.height = 5;
		} catch {
			box.height = 7;
		}
		return [box.width, box.height, area(box)];
	},
	true,
);

class Point {
	constructor(from) {
		this.x = from.x;
		this.y = from.y;
	}
	sum() {
		return add(this);
	}
	get size() {
		return this.x * 2;
	}
}
report("a constructor and a method", (record) => {
	try {
		const point = new Point(record);
		return [point.sum(), point.size, point instanceof Point];
	} catch (error) {
		return typeof error;
	}
});
report("what a method doesn't find", (record) => {
	try {
		return record.sum();
	} catch (error) {
		return error.constructor.name;
	}
});

// An iteration is ended by a handler as well.
const closing = (values) => {
	let at = 0;
	return {
		closed: 0,
		[Symbol.iterator]() {
			return this;
		},
		next() {
			return { done: at === values.length, value: values[at++] };
		},
		return() {
			this.closed++;
			return {};
		},
	};
};
report("an iterator that a body in the loop ends", (record) => {
	const source = closing([{ x: 1, y: 1 }, record, { x: 2, y: 2 }]);
	const seen = [];
	try {
		for (const each of source) seen.push(String(add(each)));
	} catch (error) {
		seen.push(typeof error);
	}
	return [seen, source.closed];
});
report("an Array that a body in the loop leaves", (record) => {
	let sum = "";
	let turns = 0;
	try {
		for (const each of [{ x: 1, y: 1 }, record, { x: 2, y: 2 }]) {
			turns++;
			sum += add(each);
		}
	} catch (error) {
		sum += typeof error;
	}
	return [sum, turns];
});

function named(value) {
	return value.missing.field;
}
function caller(value) {
	try {
		return named(value);
	} catch (error) {
		return error.stack
			.split("\n")
			.slice(1, 3)
			.map((line) => /at (\w+).*?(\d+):\d+\)?$/.exec(line)?.slice(1).join(":"));
	}
}
console.log("trace", caller({}), caller({ missing: { field: 1 } }));

function* yielding(records) {
	for (const record of records) {
		try {
			yield String(add(record));
		} catch (error) {
			yield typeof error;
		}
	}
}
console.log("generator", [...yielding(inputs)]);
const waiting = async (records) => {
	const seen = [];
	for (const record of records) {
		try {
			seen.push(String(add(await record)));
		} catch (error) {
			seen.push(typeof error);
		}
	}
	return seen;
};
console.log("async", await waiting(inputs));

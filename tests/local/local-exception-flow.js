const events = [];

function caught(value) {
	try {
		events.push("try");
		throw value;
	} catch (error) {
		events.push(`catch:${error}`);
		return error;
	} finally {
		events.push("finally");
	}
}

function nested(value) {
	try {
		try {
			throw value;
		} finally {
			events.push("inner-finally");
		}
	} catch (error) {
		events.push(`outer-catch:${error}`);
		return error;
	}
}

function check(value, failAt) {
	if (value === failAt) throw value;
	return value;
}

// Each throw must hand the handler the bindings current at that throw.
function progress(failAt) {
	let step = "start";
	try {
		step = "first";
		check(1, failAt);
		check(2, failAt);
		step = "second";
		check(3, failAt);
		step = "done";
	} catch (error) {
		return `${step}:${error}`;
	}
	return step;
}

function closing(failAt) {
	let seen = "none";
	const iterable = {
		[Symbol.iterator]() {
			let index = 0;
			return {
				next: () => ({ value: ++index, done: index > 3 }),
				return: () => {
					events.push(`close:${seen}`);
					return {};
				},
			};
		},
	};
	try {
		for (const value of iterable) {
			seen = `before-${value}`;
			check(value, failAt);
			seen = `after-${value}`;
			if (value === -failAt) break;
		}
	} catch (error) {
		return `${seen}:${error}`;
	}
	return seen;
}

function* stepping(failAt) {
	let step = 0;
	try {
		step = yield check(1, failAt);
		step = yield check(step, failAt);
	} finally {
		events.push(`generator-finally:${step}`);
	}
}

async function awaited(failAt) {
	let step = "start";
	try {
		step = await Promise.resolve("first");
		check(1, failAt);
		step = await Promise.resolve("second");
		check(2, failAt);
	} catch (error) {
		return `${step}:${error}`;
	}
	return step;
}

console.log(caught(42));
console.log(nested("value"));
console.log([0, 1, 2, 3].map(progress).join(","));
console.log([0, 1, 2, -2].map(closing).join(","));
for (const failAt of [0, 2]) {
	const generator = stepping(failAt);
	try {
		generator.next();
		generator.next(2);
		generator.next(3);
	} catch (error) {
		events.push(`generator-threw:${error}`);
	}
}
Promise.all([0, 1, 2].map(awaited)).then((results) => console.log(results.join(",")));
const marker = new Error("marker");
const stackBeforeThrow = marker.stack;
console.log(caught(marker) === marker, marker.stack === stackBeforeThrow);
console.log(events.join(","));

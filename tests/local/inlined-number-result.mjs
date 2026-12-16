function sumCosts(offset, y, prepare) {
	class Point {
		constructor(x, y) {
			this.x = x;
			this.y = y;
		}

		cost() {
			return this.x * 2.5 + this.y;
		}
	}

	const point = new Point(offset, y);
	if (prepare) prepare(Point, point);
	let sum = -0;
	for (let i = 0; i < 4; i++) {
		point.x = i * offset;
		sum += point.cost();
	}
	return sum;
}

const events = [];
console.log(sumCosts(0.125, 0.25));
console.log(Object.is(sumCosts(-0, -0), -0));
console.log(Number.isNaN(sumCosts(1, NaN)));
console.log(
	sumCosts(1, {
		valueOf() {
			events.push("field");
			return "x";
		},
	}),
);
console.log(
	sumCosts(1, 0, (Point) => {
		Point.prototype.cost = function () {
			events.push(this.x);
			return {
				valueOf() {
					events.push("method");
					return "y";
				},
			};
		};
	}),
);
console.log(JSON.stringify(events));

function observeStoreThenCall(change) {
	const trace = [];
	let value;
	let receiver;
	try {
		const result = sumCosts(1, 2, (Point, point) => {
			receiver = point;
			Object.defineProperty(point, "x", {
				get() {
					trace.push(["get", value]);
					return value + 0.5;
				},
				set(next) {
					trace.push(["set", next]);
					value = next;
					if (next === 2) change(Point, point, trace);
				},
			});
		});
		console.log(JSON.stringify([result, trace]));
	} catch (error) {
		console.log(JSON.stringify([error.message, receiver.x, trace]));
	}
}

observeStoreThenCall((Point, _point, trace) => {
	Point.prototype.cost = function () {
		trace.push("replaced");
		return this.x + 10;
	};
});

observeStoreThenCall((Point, point) => {
	point.temporary = 5;
	delete point.y;
	Object.defineProperty(Point.prototype, "y", {
		get() {
			return this.temporary;
		},
	});
});

observeStoreThenCall((_Point, point) => {
	Object.setPrototypeOf(point, {
		cost() {
			return this.x * 2;
		},
	});
});

observeStoreThenCall((_Point, point, trace) => {
	Object.defineProperty(point, "cost", {
		get() {
			trace.push("method lookup");
			throw new Error("method lookup failed");
		},
	});
});

observeStoreThenCall(() => {
	throw new Error("store failed");
});

try {
	sumCosts(1, 2, (_Point, point) => {
		Object.defineProperty(point, "x", { writable: false });
	});
} catch (error) {
	console.log(error.name);
}

function sumThroughAlias() {
	class Point {
		constructor() {
			this.x = 0;
			this.y = 1;
		}

		cost() {
			return this.x * 2.5 + this.y;
		}
	}
	const point = new Point();
	const alias = point;
	let sum = 0;
	for (let i = 0; i < 4; i++) {
		point.x = i;
		alias.y += i + 1;
		sum += point.cost();
	}
	return [sum, point.y];
}

console.log(JSON.stringify(sumThroughAlias()));

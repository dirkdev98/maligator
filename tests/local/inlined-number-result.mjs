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
	if (prepare) prepare(Point);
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

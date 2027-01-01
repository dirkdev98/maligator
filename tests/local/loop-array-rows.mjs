function columnProduct(weights, rows, column, count) {
	let sum = -0;
	for (let row = 0; row < count; row++) {
		sum += weights[row] * rows[row][column];
	}
	return sum;
}

const weights = [1, 2, 0.5, 4];
const whole = [
	[2, 3.5],
	[0, 7],
	[8, 1.5],
	[2, 10],
];
console.log(columnProduct(weights, whole, 1, whole.length));
console.log(Object.is(columnProduct([1, 2], [[-0], [-0]], 0, 2), -0));

const visits = [];
const hole = [1, , 3];
Object.setPrototypeOf(hole, {
	get 1() {
		visits.push("inherited");
		return 4;
	},
});

const accessor = [2, 3];
Object.defineProperty(accessor, 1, {
	get() {
		visits.push("own");
		return {
			valueOf() {
				visits.push("convert");
				return 5;
			},
		};
	},
});
console.log(
	columnProduct(weights, [[0, 1], hole, accessor, new Float64Array([7, 2])], 1, 4),
);
console.log(visits.join(","));

const changingWeights = [1, 2, 3];
const moving = [6];
const proxy = new Proxy([4], {
	get(target, key, receiver) {
		visits.push(`proxy:${key}`);
		changingWeights[1] = 8;
		changingWeights[2] = 10;
		moving[0] = 9;
		return Reflect.get(target, key, receiver);
	},
});
console.log(columnProduct(changingWeights, [[2], proxy, moving], 0, 3));
console.log(visits.join(","));

const headers = [[], [3]];
Object.setPrototypeOf(headers[0], {
	get [-1]() {
		return 7;
	},
});
headers[1][-1] = 2;
console.log(columnProduct(weights, headers, -1, 2));

function pairProducts(rows, count) {
	let value = 0;
	for (let i = 0; i < count; i++) {
		const row = rows[i];
		value += row[0] * row[1];
	}
	return value;
}

const changing = [3];
Object.setPrototypeOf(changing, {
	get 1() {
		changing[0] = 9;
		return 2;
	},
});
console.log(pairProducts([[2, 1.5], changing, [4.5, 5]], 3));
console.log(changing[0]);

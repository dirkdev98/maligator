// Takes fields out of whatever comes, right where the look for null and undefined and the one
// for an object come together.
const point = (x, y) => ({ x, y, label: `${x}:${y}` });
class Shape {
	constructor(size) {
		this.size = size;
		this.inner = size > 0 ? new Shape(size - 1) : undefined;
	}
	depth() {
		const { inner, size } = this;
		return inner === undefined ? size : inner.depth() + 1;
	}
	below() {
		const { size } = this.inner;
		return size;
	}
}
const takes = {
	parameter: ({ x, y }) => `${x} ${y}`,
	one({ x }) {
		return x;
	},
	local(value) {
		const { x, label } = value;
		return `${x} ${label}`;
	},
	nothing(value) {
		const {} = value;
		return "nothing";
	},
	nested: ({ x: { x } }) => x,
	rest: ({ x, ...others }) => `${x} ${JSON.stringify(others)}`,
	withDefault: ({ x = "default" }) => x,
	computed(value, name = "y") {
		const { [name]: field } = value;
		return field;
	},
	list: ([first, second]) => `${first} ${second}`,
	size: ({ length }) => length,
	later(value) {
		let sum = "";
		for (let round = 0; round < 3; round++) {
			const { x, y } = round === 2 ? value : point(round, 1);
			sum += `${x}${y}`;
		}
		return sum;
	},
};
const values = [
	point(1, 2),
	point("a", null),
	{ x: point(3, 4) },
	{ y: 1, x: 0 },
	{
		get x() {
			return "from a getter";
		},
	},
	Object.create(point(5, 6)),
	[7, 8],
	"text",
	12,
	0,
	-0,
	1.5,
	NaN,
	true,
	10n,
	Symbol.iterator,
	(x) => x,
	new Uint8Array(2),
	null,
	undefined,
];
const attempt = (take, value) => {
	try {
		return String(take(value));
	} catch (error) {
		return `${error.name} ${error instanceof TypeError}`;
	}
};
for (let round = 0; round < 3; round++)
	for (const [name, take] of Object.entries(takes))
		console.log(name, ...values.map((value) => attempt(take, value)));
const shapes = [new Shape(3), new Shape(0)];
for (const shape of shapes)
	console.log(
		shape.depth(),
		attempt(() => shape.below()),
	);
shapes[0].inner = null;
console.log(
	attempt(() => shapes[0].depth()),
	attempt(() => shapes[0].below()),
);
function readsEarly() {
	const early = () => {
		const { x } = later;
		return x;
	};
	console.log(attempt(early));
	const later = point(9, 9);
	console.log(attempt(early));
}
readsEarly();

class Point {
	constructor(x, y) {
		this.x = x;
		this.y = y;
	}
}

class Box {
	constructor(n) {
		this.a = n;
		this.b = n;
		this.pt = new Point(n, n);
	}
	sum() {
		return this.pt.x + this.pt.y;
	}
	use(update) {
		const before = this.pt.x + this.pt.y;
		update(this);
		return before + this.pt.x + this.pt.y;
	}
}

function strip(box) {
	Error.captureStackTrace(box);
	box.p = 1.5;
	box.q = 2.5;
	for (const key of ["a", "b", "pt"]) delete box[key];
	Object.defineProperty(box, "stack", {
		value: 3.5,
		writable: true,
		enumerable: true,
		configurable: true,
	});
	return [box.k, box.l, box.m, box.n, box.p, box.q];
}

new Box(1).use(() => {});
new Box(1).sum();
const box = new Box(2);
try {
	console.log(box.use(strip));
} catch (error) {
	console.log(error.constructor.name);
}
console.log(JSON.stringify(box));

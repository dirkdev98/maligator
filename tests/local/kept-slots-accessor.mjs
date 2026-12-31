class Point {
	constructor(x, y) {
		this.x = x;
		this.y = y;
	}
}

class Box {
	constructor(n) {
		this.a = n;
		this.pt = new Point(n, n);
	}
	sum() {
		return this.a + this.pt.x + this.pt.y;
	}
}

const box = new Box(1);
console.log(box.sum());
let point = box.pt;
Object.defineProperty(box, "pt", {
	get() {
		return point;
	},
	set(value) {
		point = value;
	},
	enumerable: true,
	configurable: true,
});
console.log(box.sum());
box.pt = new Point(3, 4);
console.log(box.sum());

class Point {
	constructor(x, y) {
		this.x = x;
		this.y = y;
	}
}

class Shape {
	constructor(x) {
		this.point = new Point(x, x + 1);
	}
	read() {
		return this.point.x + this.point.y;
	}
}

function copy(target, source) {
	const keys = Object.keys(source);
	for (let i = 0; i < keys.length; i++) target[keys[i]] = source[keys[i]];
	return target;
}

const target = new Shape(1);
console.log(copy(target, new Shape(2)).read());
console.log(copy(target, { point: { x: 3, y: 4 } }).read());

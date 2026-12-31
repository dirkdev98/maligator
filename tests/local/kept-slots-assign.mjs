class Point {
	constructor(x, y) {
		this.x = x;
		this.y = y;
	}
}

class Shape {
	constructor(x) {
		this.point = new Point(x, x + 1);
		this.x = x;
	}
	read() {
		return this.point.x + this.point.y;
	}
}

const target = new Shape(1);
const source = new Shape(2);
console.log(Object.assign(target, source).read());
Reflect.set(source, "point", { x: 3, y: 4 });
console.log(Object.assign(target, source).read(), source.read());

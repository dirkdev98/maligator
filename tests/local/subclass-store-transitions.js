class Named {
	constructor(name) {
		this.name = name;
	}
}
class Square extends Named {
	constructor(side) {
		super("square");
		this.side = side;
	}
}
class Circle extends Named {
	constructor(radius) {
		super("circle");
		this.radius = radius;
	}
}
let intercepted = 0;
class Intercepting extends Named {
	set name(value) {
		intercepted++;
	}
}

const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
for (let index = 0; index < 2000; index++) {
	const square = new Square(index);
	const circle = new Circle(index);
	if (square.name !== "square" || circle.name !== "circle" || !own(circle, "name"))
		throw new Error("each instance gets its own name");
}
for (let index = 0; index < 4; index++)
	if (own(new Intercepting(index), "name")) throw new Error("the setter takes the name");
if (intercepted !== 4) throw new Error("the setter runs for each instance");

Object.defineProperty(Circle.prototype, "name", { value: "fixed", writable: false });
let refused;
try {
	new Circle(1);
} catch (error) {
	refused = error;
}
if (!(refused instanceof TypeError))
	throw new Error("a read-only name refuses the store");
if (new Square(1).name !== "square")
	throw new Error("the other subclass keeps its store");

console.log("subclass-store-transitions PASS");

// Loops over objects of several shapes, which have the same names in other places.
const layouts = {
	two: [(x, y) => ({ x, y }), (x, y) => ({ y, x })],
	sharedPrefix: [(x, y) => ({ x, y, a: 1 }), (x, y) => ({ x, y, b: 1 })],
	four: [
		(x, y) => ({ x, y }),
		(x, y) => ({ y, x }),
		(x, y) => ({ a: "a", x, y }),
		(x, y) => ({ y, b: "b", x }),
	],
	moreThanASiteKeeps: Array.from({ length: 9 }, (_, before) => (x, y) => {
		const object = {};
		for (let index = 0; index < before; index++) object[`before${index}`] = "before";
		object.x = x;
		object[`between${before}`] = "between";
		object.y = y;
		return object;
	}),
	grown: [
		(x, y) => ({ x, y }),
		(x, y) => {
			const object = { y };
			for (let index = 0; index < 30; index++) object[`extra${index}`] = "extra";
			object.x = x;
			return object;
		},
	],
	exotic: [
		(x, y) => ({ x, y }),
		(x, y) => Object.assign([], { y, x }),
		(x, y) => Object.assign(new Map(), { x, y }),
		(x, y) => Object.assign(/x/, { x, y }),
		(x, y) => Object.assign(() => {}, { y, x }),
		(x, y) => Object.assign(new Date(0), { x, y }),
	],
	getter: [
		(x, y) => ({ x, y }),
		(x, y) => ({ y, x }),
		(x, y) => ({
			y,
			get x() {
				return x;
			},
			set x(value) {
				x = value * 2;
			},
		}),
	],
	inherits: [
		(x, y) => ({ x, y }),
		(x, y) => ({ y, x }),
		(x, y) => ({ __proto__: { x }, y }),
	],
	prototypes: [
		(x, y) => ({ x, y }),
		(x, y) => {
			const object = { y, x };
			Object.create(object);
			return object;
		},
	],
	frozen: [(x, y) => ({ x, y }), (x, y) => ({ y, x }), (x, y) => Object.freeze({ y, x })],
	frozenAlike: [(x, y) => ({ x, y }), (x, y) => Object.freeze({ x, y })],
	lacks: [(x, y) => ({ x, y }), (x, y) => ({ y, x }), (_, y) => ({ y, z: 1 })],
	table: [
		(x, y) => ({ x, y }),
		(x, y) => {
			const object = { x, y };
			for (let index = 0; index < 100; index++) object[`entry${index}`] = "entry";
			delete object.entry50;
			return object;
		},
	],
	null: [(x, y) => ({ x, y }), (x, y) => ({ y, x }), () => null],
	number: [(x, y) => ({ x, y }), (x, y) => ({ y, x }), () => 7],
};

const loops = {
	reads(objects) {
		let total = 0;
		for (const object of objects) total += object.x * 3 + object.y;
		return total;
	},
	stores(objects) {
		for (const object of objects) {
			object.x = object.x + object.y;
			object.y = object.x * 0.5;
		}
		return loops.reads(objects);
	},
	storesOnly(objects) {
		for (let index = 0; index < objects.length; index++) objects[index].x = index + 0.5;
		return loops.reads(objects);
	},
	// The object of one turn is still read behind the test of the other.
	pairs(objects) {
		let total = 0;
		for (let index = 0; index < objects.length; index++) {
			const left = objects[index];
			const right = objects[objects.length - 1 - index];
			const x = left.x;
			const other = right.x;
			total += (x - other * 2) * 4 + left.y - right.y * 8;
		}
		return total;
	},
	// One of the names is read for some of the objects alone.
	branches(objects) {
		let total = 0;
		for (const object of objects) total += object.y > 20 ? object.x : 1;
		return total;
	},
	nested(objects) {
		let total = 0;
		for (let outer = 0; outer < objects.length; outer++) {
			const held = objects[outer];
			const y = held.y;
			for (let inner = 0; inner < objects.length; inner++)
				total += objects[inner].x * y + held.x;
		}
		return total;
	},
};

const attempt = (loop, objects) => {
	try {
		return loop(objects);
	} catch (error) {
		return error.constructor.name;
	}
};

// A site has met the shapes of one layout alone, so each has a process of its own.
const makes = layouts[process.env.LOOP_SHAPES];
for (const [name, loop] of Object.entries(loops)) {
	const answers = [];
	// The sites learn in the first rounds, each time with the next object first.
	for (let round = 0; round < 6; round++) {
		const objects = Array.from({ length: 23 }, (_, index) =>
			makes[(index + round) % makes.length](index + 1, index * 2),
		);
		answers.push(attempt(loop, objects), attempt(loops.reads, objects));
	}
	console.log(name, answers.join(" "));
}

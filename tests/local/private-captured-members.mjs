function makeReader(items) {
	class Reader {
		static readItem() {
			return items[1] + 1;
		}
	}
	function readStatic() {
		return Reader.readItem();
	}
	const dispatch = [() => readStatic()];
	return function invoke() {
		return dispatch[0]();
	};
}

globalThis.makeReader = makeReader;
const items = [1, 4];
const first = globalThis.makeReader(items);
const second = globalThis.makeReader([2, "x"]);
console.log(first(), second());
items.length = 1;
console.log(first(), second());
Object.defineProperty(items, 1, {
	get() {
		return { valueOf: () => 12 };
	},
});
console.log(first());

function receiver() {
	class Reader {
		static read() {
			return this.name;
		}
	}
	const table = [
		function () {
			return this.length;
		},
	];
	return () => [Reader.read(), table[0]()];
}
console.log(receiver()().join("/"));

function change(install) {
	class Reader {
		static read() {
			return 1;
		}
	}
	const read = () => Reader.read();
	const before = read();
	install(Reader);
	console.log(before, read());
}
let getterReads = 0;
change((cls) =>
	Object.defineProperty(cls, "read", {
		get() {
			getterReads++;
			return () => 2;
		},
	}),
);
console.log(getterReads);

function early(use) {
	const read = () => Reader.read();
	try {
		use(read);
	} catch (error) {
		console.log(error.name);
	}
	class Reader {
		static read() {
			return "ready";
		}
	}
	return read();
}
console.log(early((read) => read()));

function beforeAssignment(use) {
	let evaluated = 0;
	const read = () => table[0](++evaluated);
	try {
		use(read);
	} catch (error) {
		console.log(error.name, evaluated);
	}
	var table = [(value) => value];
	return read();
}
console.log(beforeAssignment((read) => read()));

function makeOps(n) {
	const ops = { add: (x) => n + x, sub: (x) => n - x };
	return (x) => ops.add(x);
}
globalThis.makeOps = makeOps;
console.log(globalThis.makeOps(2)(3), globalThis.makeOps(10)(-4));

function bothMembers(n) {
	const ops = { plus: (x) => n + x, minus: (x) => n - x };
	return (x) => [ops.plus(x), ops.minus(x)];
}
console.log(bothMembers(5)(1).join("/"));

function receiverMember(base) {
	const ops = {
		base,
		scale(x) {
			return this.base * x;
		},
	};
	return (x) => ops.scale(x);
}
console.log(receiverMember(3)(4));

function makeSpawner(n) {
	const ops = {
		spawn() {
			return () => n;
		},
	};
	return () => ops.spawn();
}
globalThis.makeSpawner = makeSpawner;
console.log(globalThis.makeSpawner(4)()(), globalThis.makeSpawner(9)()());

function arrowReceiver(base) {
	const ops = {
		base,
		bind() {
			return () => this.base;
		},
	};
	return () => ops.bind();
}
console.log(arrowReceiver(6)()());

function superArrow() {
	const ops = {
		self() {
			return () => super.valueOf();
		},
	};
	return () => typeof ops.self()().self;
}
console.log(superArrow()());

function makeIndexed(n) {
	const handlers = [() => n];
	return () => handlers["0"]();
}
globalThis.makeIndexed = makeIndexed;
console.log(globalThis.makeIndexed(5)(), globalThis.makeIndexed(8)());

function noncanonicalKeys(n) {
	const handlers = [() => n];
	return () => `${typeof handlers["00"]} ${typeof handlers["-0"]}`;
}
console.log(noncanonicalKeys(1)());

"use strict";
// A super getter's base is the current prototype of its home object: a class prototype,
// a class constructor for static getters, or an object literal. Each home is reparented
// partway through its reads, and the class prototype finally loses its prototype.
function report(name, rounds, read, mutate) {
	const counts = new Map();
	for (let i = 0; i < rounds; i++) {
		mutate(i);
		let result;
		try {
			result = read();
		} catch (error) {
			result = error.name;
		}
		counts.set(result, (counts.get(result) ?? 0) + 1);
	}
	console.log(name, [...counts].map(([key, n]) => key + "=" + n).join(" "));
}

function classHomes(rounds) {
	class Base {
		get label() {
			return "base";
		}
	}
	class Middle extends Base {
		get label() {
			return "middle>" + super.label;
		}
	}
	class Leaf extends Middle {
		get label() {
			return "leaf>" + super.label;
		}
	}
	class Other {
		get label() {
			return "other";
		}
	}
	const leaf = new Leaf();
	function read() {
		return leaf.label;
	}
	report("class", rounds, read, (i) => {
		if (i === rounds / 2) Object.setPrototypeOf(Leaf.prototype, Other.prototype);
		else if (i === rounds - 2) Object.setPrototypeOf(Leaf.prototype, null);
	});
}

function staticHomes(rounds) {
	class Base {
		static get label() {
			return "static-base";
		}
	}
	class Leaf extends Base {
		static get label() {
			return "static-leaf>" + super.label;
		}
	}
	const other = {
		get label() {
			return "static-other";
		},
	};
	function read() {
		return Leaf.label;
	}
	report("static", rounds, read, (i) => {
		if (i === rounds / 2) Object.setPrototypeOf(Leaf, other);
	});
}

function literalHomes(rounds) {
	const base = {
		get label() {
			return "literal-base";
		},
	};
	const other = {
		get label() {
			return "literal-other";
		},
	};
	const leaf = {
		__proto__: base,
		get label() {
			return "literal-leaf>" + super.label;
		},
	};
	function read() {
		return leaf.label;
	}
	report("literal", rounds, read, (i) => {
		if (i === rounds / 2) Object.setPrototypeOf(leaf, other);
	});
}

for (const homes of [classHomes, staticHomes, literalHomes]) homes(400);

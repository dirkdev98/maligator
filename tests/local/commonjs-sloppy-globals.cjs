function attempt(write) {
	try {
		return write();
	} catch (error) {
		return error.name;
	}
}

console.log(
	attempt(() => (assigned = 1)),
	attempt(() => ([destructured] = [2])),
	attempt(() => {
		for (looped of [3]);
		return looped;
	}),
	attempt(() => {
		with ({}) scoped = 4;
		return scoped;
	}),
	assigned + destructured + looped + scoped,
	Object.keys(globalThis).filter((name) =>
		/^(assigned|destructured|looped|scoped)$/.test(name),
	),
);
console.log(
	attempt(() => (undefined = 1)),
	attempt(() => (missing += 1)),
	attempt(() => {
		"use strict";
		return (strict = 1);
	}),
);

// One production call per Array method and callback, for `tests/fixtures/array-callbacks/main.c`, which reports the entry
// that each function named here was called through. The name says the method and the case.
"use strict";

import sloppy from "./array-callbacks-sloppy.cjs";

const values = [3, 1, 2];
const methods = Array.prototype;

/** Calls `callback` the way each builtin does, from a function that no builtin is. */
const replacements = {
	visit(callback) {
		return callback.call(undefined, this[0], 0, this);
	},
	fold(callback) {
		return callback.call(undefined, this[0], this[1], 1, this);
	},
	compare(callback) {
		return callback.call(undefined, this[0], this[1]);
	},
	from(source, callback) {
		return callback.call(undefined, source[0], 0);
	},
};

function replaced(object, method, replacement, run) {
	const builtin = object[method];
	object[method] = replacement;
	try {
		return run();
	} finally {
		object[method] = builtin;
	}
}

/** Passed on by a parameter, so nothing in the source says which function a builtin gets. */
const pass = (run, callback) => run(callback);

values.map(function map_selected(value) {
	return value;
});
values.filter(function filter_selected(value) {
	return value;
});
values.forEach(function forEach_selected(value) {
	return value;
});
values.some(function some_selected() {
	return false;
});
values.every(function every_selected() {
	return true;
});
values.find(function find_selected() {
	return false;
});
values.findIndex(function findIndex_selected() {
	return false;
});
values.findLast(function findLast_selected() {
	return false;
});
values.findLastIndex(function findLastIndex_selected() {
	return false;
});
values.flatMap(function flatMap_selected(value) {
	return value;
});
values.reduce(function reduce_selected(sum, value) {
	return sum + value;
}, 0);
values.reduceRight(function reduceRight_selected(sum, value) {
	return sum + value;
}, 0);
Array.from(values, function from_selected(value) {
	return value;
});
values.slice().sort(function sort_selected(left, right) {
	return left - right;
});
values.toSorted(function toSorted_selected(left, right) {
	return left - right;
});

pass(
	(callback) => values.map(callback),
	function map_unknown(value) {
		return value;
	},
);
pass(
	(callback) => values.filter(callback),
	function filter_unknown(value) {
		return value;
	},
);
pass(
	(callback) => values.forEach(callback),
	function forEach_unknown(value) {
		return value;
	},
);
pass(
	(callback) => values.some(callback),
	function some_unknown() {
		return false;
	},
);
pass(
	(callback) => values.every(callback),
	function every_unknown() {
		return true;
	},
);
pass(
	(callback) => values.find(callback),
	function find_unknown() {
		return false;
	},
);
pass(
	(callback) => values.findIndex(callback),
	function findIndex_unknown() {
		return false;
	},
);
pass(
	(callback) => values.findLast(callback),
	function findLast_unknown() {
		return false;
	},
);
pass(
	(callback) => values.findLastIndex(callback),
	function findLastIndex_unknown() {
		return false;
	},
);
pass(
	(callback) => values.flatMap(callback),
	function flatMap_unknown(value) {
		return value;
	},
);
pass(
	(callback) => values.reduce(callback, 0),
	function reduce_unknown(sum, value) {
		return sum + value;
	},
);
pass(
	(callback) => values.reduceRight(callback, 0),
	function reduceRight_unknown(sum, value) {
		return sum + value;
	},
);
pass(
	(callback) => Array.from(values, callback),
	function from_unknown(value) {
		return value;
	},
);
pass(
	(callback) => values.slice().sort(callback),
	function sort_unknown(left, right) {
		return left - right;
	},
);
pass(
	(callback) => values.toSorted(callback),
	function toSorted_unknown(left, right) {
		return left - right;
	},
);

const proxied = (callback) => new Proxy(callback, {});
values.map(
	proxied(function map_proxied(value) {
		return value;
	}),
);
values.filter(
	proxied(function filter_proxied(value) {
		return value;
	}),
);
values.forEach(
	proxied(function forEach_proxied(value) {
		return value;
	}),
);
values.some(
	proxied(function some_proxied() {
		return false;
	}),
);
values.every(
	proxied(function every_proxied() {
		return true;
	}),
);
values.find(
	proxied(function find_proxied() {
		return false;
	}),
);
values.findIndex(
	proxied(function findIndex_proxied() {
		return false;
	}),
);
values.findLast(
	proxied(function findLast_proxied() {
		return false;
	}),
);
values.findLastIndex(
	proxied(function findLastIndex_proxied() {
		return false;
	}),
);
values.flatMap(
	proxied(function flatMap_proxied(value) {
		return value;
	}),
);
values.reduce(
	proxied(function reduce_proxied(sum, value) {
		return sum + value;
	}),
	0,
);
values.reduceRight(
	proxied(function reduceRight_proxied(sum, value) {
		return sum + value;
	}),
	0,
);
Array.from(
	values,
	proxied(function from_proxied(value) {
		return value;
	}),
);
values.slice().sort(
	proxied(function sort_proxied(left, right) {
		return left - right;
	}),
);
values.toSorted(
	proxied(function toSorted_proxied(left, right) {
		return left - right;
	}),
);

const { visit, fold, compare, from } = replacements;
// Locked primordials refuse the replacement.
const replaceable = Object.getOwnPropertyDescriptor(methods, "map").writable;
let calls = 0;
const counted = function replaced_callback(...all) {
	calls++;
	return all.length;
};
const reportReplaced = (object, method, replacement, run) => {
	if (!replaceable) return;
	calls = 0;
	const result = replaced(object, method, replacement, run);
	console.log(`${method} replaced: ${calls} call with ${result} arguments`);
};
for (const [method, replacement] of [
	["map", visit],
	["filter", visit],
	["forEach", visit],
	["some", visit],
	["every", visit],
	["find", visit],
	["findIndex", visit],
	["findLast", visit],
	["findLastIndex", visit],
	["flatMap", visit],
	["reduce", fold],
	["reduceRight", fold],
	["sort", compare],
	["toSorted", compare],
])
	reportReplaced(methods, method, replacement, () => values[method](counted));
for (const method of ["from", "fromAsync"])
	reportReplaced(Array, method, from, () => Array[method](values, counted));

// What a function observes of its call decides which entries it has.
values.map(function map_readsThree(value, index, array) {
	return array[index] === value;
});
values.map(function map_readsArguments() {
	return arguments.length;
});
values.map(function map_rest(...all) {
	return all.length;
});
values.reduce(function reduce_readsFour(all, value, index, array) {
	return array.length + index;
}, 0);
values.map(
	function map_bound(value) {
		return value + this.by;
	}.bind({ by: 1 }),
);
["a", "b"].reduce(function reduce_strings(all, value) {
	return all + value;
});
[1, "b"].reduce(function reduce_mixed(all, value) {
	return all + value;
}, 0);
values.reduce(function reduce_index(sum, value, index) {
	return sum + value * index;
}, 0);
[{ at: 2 }, { at: 1 }].sort(function sort_fields(left, right) {
	return left.at - right.at;
});
values.map(async function map_async(value) {
	return value;
});
values.map(function* map_generator(value) {
	yield value;
});
values.map(sloppy.visit);
sloppy.sorted(values);
new Float64Array(values).map(function typed_map(value) {
	return value * 2;
});
new Float64Array(values).reduce(function typed_reduce(sum, value) {
	return sum + value;
}, 0);

(async () => {
	await Array.fromAsync(values, function fromAsync_selected(value) {
		return value;
	});
	await pass(
		(callback) => Array.fromAsync(values, callback),
		function fromAsync_unknown(value) {
			return value;
		},
	);
	await Array.fromAsync(
		values,
		proxied(function fromAsync_proxied(value) {
			return value;
		}),
	);
})();

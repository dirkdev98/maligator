function siftUp(values, at) {
	while (at > 0) {
		const parent = (at - 1) >> 1;
		if (values[parent] <= values[at]) break;
		const above = values[parent];
		values[parent] = values[at];
		values[at] = above;
		at = parent;
	}
}

for (let run = 0; run < 3; run++) {
	const heap = [20, 50, 40, 30, 10];
	siftUp(heap, heap.length - 1);
	console.log(heap.join(","));
}

const words = ["20", "50", "40", "30", "3"];
siftUp(words, words.length - 1);
console.log(words.join(","));

const bigs = [20n, 50n, 40n, 30n, 10n];
siftUp(bigs, bigs.length - 1);
console.log(bigs.join(","));

const inherited = [20, 50, 40, 30];
inherited.length = 5;
const prototype = Object.create(Array.prototype);
Object.defineProperty(prototype, 4, {
	get() {
		console.log("read inherited");
		return 10;
	},
	set(value) {
		console.log("write inherited", value);
		inherited.length = 3;
	},
});
Object.setPrototypeOf(inherited, prototype);
siftUp(inherited, 4);
console.log(inherited.length, inherited.slice(0, 3).join(","));

const frozen = Object.freeze([20, 50, 40, 30, 10]);
try {
	siftUp(frozen, frozen.length - 1);
} catch (error) {
	console.log(error.name, frozen.join(","));
}

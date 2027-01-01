function populate(table, dst, src, width) {
	for (let j = 0; j < width; j++) table[dst][j] = table[src][j] * 2;
}

for (let run = 0; run < 3; run++) {
	const matrix = [
		[0, 0, 0, 0],
		[1, 2.5, 3, 4],
	];
	populate(matrix, 0, 1, 4);
	console.log(matrix[0].join(","));
}

const self = [];
self.push(self, [1, 2.5, 3, 4]);
try {
	populate(self, 0, 1, 4);
} catch (error) {
	console.log(error.name, self[0], self[1].join(","));
}

const rows = [
	[0, 0, 0, 0],
	[1, 2, 3, 4],
];
const outer = new Proxy(rows, {
	get(target, key, receiver) {
		if (key === "1") {
			console.log("read row");
			if (rows[0][1]) rows[1].length = 1;
		}
		return Reflect.get(target, key, receiver);
	},
});
populate(outer, 0, 1, 4);
console.log(rows[0].join(","));

function copyThrough(table, dst, src, last) {
	for (let j = 0; j <= last; j++) table[dst][j] = table[src][j] * 2;
}

const extension = [
	[0, 0],
	[1, 2, 3],
];
copyThrough(extension, 0, 1, 2);
console.log(extension[0].length, extension[0].join(","));

const frozen = [Object.freeze([0, 0]), [1, 2]];
try {
	copyThrough(frozen, 0, 1, 1);
} catch (error) {
	console.log(error.name, frozen[0].join(","));
}

const key = {
	[Symbol.toPrimitive]() {
		console.log("convert row key");
		return 1;
	},
};
populate(
	[
		[0, 0],
		[1, 2],
	],
	0,
	key,
	2,
);

const changing = [
	[0, 0, 0],
	[
		1,
		{
			valueOf() {
				changing[1] = [5, 6, 7];
				return 2;
			},
		},
		3,
	],
];
populate(changing, 0, 1, 3);
console.log(changing[0].join(","));

const sparse = new Array(2);
sparse[0] = [0, 0];
const inherited = sparse.map((row) => row);
let rowReads = 0;
Object.setPrototypeOf(
	inherited,
	Object.create(Array.prototype, {
		1: {
			get() {
				rowReads++;
				return [rowReads, rowReads + 1];
			},
		},
	}),
);
populate(inherited, 0, 1, 2);
console.log("inherited row", rowReads, inherited[0].join(","));

const suffix = Object.setPrototypeOf(
	[],
	Object.create(Array.prototype, {
		0: {
			get() {
				throw new Error("read past the end of the array");
			},
		},
	}),
);
const target = {
	offset: 2,
	add(first, ...rest) {
		return this.offset + first + rest.length;
	},
};
let total = 0;
for (let i = 0; i < 4; i++) total += target.add(i, ...suffix);
console.log(total);

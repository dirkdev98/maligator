function total(row) {
	return row.a + row.b + row.c + row.d + row.tail;
}
globalThis.total = total;

const make = (prototype) =>
	Object.assign(Object.create(prototype), { a: 2, b: 3, c: 4, d: 5 });
const prototype = { tail: Number(process.env.NUMBER_LAYOUT_TAIL) };
const old = make({ tail: 1 });
const row = make(prototype);
console.log(globalThis.total(old), globalThis.total(old));
row.extra = true;
console.log(row.tail);
globalThis.__mal_reset_perf_stats?.();
console.log(globalThis.total(row));
prototype.tail++;
console.log(globalThis.total(row));
Object.defineProperty(row, "tail", {
	get() {
		this.a++;
		return 17;
	},
});
console.log(globalThis.total(row), row.a);

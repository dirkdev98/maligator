const count = Number(process.argv[3]);
const values = [];
for (let i = 0; i < count; i++) values.push(i & 1 ? Promise.resolve(i) : i);
const iterator = values.values();
const next = iterator.next;
if (process.argv[2] === "forwarded") {
	iterator.next = function () {
		return next.call(this);
	};
}
let sum = 0;
for await (const value of iterator) sum += value;
console.log(sum);

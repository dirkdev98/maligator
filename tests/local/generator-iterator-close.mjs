const forwarded = process.argv[2] === "forwarded";
const count = Number(process.argv[3]);
let closes = 0;
let wrappers = 0;
function* source(value) {
	try {
		yield value;
	} finally {
		closes++;
		yield -value;
	}
}
const close = source.prototype.return;
function forward(...args) {
	if (args.length !== 0) throw new Error("IteratorClose arguments");
	wrappers++;
	return close.call(this);
}
let total = 0;
for (let i = 1; i <= count; i++) {
	const generator = source(i);
	generator.return = forwarded ? forward : close;
	for (const first of generator) {
		total += first;
		break;
	}
	if (!generator.next().done) throw new Error("finally did not finish");
}
console.log(total, closes, wrappers);

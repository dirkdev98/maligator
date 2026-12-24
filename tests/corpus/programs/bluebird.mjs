import P from "bluebird";
console.log(
	await P.map([1, 2, 3], (x) => P.delay(1).then(() => x * 2)),
	P.resolve(1) instanceof P,
);

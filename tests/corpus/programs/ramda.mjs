import * as R from "ramda";
console.log(R.pipe(R.map(R.inc), R.sum)([1, 2, 3]), R.path(["a", "b"], { a: { b: 3 } }));

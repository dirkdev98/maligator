import _ from "lodash";
console.log(
	_.chunk([1, 2, 3, 4], 2),
	_.camelCase("foo bar"),
	_.merge({ a: { b: 1 } }, { a: { c: 2 } }),
	_.template ? "t" : "",
);

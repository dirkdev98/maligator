import { groupBy, debounce, cloneDeep } from "lodash-es";
console.log(
	groupBy([1.2, 1.3, 2.1], Math.floor),
	typeof debounce,
	cloneDeep(new Map([[1, { a: 1 }]])),
);

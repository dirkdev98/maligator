import { from, map, filter, lastValueFrom, toArray } from "rxjs";
console.log(
	await lastValueFrom(
		from([1, 2, 3, 4]).pipe(
			filter((x) => x % 2 === 0),
			map((x) => x * x),
			toArray(),
		),
	),
);

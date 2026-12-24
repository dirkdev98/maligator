import * as v from "valibot";
console.log(
	v.safeParse(v.object({ a: v.pipe(v.string(), v.email()) }), { a: "x" }).issues?.[0]
		.message,
);

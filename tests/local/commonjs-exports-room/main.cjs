"use strict";
const found =
	process.env.EXPORTS_CASE === "many" ? require("./many.cjs") : require("./few.cjs");
console.log(Object.keys(found).join());
console.log(
	Object.values(found)
		.map((value) => value?.name ?? value)
		.join(),
);

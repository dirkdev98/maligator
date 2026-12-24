import * as p from "prettier";
console.log(await p.format("a( 1,2 )", { parser: "babel" }));

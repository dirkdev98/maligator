import { pack, unpack } from "msgpackr";
console.log(unpack(pack({ a: [1, "x", null], d: new Date(0) })));

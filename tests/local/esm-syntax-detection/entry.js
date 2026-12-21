import { createHash } from "node:crypto";
import commonjs from "./commonjs.js";
import { leaf, leafThis } from "./module-leaf.js";
import typed from "./typed-leaf.ts";
import "./redeclared-wrapper.js";

console.log(
	"entry goal:",
	typeof require,
	typeof module,
	import.meta.url.endsWith("/entry.js"),
);
console.log("digest:", createHash("sha256").update("a").digest("hex"));
console.log("imported module syntax:", leaf, leafThis);
console.log("CommonJS stays CommonJS:", commonjs.thisIsExports, commonjs.sloppy);
console.log("required module syntax:", commonjs.required.value);
console.log("TypeScript module syntax:", typed);
console.log("redeclared wrapper name:", ...globalThis.redeclaredWrapper);
await import("./top-level-await.js");
console.log("top-level await only:", globalThis.awaitedLeaf);

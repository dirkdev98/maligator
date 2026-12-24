import { transform } from "esbuild";
console.log((await transform("let a: number = 1", { loader: "ts" })).code);

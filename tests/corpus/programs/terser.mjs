import { minify } from "terser";
console.log((await minify("function f(a){return a+1} console.log(f(1))")).code);

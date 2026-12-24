import * as b from "@babel/core";
console.log(b.transformSync("let a = 1", { configFile: false, babelrc: false }).code);

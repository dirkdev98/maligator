import { parse } from "acorn";
console.log(parse("let a=1", { ecmaVersion: 2025 }).body[0].type);

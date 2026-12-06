import { inspect } from "node:util";

const calls = 1000;
let last;
for (let i = 0; i < calls; i++) last = inspect(i % 2 === 0 ? i : "caf\xe9 it's");
console.log(`inspect-calls=${calls} last=${last}`);

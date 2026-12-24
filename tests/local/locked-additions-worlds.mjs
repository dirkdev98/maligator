// Where an addition to a built-in shows: the realm and the isolate that made it.
import { runInContext, createContext, runInThisContext } from "node:vm";
import { Worker } from "node:worker_threads";

Math.main = 1;
Reflect.main = () => 1;
Error.main = {};

const worker = new Worker(new URL("./locked-additions-worker.mjs", import.meta.url));
console.log("worker: " + (await new Promise((take) => worker.once("message", take))));
await worker.terminate();
console.log("main after the worker: " + typeof Math.worker);

const context = createContext({ outer: Math });
const inside = "[typeof Math.main, typeof outer.main, typeof Math.context].join()";
console.log("context: " + runInContext(inside, context));
runInContext("Math.context = 1; outer.fromContext = 2;", context);
console.log("context after: " + runInContext(inside, context));
console.log("main after the context: " + [typeof Math.context, Math.fromContext]);

console.log("this context: " + runInThisContext("Math.script = 3; Math.main"));
console.log("direct eval: " + eval("Math.direct = 4; Math.script"));
console.log("function: " + new Function("return Math.direct + Math.main")());
console.log("order: " + Object.keys(Math));

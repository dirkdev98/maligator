import { createWorkerUrl } from "maligator:workers";
import { reportFailures } from "./parent.mjs";

// Reading the method links Node's `process` without listening to anything.
if (typeof process.on !== "function") throw new Error("process.on is missing");
await reportFailures(createWorkerUrl("./listening-worker.mjs", import.meta.url));

import { createWorkerUrl } from "maligator:workers";
import { reportFailures } from "./parent.mjs";

await reportFailures(createWorkerUrl("./worker.mjs", import.meta.url));

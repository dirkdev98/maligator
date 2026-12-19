/**
 * A Node process that loads what the PoC CLI loads before its first compile and
 * then exits: the driver, scheduler and trace modules the CLI imports after parsing
 * arguments, and the job handler the coordinator imports for its first in-process
 * job. Like the CLI it enables Node's bytecode cache first. Prints the time since
 * process start at which every module had evaluated.
 */
import { enableCompileCache } from "node:module";

enableCompileCache();
await Promise.all([
	import("../../../src/driver/build.ts"),
	import("../../../src/driver/trace.ts"),
	import("../../../src/compiler/diagnostics.ts"),
	import("../../../src/driver/pool.ts"),
	import("../../../src/driver/job.ts"),
]);
console.log(JSON.stringify({ readyMs: performance.now() }));

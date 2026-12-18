// The test reaches this entry through a bin link and its packages through links
// into a store, as pnpm lays them out.
import { createRequire } from "node:module";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import consumer from "consumer";
import * as consumerEsm from "consumer/esm";
import cjsCounter from "counter-cjs";
import * as esmCounter from "counter-esm";
import { local } from "./local.mjs";

const require = createRequire(import.meta.url);
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const relative = (file) => path.relative(root, file);
const relativeUrl = (url) => relative(fileURLToPath(url));

console.log("entry", relativeUrl(import.meta.url), local);
console.log(
	"cjs one instance",
	cjsCounter === consumer.counter,
	cjsCounter === require("counter-cjs"),
);
console.log(
	"cjs count",
	cjsCounter.next(),
	consumer.counter.next(),
	require("counter-cjs").next(),
);
console.log("cjs __filename", relative(cjsCounter.filename), relative(consumer.filename));
console.log("require.resolve", relative(require.resolve("counter-cjs")));
console.log("esm one instance", esmCounter.bump === consumerEsm.bump);
esmCounter.bump();
consumerEsm.bump();
console.log("esm count", esmCounter.count, consumerEsm.count);
console.log(
	"esm import.meta.url",
	relativeUrl(esmCounter.url),
	relativeUrl(consumerEsm.url),
);
console.log(
	"stack",
	cjsCounter.stack.split("\n")[1].includes(path.join("store", "counter-cjs", "index.js")),
);

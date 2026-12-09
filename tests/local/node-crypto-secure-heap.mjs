// secureHeapUsed reports an unused secure heap, as Node does without --secure-heap.
import crypto from "node:crypto";

const usage = crypto.secureHeapUsed();
console.log(crypto.secureHeapUsed.name, crypto.secureHeapUsed.length);
console.log(Object.keys(usage).join(" "), Object.values(usage).join(" "));
console.log(crypto.secureHeapUsed() !== usage);

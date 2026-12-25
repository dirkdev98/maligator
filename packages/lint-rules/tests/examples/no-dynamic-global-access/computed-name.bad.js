// The names come from data, which hides which globals the program reads, so the build
// keeps every one.
const required = "setTimeout queueMicrotask".split(" ");
console.log(...required.map((name) => typeof globalThis[name] === "function"));

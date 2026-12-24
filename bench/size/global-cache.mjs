// How TypeScript emits `globalThis.cache ??= 1` for older targets.
var _a;
(_a = globalThis).cache ?? (_a.cache = 1);
console.log(globalThis.cache);

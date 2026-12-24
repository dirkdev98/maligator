import fg from "fast-glob";
console.log((await fg("data/*.txt")).sort());

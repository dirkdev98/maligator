import { glob } from "glob";
console.log((await glob("data/*.txt")).sort());

import { execa } from "execa";
console.log((await execa("echo", ["hi"])).stdout);

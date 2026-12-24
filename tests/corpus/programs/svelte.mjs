import { compile } from "svelte/compiler";
console.log(compile("<p>hi</p>", { generate: "server" }).js.code.length > 100);

import { h } from "preact";
import r from "preact-render-to-string";
console.log(r(h("p", { class: "a" }, "x")));

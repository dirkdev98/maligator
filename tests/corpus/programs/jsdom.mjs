import { JSDOM } from "jsdom";
console.log(new JSDOM("<p>hi</p>").window.document.querySelector("p").textContent);

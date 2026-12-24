import { H3 } from "h3";
const a = new H3();
a.get("/a", () => ({ ok: 1 }));
console.log(await (await a.request("/a")).text());

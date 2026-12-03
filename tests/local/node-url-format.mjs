import { format } from "node:url";

console.log(format({ protocol: "https:", host: "example.test", pathname: "/items" }));

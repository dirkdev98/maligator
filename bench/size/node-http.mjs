import { createServer } from "node:http";

const server = createServer((request, response) => response.end("ok"));
console.log(typeof server.listen);

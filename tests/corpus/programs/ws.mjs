import { WebSocketServer, WebSocket } from "ws";
const s = new WebSocketServer({ port: 0 });
s.on("connection", (c) => c.on("message", (m) => c.send("echo " + m)));
await new Promise((r) => s.once("listening", r));
const c = new WebSocket("ws://127.0.0.1:" + s.address().port);
c.on("open", () => c.send("hi"));
c.on("message", (m) => {
	console.log(String(m));
	c.close();
	s.close();
});

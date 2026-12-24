import { Server } from "socket.io";
import { io } from "socket.io-client";
const s = new Server(0);
s.on("connection", (k) => k.emit("m", 1));
const p = s.httpServer.address().port;
const c = io("http://127.0.0.1:" + p);
c.on("m", (v) => {
	console.log("got", v);
	c.close();
	s.close();
});

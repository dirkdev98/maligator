import net from "node:net";
import { serve } from "maligator:http";

// Fixture for tests/native/accept-exhaustion.test.ts. Both listeners share the descriptor
// budget the test lowers, so idle connections exhaust it for both accept loops at once. The
// HTTP route answers with the process's CPU time so far, in microseconds.
const echo = net.createServer((socket) => {
	socket.on("data", (chunk) => socket.end(chunk));
	socket.on("error", () => {});
});
echo.listen(0, "127.0.0.1", () => {
	const http = serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch() {
			const { user, system } = process.cpuUsage();
			return new Response(String(user + system));
		},
	});
	console.log(`PORTS ${http.port} ${echo.address().port}`);
});

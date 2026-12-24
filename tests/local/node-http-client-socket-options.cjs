// setNoDelay() and setSocketKeepAlive() reach the request's socket once it is connected,
// whether the program calls them before that or after.
const http = require("node:http");
const net = require("node:net");

const server = http.createServer((request, response) => response.end("done"));

server.listen(0, "127.0.0.1", () => {
	const { port } = server.address();
	const request = http.request({
		port,
		host: "127.0.0.1",
		createConnection(options) {
			const socket = net.connect(options);
			for (const method of ["setNoDelay", "setKeepAlive"]) {
				const original = socket[method];
				socket[method] = function (...args) {
					console.log(method, args.join(), "connecting:", socket.connecting);
					return original.apply(this, args);
				};
			}
			return socket;
		},
	});
	console.log(request.setNoDelay(true), request.setSocketKeepAlive(true, 5000));
	request.on("socket", (socket) => {
		console.log("socket");
		socket.on("connect", () => {
			console.log("connect");
			request.setNoDelay(false);
			request.end();
		});
	});
	request.on("response", (response) => {
		console.log("response");
		response.resume();
		response.on("end", () => server.close(() => console.log("closed")));
	});
});

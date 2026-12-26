import { createServer, request } from "node:http";

const server = createServer((incoming, response) =>
	response.end(incoming.headers.authorization ?? "no authorization"),
);
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const { port } = server.address();

function exchange(input, options, mutate) {
	return new Promise((resolve, reject) => {
		const outgoing = request(input, options);
		const rendered = { beforeEnd: outgoing.headersSent };
		outgoing.on("error", reject);
		outgoing.on("response", (response) => {
			let body = "";
			response.setEncoding("utf8");
			response.on("data", (chunk) => (body += chunk));
			response.on("end", () => resolve({ ...rendered, received: body }));
		});
		mutate?.(outgoing);
		outgoing.end();
		rendered.afterEnd = outgoing.headersSent;
	});
}

const target = { host: "127.0.0.1", port };
const cases = {
	async option() {
		console.log((await exchange({ ...target, auth: "user:pässword" })).received);
		console.log((await exchange({ ...target, auth: "" })).received);
	},
	async explicit() {
		const headers = { Authorization: "Bearer token" };
		console.log((await exchange({ ...target, auth: "user:secret", headers })).received);
	},
	async url() {
		const url = `http://us%20er:p%40ss@127.0.0.1:${port}/`;
		console.log((await exchange(url)).received);
		console.log((await exchange(`http://user@127.0.0.1:${port}/`)).received);
		console.log((await exchange(url, { auth: "option:wins" })).received);
	},
	async head() {
		console.log(
			JSON.stringify(
				await exchange({ ...target, auth: "user:secret" }, undefined, (outgoing) =>
					outgoing.setHeader("Authorization", "Bearer updated"),
				),
			),
		);
	},
};
try {
	await cases[process.env.MAL_TEST_HTTP_AUTH_CASE]();
} finally {
	server.close();
}

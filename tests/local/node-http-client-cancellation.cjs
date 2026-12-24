const transport =
	process.env.HTTP_CANCEL_TLS === "1" ? require("node:https") : require("node:http");
const options = {
	host: process.env.HTTP_CANCEL_TLS === "1" ? "localhost" : "127.0.0.1",
	port: Number(process.env.HTTP_CANCEL_PORT),
	agent: false,
};
const reason = new Error("cancel transfer");

function trace(label, opts, start) {
	return new Promise((resolve) => {
		const events = [];
		const req = transport.request({ ...options, ...opts });
		const record = (event) =>
			events.push(event + "(" + Number(req.destroyed) + Number(req.aborted) + ")");
		record("init");
		req.on("socket", () => record("socket"));
		req.on("abort", () => record("abort"));
		req.on("error", (e) =>
			record(
				e === reason
					? "reason"
					: e.name +
							"/" +
							e.code +
							"/" +
							e.message +
							(e.cause === reason ? "/cause" : ""),
			),
		);
		req.on("close", () => {
			record("close");
			setImmediate(() => {
				console.log(label + " " + events.join(" "));
				resolve();
			});
		});
		start(req, record);
	});
}

async function cancel(label, action, when) {
	const controller = new AbortController();
	if (when === "pre") controller.abort(reason);
	await trace(label, { signal: controller.signal }, (req, record) => {
		const stop = () => {
			if (action === "abort") {
				req.abort();
				req.abort();
			} else if (action === "signal") controller.abort(reason);
			else if (action === "destroy") req.destroy();
			else {
				req.destroy(reason);
				req.destroy(new Error("ignored"));
			}
			record("called");
		};
		if (when === "before") stop();
		if (when === "socket") req.once("socket", stop);
		if (when === "connect") req.once("socket", (socket) => socket.once("connect", stop));
		req.end();
	});
}

async function timeout(mode) {
	const opts = mode === "option" ? { timeout: 30 } : {};
	await trace(mode, opts, (req, record) => {
		const configure = () => req.setTimeout(30, () => record("callback"));
		if (mode === "before") configure();
		req.on("socket", (socket) => {
			record("assigned-" + socket.timeout);
			socket.on("timeout", () => record("socket-timeout"));
			socket.once("connect", () => {
				record("connected-" + socket.timeout);
				if (mode === "after") configure();
			});
		});
		req.on("timeout", () => {
			record("timeout-" + req.timeout);
			req.setTimeout(0);
			req.end();
		});
		req.on("response", (response) => {
			response.on("data", (chunk) => record(chunk.toString()));
		});
	});
}

(async () => {
	await cancel("pre-signal", "signal", "pre");
	await cancel("sync-signal", "signal", "before");
	await cancel("connect-signal", "signal", "connect");
	await cancel("sync-abort", "abort", "before");
	await cancel("socket-abort", "abort", "socket");
	await cancel("socket-destroy", "destroy", "socket");
	await cancel("connect-destroy-error", "error", "connect");
	await trace("peer-close", { path: "/hangup" }, (req) => req.end());
	await trace("response-destroy", { path: "/partial" }, (req, record) => {
		req.once("response", (response) => {
			response.on("aborted", () => record("response-aborted"));
			response.on("error", (error) =>
				record(error === reason ? "response-error" : "wrong-error"),
			);
			response.on("close", () => record("response-close"));
			response.destroy(reason);
			record("called");
		});
		req.end();
	});
	await trace("end-after-destroy", {}, (req, record) => {
		req.flushHeaders();
		req.destroy(reason);
		req.end(() => record("end-callback"));
		record(`ended ${req.writableEnded} ${req.writableFinished}`);
	});
	for (const mode of ["option", "before", "after"]) await timeout(mode);
	await trace("timeout-destroy", { timeout: 30 }, (req, record) => {
		req.once("timeout", () => {
			record("timeout");
			req.destroy(reason);
		});
	});
	await trace("rearm", {}, (req, record) => {
		req.once("socket", (socket) => {
			let count = 0;
			req.setTimeout(30);
			socket.on("timeout", () => {
				record("socket-timeout");
				if (++count === 1) req.setTimeout(30);
				else req.end();
			});
		});
		req.on("timeout", () => record("request-timeout"));
	});
	const agent = new transport.Agent({ maxSockets: 1 });
	try {
		const held = transport.request({ ...options, agent });
		await new Promise((resolve) => held.once("socket", resolve));
		await trace("queued-abort", { agent }, (req, record) => {
			held.on("close", () => record("first-close"));
			req.on("abort", () => held.end());
			req.end();
			req.abort();
			record("called");
		});
	} finally {
		agent.destroy();
	}
	console.log("done");
})();

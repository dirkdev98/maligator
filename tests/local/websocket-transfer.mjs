const ws = new WebSocket(process.env.WS_URL);
const mode = process.env.WS_CASE;
ws.binaryType = "arraybuffer";
let queued = 0;
ws.onopen = () => {
	console.log("open", ws.extensions);
	if (mode === "slow" || mode === "limit") {
		const part = new Uint8Array(512 * 1024);
		for (let i = 0; i < (mode === "slow" ? 16 : 40) && ws.readyState === 1; i++) {
			part[0] = i;
			ws.send(part);
			queued++;
		}
		console.log("queued", queued, ws.bufferedAmount);
	}
};
ws.onmessage = ({ data }) => {
	if (data === "done") {
		console.log("drained", ws.bufferedAmount);
		ws.close(1000);
	} else {
		const previous = ws.bufferedAmount;
		ws.send(data);
		console.log(
			"echo",
			typeof data,
			typeof data === "string" ? data.length : data.byteLength,
			ws.bufferedAmount - previous,
		);
	}
};
ws.onerror = () => console.log("error");
ws.onclose = ({ code, wasClean }) => console.log("close", code, wasClean);

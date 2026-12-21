export function listen(port, receive) {
	port.addEventListener("message", (event) => receive(event.data));
}

export function signal(gate, index) {
	Atomics.store(gate, index, 1);
	Atomics.notify(gate, index);
}

export function wait(gate, index) {
	if (Atomics.wait(gate, index, 0, 10_000) === "timed-out") {
		throw new Error(`The peer did not signal gate ${index}`);
	}
}

export function observe(port, count) {
	const trace = [];
	let timer;
	let messages = 0;
	let checkpoints = 0;
	let observers = 0;
	return new Promise((resolve) => {
		function mark(label) {
			const entry = `${label}:${messages}/${checkpoints}`;
			if (label === "handler timer") timer = entry;
			else trace.push(entry);
			if (++observers === 4 && checkpoints === count)
				resolve([...trace, timer].join(" "));
		}
		setImmediate(() => setImmediate(() => mark("next check")));
		listen(port, (value) => {
			if (typeof value !== "number") return;
			if (value !== messages || value !== checkpoints) {
				throw new Error(`Out of order: message ${value} at ${messages}/${checkpoints}`);
			}
			messages++;
			Promise.resolve().then(() => {
				checkpoints++;
				if (observers === 4 && checkpoints === count)
					resolve([...trace, timer].join(" "));
			});
			if (value === 0) {
				setImmediate(() => {
					mark("handler immediate");
					setImmediate(() => mark("nested immediate"));
				});
				setTimeout(() => mark("handler timer"), 0);
			}
		});
	});
}

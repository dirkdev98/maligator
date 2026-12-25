import {
	AsyncLocalStorage,
	createHook,
	executionAsyncId,
	triggerAsyncId,
} from "node:async_hooks";

const scenario = process.env.MAL_TIMER_REFRESH_SCENARIO;
const collectGarbage = globalThis.__mal_collect_garbage ?? globalThis.gc;

function elapse(ms) {
	const deadline = performance.now() + ms;
	while (performance.now() < deadline) {}
}

if (scenario === "expired") {
	const storage = new AsyncLocalStorage();
	const initial = storage.run("original", () =>
		setTimeout(onTimeout, 30, { value: "kept" }, 17),
	);
	const firstId = Number(initial);
	let fires = 0;
	let refreshTrigger;
	const restarts = [];
	const hooks = createHook({
		init(id, type, trigger, resource) {
			if (type === "Timeout" && resource === initial) restarts.push([id, trigger]);
		},
	}).enable();

	function onTimeout(value, count) {
		fires++;
		console.log("callback", this === initial, value.value, count, storage.getStore());
		if (fires === 1) {
			setImmediate(() =>
				storage.run("refresh", () => {
					collectGarbage();
					refreshTrigger = executionAsyncId();
					console.log("expired ref", initial.hasRef());
					console.log(
						"rearmed",
						initial.refresh() === initial,
						Number(initial) !== firstId,
					);
					console.log("unref", initial.unref() === initial, initial.hasRef());
					console.log("ref", initial.ref() === initial, initial.hasRef());
					setTimeout(() => console.log("before original delay"), 1);
				}),
			);
		} else {
			const [id, trigger] = restarts[0] ?? [];
			console.log(
				"new resource",
				restarts.length,
				id === executionAsyncId(),
				trigger === refreshTrigger && trigger === triggerAsyncId(),
				id === Number(initial),
			);
			hooks.disable();
		}
	}
} else if (scenario === "constructed") {
	const template = setTimeout(() => {}, 10000);
	const Timeout = template.constructor;
	clearTimeout(template);
	let fires = 0;
	const timer = new Timeout(
		function (value) {
			console.log("constructed callback", ++fires, this === timer, value);
			if (fires === 1) {
				setImmediate(() => {
					timer.refresh();
					console.log("constructed rearmed", Number(timer) !== firstId);
				});
			}
		},
		5,
		[42],
		false,
		true,
	);
	const firstId = Number(timer);
	timer.refresh();
} else if (scenario === "cancelled") {
	const unexpected = () => console.log("cancelled callback");
	const cleared = setTimeout(unexpected, 1);
	clearTimeout(cleared);
	cleared.refresh();
	const closed = setTimeout(unexpected, 1);
	console.log("close", closed.close() === closed);
	closed.refresh();
	const numeric = setTimeout(unexpected, 1);
	clearTimeout(Number(numeric));
	numeric.refresh();
	const expired = setTimeout(() => {
		console.log("first callback");
		setImmediate(() => {
			clearTimeout(expired);
			expired.refresh();
		});
	}, 1);
} else if (scenario === "active") {
	for (const schedule of [setTimeout, setInterval]) {
		await new Promise((resolve) => {
			let ticks = 0;
			let refreshedAt;
			const pending = schedule(() => {
				console.log("pending callback", ++ticks, Number(pending) === pendingId);
				if (ticks === 1) {
					// Without the refresh this runs 40 ms after it. The order against another
					// timer would depend on the load of the host.
					console.log("deadline moved", performance.now() - refreshedAt > 60);
				}
				if (schedule === setTimeout || ticks === 2) {
					clearTimeout(pending);
					resolve();
				}
			}, 80);
			const pendingId = Number(pending);
			setTimeout(() => {
				refreshedAt = performance.now();
				console.log("pending refresh", pending.refresh() === pending);
			}, 40);
		});
	}
	let fires = 0;
	const running = setTimeout(function () {
		console.log("running callback", ++fires, Number(this) === runningId);
		if (fires === 1) {
			this.refresh();
			setTimeout(() => console.log("later timer"), 45);
			elapse(50);
		}
	}, 25);
	const runningId = Number(running);
} else if (scenario === "queued") {
	setTimeout(() => {
		pending.refresh();
		setTimeout(() => console.log("before refreshed timer"), 1);
	}, 15);
	const pending = setTimeout(() => console.log("queued callback"), 15);
	elapse(25);
} else if (scenario === "unref") {
	const timer = setTimeout(() => console.log("callback"), 10).unref();
	setTimeout(() => {
		console.log("expired ref", timer.hasRef());
		timer.refresh();
		console.log("rearmed ref", timer.hasRef());
	}, 40);
} else if (scenario === "collectable") {
	const references = [];
	function schedule() {
		const payload = {};
		const timer = setTimeout(
			function (value) {
				if (typeof value !== "object") throw new Error("Missing timer argument");
				setImmediate(check);
			},
			1,
			payload,
		);
		references.push(new WeakRef(timer), new WeakRef(payload));
	}
	let attempts = 0;
	function check() {
		collectGarbage();
		if (references.every((reference) => reference.deref() === undefined)) {
			console.log("unreachable timeout and argument collected");
		} else if (++attempts < 16) {
			setImmediate(check);
		} else {
			throw new Error("Expired timeout or its argument stayed reachable");
		}
	}
	schedule();
}

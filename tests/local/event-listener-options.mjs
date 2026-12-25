import { getEventListeners } from "node:events";

const collect = globalThis.__mal_collect_garbage ?? globalThis.gc;
const turn = () => new Promise((resolve) => setTimeout(resolve, 1));
async function collectTwice() {
	for (let round = 0; round < 2; round++) {
		await turn();
		collect();
	}
	await turn();
}

function report(label, action) {
	try {
		console.log(label, action());
	} catch (error) {
		console.log(label, error.name, error.code, error.message);
	}
}

const target = new EventTarget();
const count = () => getEventListeners(target, "note").length;
const fire = () => target.dispatchEvent(new Event("note"));
const listener = () => console.log("called");

const cases = {
	abort() {
		const controller = new AbortController();
		target.addEventListener("note", listener, { signal: controller.signal });
		fire();
		controller.abort();
		console.log(count(), fire());
		target.addEventListener("note", listener, { signal: controller.signal });
		console.log("aborted before", count());
		target.addEventListener("note", listener);
		console.log("without the signal", count());
	},
	during() {
		const controller = new AbortController();
		target.addEventListener("note", () => controller.abort());
		target.addEventListener("note", () => console.log("not reached"), {
			signal: controller.signal,
		});
		target.addEventListener("note", () => console.log("last"));
		fire();
		const own = new AbortController();
		own.signal.addEventListener("abort", listener, { signal: own.signal });
		own.abort();
	},
	foreign() {
		let stop;
		const signal = {
			aborted: false,
			addEventListener(type, callback, options) {
				console.log(type, options.once);
				stop = callback;
			},
		};
		target.addEventListener("note", listener, { signal });
		console.log(count());
		stop();
		console.log(count());
		target.addEventListener("note", listener, { signal: { aborted: true } });
		console.log(count());
	},
	invalid() {
		for (const signal of [null, 1, "s", {}, new AbortController()])
			report("signal", () => target.addEventListener("note", listener, { signal }));
		for (const options of [1, "s", Symbol("s")])
			report("options", () => target.addEventListener("note", listener, options));
		report("listener", () => target.addEventListener("note", 1));
		console.log(count());
	},
	async collected() {
		const controller = new AbortController();
		const made = Array.from({ length: 40 }, (_, index) => {
			const owner = index % 2 === 0 ? target : new EventTarget();
			const callback = () => owner && console.count("kept");
			owner.addEventListener("note", callback, { signal: controller.signal });
			return new WeakRef(index % 2 === 0 ? callback : owner);
		});
		const alive = (parity) =>
			made.filter((ref, index) => index % 2 === parity && ref.deref()).length;
		await collectTwice();
		console.log("listeners", alive(0), "dead targets kept", alive(1) > 2);
		fire();
		controller.abort();
		await collectTwice();
		console.log("aborted listeners kept", alive(0) > 2);
	},
	capture() {
		target.addEventListener("note", listener);
		target.addEventListener("note", listener, true);
		target.addEventListener("note", listener, { capture: true });
		target.addEventListener("note", listener, { capture: false });
		console.log(count());
		fire();
		target.removeEventListener("note", listener, { capture: true });
		console.log(count());
		target.removeEventListener("note", listener, true);
		console.log(count());
		target.removeEventListener("note", listener);
		console.log(count());
	},
	passive() {
		const cancel = (event) => {
			event.preventDefault();
			event.returnValue = false;
			console.log(event.defaultPrevented);
		};
		target.addEventListener("note", cancel, { passive: true });
		console.log(target.dispatchEvent(new Event("note", { cancelable: true })));
		target.addEventListener("note", cancel, true);
		console.log(target.dispatchEvent(new Event("note", { cancelable: true })));
	},
	getters() {
		const options = {};
		for (const name of ["signal", "passive", "capture", "once"])
			Object.defineProperty(options, name, { get: () => void console.log("get", name) });
		const type = {
			toString() {
				console.log("type");
				return "note";
			},
		};
		target.addEventListener(type, listener, options);
		target.removeEventListener(type, listener, options);
		const throwing = {
			get capture() {
				throw new Error("from the getter");
			},
		};
		report("throws", () => target.addEventListener("note", listener, throwing));
		console.log(count());
	},
};
await cases[process.env.EVENT_LISTENER_CASE]();

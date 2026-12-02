import {
	AsyncLocalStorage,
	AsyncResource,
	asyncWrapProviders,
	createHook,
	executionAsyncId,
	executionAsyncResource,
	triggerAsyncId,
} from "node:async_hooks";

const lines = [];
const show = (label, value) => lines.push(`${label} ${JSON.stringify(value)}`);
await new Promise((done) => {
	setTimeout(function () {
		const timer = this;
		setImmediate(function () {
			show("first observation in a nested immediate", [
				executionAsyncId() > +timer,
				triggerAsyncId() === +timer,
				executionAsyncResource() === this,
			]);
			done();
		});
	}, 1);
});
const unobserved = Promise.resolve().then(() =>
	show("reaction without hooks", [executionAsyncId(), triggerAsyncId()]),
);
await unobserved;

await new Promise((done) => {
	setTimeout(function () {
		show("numeric timer identity", executionAsyncId() === +this);
		const queued = Promise.resolve().then(() =>
			show("queued before enabling", [
				executionAsyncId() > 0,
				triggerAsyncId(),
				executionAsyncResource() === queued,
			]),
		);
		const late = createHook({ before() {} }).enable();
		const last = Promise.resolve().then(() =>
			show("queued before disabling", [
				executionAsyncId() > 0,
				triggerAsyncId(),
				executionAsyncResource() === last,
			]),
		);
		late.disable();
		Promise.resolve().then(() => {
			show("queued after disabling", [executionAsyncId(), triggerAsyncId()]);
			done();
		});
	}, 1);
});

await new Promise((done) => {
	setImmediate(() => {
		let settledId;
		const late = createHook({
			promiseResolve(id) {
				settledId = id;
			},
			after(id) {
				show("enabled inside reaction", [id === settledId, executionAsyncId()]);
				late.disable();
				done();
			},
		});
		Promise.resolve().then(() => late.enable());
	});
});

show("top level", [
	executionAsyncId(),
	triggerAsyncId(),
	typeof executionAsyncResource(),
]);
show("providers", [
	Object.isFrozen(asyncWrapProviders),
	asyncWrapProviders.ZLIB === Object.keys(asyncWrapProviders).indexOf("ZLIB"),
	asyncWrapProviders.NONE,
	"TCPWRAP" in asyncWrapProviders,
]);
try {
	createHook({ init: 1 });
} catch (error) {
	show("bad hook", [error.code, error.message]);
}
const events = [];
const ids = new Set();
const hook = createHook({
	init(id, type, trigger, resource) {
		if (type !== "Mine") return;
		ids.add(id);
		events.push([
			"init",
			type,
			trigger === executionAsyncId(),
			resource instanceof AsyncResource,
			this === hook,
		]);
	},
	before(id) {
		if (ids.has(id)) events.push(["before"]);
	},
	after(id) {
		if (ids.has(id)) events.push(["after"]);
	},
	destroy(id) {
		if (ids.has(id)) events.push(["destroy"]);
	},
});
show("enable returns hook", hook.enable() === hook);
const resource = new AsyncResource("Mine");
resource.runInAsyncScope(() => {
	events.push([
		"inside",
		executionAsyncId() === resource.asyncId(),
		triggerAsyncId() === resource.triggerAsyncId(),
	]);
});
resource.emitDestroy();
await new Promise((resolve) => setTimeout(resolve, 5));
hook.disable();
new AsyncResource("Mine").runInAsyncScope(() => {});
show("events", events);
console.log(lines.join("\n"));

const tracked = new Map();
const resources = new Map();
const trace = [];
const parent = executionAsyncId();
function name(id) {
	return id === parent ? "parent" : (tracked.get(id) ?? "untracked");
}
const tracing = createHook({
	init(id, type, trigger, resource) {
		if (type !== "Timeout" && type !== "PROMISE" && type !== "Immediate") return;
		const label = type + tracked.size;
		tracked.set(id, label);
		resources.set(id, resource);
		trace.push([
			"init",
			label,
			name(trigger),
			name(executionAsyncId()),
			resource.constructor.name,
			Object.getPrototypeOf(resource) === resource.constructor.prototype,
		]);
	},
	before(id) {
		if (tracked.has(id))
			trace.push(["before", name(id), name(executionAsyncId()), name(triggerAsyncId())]);
	},
	after(id) {
		if (tracked.has(id)) trace.push(["after", name(id), name(executionAsyncId())]);
	},
	promiseResolve(id) {
		if (tracked.has(id)) trace.push(["resolve", name(id), name(executionAsyncId())]);
	},
}).enable();
setTimeout(function () {
	trace.push(["timer", resources.get(executionAsyncId()) === this]);
	let settle;
	const pending = new Promise((resolve) => {
		settle = resolve;
	});
	pending
		.then(() => {
			trace.push([
				"reaction",
				name(executionAsyncId()),
				name(triggerAsyncId()),
				resources.get(executionAsyncId()) === executionAsyncResource(),
			]);
			return 17;
		})
		.then((value) => trace.push(["next reaction", name(executionAsyncId()), value]));
	setImmediate(function () {
		trace.push(["immediate", resources.get(executionAsyncId()) === this]);
		settle();
		setTimeout(() => {
			tracing.disable();
			console.log(JSON.stringify(trace));
			traceResourceConstructors().then(traceTicks);
		}, 1);
	});
}, 1);

async function traceResourceConstructors() {
	const timer = setTimeout(() => {}, 60_000);
	clearTimeout(timer);
	const immediate = setImmediate(() => {});
	clearImmediate(immediate);
	const constructors = [];
	await new Promise((done) => {
		const idle = new timer.constructor(
			function (arg) {
				constructors.push([this === idle, arg, this.hasRef()]);
				new immediate.constructor(
					function (value) {
						constructors.push([this.constructor === immediate.constructor, value]);
						done();
					},
					["immediate"],
				);
			},
			1,
			["timeout"],
			false,
			false,
		);
		const before = new AsyncResource("before refresh").asyncId();
		constructors.push([
			idle.hasRef(),
			idle.ref() === idle,
			idle.refresh() === idle,
			new AsyncResource("after refresh").asyncId() - before,
		]);
	});
	console.log("timer resource constructors", JSON.stringify(constructors));
}

async function traceTicks() {
	const tickTrace = [];
	const tickIds = new Map();
	const context = new AsyncLocalStorage();
	await new Promise((done) => {
		const parent = executionAsyncId();
		process.nextTick(function first(value) {
			const resource = executionAsyncResource();
			tickTrace.push([
				"first read without a hook",
				resource.constructor.name,
				resource.callback === first,
				resource.args,
				executionAsyncId() > 0,
				triggerAsyncId() === parent,
				resource === executionAsyncResource(),
				value,
			]);
			done();
		}, "first argument");
	});
	function original() {
		tickTrace.push("original");
	}
	await new Promise((done) => {
		function scheduled() {
			tickTrace.push("scheduled");
		}
		process.nextTick(scheduled);
		const late = createHook({
			before() {
				const resource = executionAsyncResource();
				if (resource.callback !== scheduled) return;
				resource.callback = () => {
					tickTrace.push("replaced in before");
					late.disable();
					done();
				};
			},
		}).enable();
	});
	let hook;
	await new Promise((done) => {
		hook = createHook({
			init(id, type, trigger, resource) {
				if (type !== "TickObject") return;
				const label = tickIds.size;
				tickIds.set(id, { label, resource });
				tickTrace.push([
					"init",
					label,
					tickIds.get(trigger)?.label,
					resource.constructor.name,
					resource.constructor.prototype === Object.getPrototypeOf(resource),
					resource.args,
				]);
				if (resource.callback === original) {
					context.enterWith("inside init");
					resource.args = ["replacement", 42];
					resource.callback = function (...args) {
						tickTrace.push([
							"callback",
							this === undefined,
							executionAsyncResource() === resource,
							context.getStore(),
							args,
						]);
						process.nextTick(done);
					};
				}
			},
			before(id) {
				const tick = tickIds.get(id);
				if (tick)
					tickTrace.push([
						"before",
						tick.label,
						executionAsyncId() === id,
						executionAsyncResource() === tick.resource,
					]);
			},
			after(id) {
				const tick = tickIds.get(id);
				if (tick) tickTrace.push(["after", tick.label, executionAsyncId() === id]);
			},
		}).enable();
		context.run("registration", () => process.nextTick(original, "original argument"));
	});
	hook.disable();
	console.log("nextTick resource dispatch", JSON.stringify(tickTrace));
}

const diagnostics = require("node:diagnostics_channel");

const results = [];
function check(name, ok) {
	results.push([name, !!ok]);
}

const tracing = diagnostics.tracingChannel("compat.trace");
const receiver = { base: 40 };
const result = tracing.traceSync(
	function (left, right) {
		return this.base + left + right;
	},
	{ metadata: true },
	receiver,
	1,
	1,
);
check("traceSync forwards receiver and arguments", result === 42);

let propagated = false;
try {
	tracing.traceSync(() => {
		throw new Error("trace failure");
	}, {});
} catch (error) {
	propagated = error.message === "trace failure";
}
check("traceSync propagates callback errors", propagated);

// Router-style tracing checks read hasSubscribers through warm sites on every request.
function shouldTrace(channel) {
	return (
		channel.start.hasSubscribers ||
		channel.end.hasSubscribers ||
		channel.error.hasSubscribers
	);
}
let warmTraced = 0;
for (let round = 0; round < 1000; round++) warmTraced += shouldTrace(tracing) ? 1 : 0;
const onStart = () => {};
tracing.start.subscribe(onStart);
const subscribedTrace = shouldTrace(tracing);
tracing.start.unsubscribe(onStart);
const getter = Object.getOwnPropertyDescriptor(
	Object.getPrototypeOf(tracing.end),
	"hasSubscribers",
).get;
check(
	"warm hasSubscribers reads follow subscriptions",
	warmTraced === 0 &&
		subscribedTrace &&
		!shouldTrace(tracing) &&
		typeof getter === "function" &&
		getter.call(tracing.end) === false,
);
const channelPrototype = Object.getPrototypeOf(tracing.end);
const originalGetter = Object.getOwnPropertyDescriptor(
	channelPrototype,
	"hasSubscribers",
);
Object.defineProperty(channelPrototype, "hasSubscribers", {
	configurable: true,
	get: () => "replaced",
});
const replacedTrace = shouldTrace(tracing);
Object.defineProperty(channelPrototype, "hasSubscribers", originalGetter);
check(
	"warm hasSubscribers reads follow a replaced getter",
	replacedTrace === "replaced" && shouldTrace(tracing) === false,
);

const grown = diagnostics.tracingChannel("compat.grown");
for (let index = 0; index < 40; index++) grown[`extra${index}`] = index;
const reduced = diagnostics.tracingChannel("compat.reduced");
for (let index = 0; index < 3; index++) reduced[`extra${index}`] = index;
delete reduced.extra0;
function activeWhileSubscribed(group, event) {
	const before = group.hasSubscribers;
	group[event].subscribe(onStart);
	const during = group.hasSubscribers;
	group[event].unsubscribe(onStart);
	return before === false && during === true && group.hasSubscribers === false;
}
for (const [kind, group] of Object.entries({ tracing, grown, reduced })) {
	for (const event of ["start", "end", "asyncStart", "asyncEnd", "error"])
		check(
			`${kind} has subscribers while ${event} has`,
			activeWhileSubscribed(group, event),
		);
}
const { get: tracingActive } = Object.getOwnPropertyDescriptor(
	Object.getPrototypeOf(tracing),
	"hasSubscribers",
);
for (const other of [{}, Object.create(tracing), tracing.start, 1, undefined]) {
	let refused = false;
	try {
		tracingActive.call(other);
	} catch (error) {
		refused = error instanceof TypeError;
	}
	check(`hasSubscribers refuses ${typeof other}`, refused);
}

for (const [name, ok] of results) {
	if (!ok) console.log(`FAIL: ${name}`);
}
console.log(`RESULT ${results.filter(([, ok]) => ok).length}/${results.length}`);

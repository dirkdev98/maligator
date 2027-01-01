let passed = 0;
const unhandledMessages = [];

function recordUnhandled(reason) {
	unhandledMessages.push(reason.message);
}

process.on("unhandledRejection", recordUnhandled);

function ok(name, condition) {
	if (!condition) throw new Error("FAIL " + name);
	passed++;
}

function caught(fn) {
	try {
		fn();
	} catch (error) {
		return error;
	}
	return undefined;
}

const checks = [];

function fulfilled(name, promise, check) {
	checks.push(
		promise.then((value) => {
			ok(name, check(value));
		}),
	);
}

function rejected(name, promise, check) {
	checks.push(
		promise.then(
			() => {
				throw new Error("FAIL " + name + " fulfilled");
			},
			(error) => {
				ok(name, check(error));
			},
		),
	);
}

const exactResolved = Promise.resolve(19);
ok(
	"exact Promise.resolve shape",
	exactResolved instanceof Promise &&
		exactResolved.constructor === Promise &&
		Object.getPrototypeOf(exactResolved) === Promise.prototype,
);
ok(
	"canonical Promise.resolve identity",
	Promise.resolve(exactResolved) === exactResolved,
);
fulfilled("exact Promise.resolve settlement", exactResolved, (value) => value === 19);

let sameConstructorGets = 0;
const samePromise = Promise.resolve(23);
Object.defineProperty(samePromise, "constructor", {
	get() {
		sameConstructorGets++;
		return Promise;
	},
});
ok(
	"Promise.resolve same-constructor short circuit",
	Promise.resolve(samePromise) === samePromise && sameConstructorGets === 1,
);

let changedConstructorGets = 0;
const changedConstructorPromise = Promise.resolve(29);
Object.defineProperty(changedConstructorPromise, "constructor", {
	get() {
		changedConstructorGets++;
		return {};
	},
});
const changedConstructorWrapped = Promise.resolve(changedConstructorPromise);
ok(
	"Promise.resolve changed constructor wraps after one optimization lookup",
	changedConstructorWrapped !== changedConstructorPromise && changedConstructorGets === 1,
);
fulfilled(
	"Promise.resolve changed constructor settlement",
	changedConstructorWrapped,
	(value) => value === 29,
);

const exactRejectReason = { kind: "exact reject" };
const exactRejected = Promise.reject(exactRejectReason);
ok(
	"exact Promise.reject shape",
	exactRejected instanceof Promise &&
		Object.getPrototypeOf(exactRejected) === Promise.prototype,
);
rejected(
	"exact Promise.reject settlement",
	exactRejected,
	(reason) => reason === exactRejectReason,
);

let staticThenGets = 0;
let staticThenCalls = 0;
const staticThenable = {
	get then() {
		staticThenGets++;
		return (resolve, reject) => {
			staticThenCalls++;
			ok("Promise.resolve thenable resolve callable", typeof resolve === "function");
			ok("Promise.resolve thenable reject callable", typeof reject === "function");
			resolve(31);
			reject(32);
			resolve(33);
		};
	},
};
const staticThenablePromise = Promise.resolve(staticThenable);
ok(
	"Promise.resolve gets then once before job",
	staticThenGets === 1 && staticThenCalls === 0,
);
fulfilled(
	"Promise.resolve assimilates thenable once",
	staticThenablePromise,
	(value) => value === 31 && staticThenGets === 1 && staticThenCalls === 1,
);

let customResolveValue;
let customResolveExecutorCallable = false;
function CustomResolveCapability(executor) {
	customResolveExecutorCallable = typeof executor === "function";
	executor(
		(value) => {
			customResolveValue = value;
		},
		() => {
			throw new Error("custom resolve rejected");
		},
	);
	this.kind = "custom resolve";
}
const customStaticResolved = Promise.resolve.call(CustomResolveCapability, 37);
ok(
	"custom Promise.resolve retains capability callbacks",
	customStaticResolved.kind === "custom resolve" &&
		customResolveExecutorCallable &&
		customResolveValue === 37,
);

let customRejectReason;
let customRejectExecutorCallable = false;
function CustomRejectCapability(executor) {
	customRejectExecutorCallable = typeof executor === "function";
	executor(
		() => {
			throw new Error("custom reject resolved");
		},
		(reason) => {
			customRejectReason = reason;
		},
	);
	this.kind = "custom reject";
}
const customStaticRejectReason = { kind: "custom reject reason" };
const customStaticRejected = Promise.reject.call(
	CustomRejectCapability,
	customStaticRejectReason,
);
ok(
	"custom Promise.reject retains capability callbacks",
	customStaticRejected.kind === "custom reject" &&
		customRejectExecutorCallable &&
		customRejectReason === customStaticRejectReason,
);
ok(
	"generic Promise.resolve validates constructor",
	caught(() => Promise.resolve.call({}, 1)) instanceof TypeError,
);
ok(
	"generic Promise.reject validates constructor",
	caught(() => Promise.reject.call({}, 1)) instanceof TypeError,
);

let constructorResolve;
let constructorReject;
const exposedConstructorPromise = new Promise((resolve, reject) => {
	constructorResolve = resolve;
	constructorReject = reject;
});
ok(
	"Promise constructor exposes callable pair",
	typeof constructorResolve === "function" && typeof constructorReject === "function",
);
constructorResolve(41);
constructorReject(42);
fulfilled(
	"Promise constructor pair remains AlreadyResolved",
	exposedConstructorPromise,
	(value) => value === 41,
);

const exposedCapability = Promise.withResolvers();
ok(
	"Promise.withResolvers exposes callable pair",
	typeof exposedCapability.resolve === "function" &&
		typeof exposedCapability.reject === "function",
);
exposedCapability.resolve(43);
exposedCapability.reject(44);
fulfilled(
	"Promise.withResolvers pair remains AlreadyResolved",
	exposedCapability.promise,
	(value) => value === 43,
);

let customAllSawCallablePair = false;
function CustomAllCapability(executor) {
	return new Promise((resolve, reject) => {
		customAllSawCallablePair =
			customAllSawCallablePair ||
			(typeof resolve === "function" && typeof reject === "function");
		executor(resolve, reject);
	});
}
CustomAllCapability.resolve = Promise.resolve;
const customAll = Promise.all.call(CustomAllCapability, [2, 3]);
ok(
	"Promise.all custom result capability is real",
	customAll instanceof Promise && customAllSawCallablePair,
);
fulfilled(
	"Promise.all custom result capability settles",
	customAll,
	(values) => values[0] === 2 && values[1] === 3,
);

// The thenable keeps this call off the typed combinator path, which admits only
// canonical promises and primitives and never registers dependents to discard.
fulfilled(
	"Promise.all intrinsic discarded dependents",
	Promise.all([
		Promise.resolve(4),
		{
			then(resolve) {
				resolve(5);
			},
		},
	]),
	(values) => values[0] === 4 && values[1] === 5,
);
fulfilled(
	"Promise.race intrinsic discarded dependents",
	Promise.race([Promise.resolve(6), Promise.resolve(7)]),
	(value) => value === 6,
);
fulfilled(
	"Promise.allSettled intrinsic discarded dependents",
	Promise.allSettled([Promise.resolve(8), Promise.reject(9)]),
	(values) =>
		values[0].status === "fulfilled" &&
		values[0].value === 8 &&
		values[1].status === "rejected" &&
		values[1].reason === 9,
);

let releaseCombinatorPending;
const combinatorPending = new Promise((resolve) => {
	releaseCombinatorPending = resolve;
});
const combinatorPendingResult = Promise.all([combinatorPending]);
if (typeof __mal_collect_garbage === "function") __mal_collect_garbage();
releaseCombinatorPending(10);
fulfilled(
	"discarded dependent reaction survives pending GC",
	combinatorPendingResult,
	(values) => values[0] === 10,
);

let observedCombinatorThenGets = 0;
const observedCombinatorSource = Promise.resolve(11);
Object.defineProperty(observedCombinatorSource, "then", {
	get() {
		observedCombinatorThenGets++;
		return Promise.prototype.then;
	},
});
fulfilled(
	"combinator guarded fallback observes own then",
	Promise.all([observedCombinatorSource]),
	(values) => values[0] === 11 && observedCombinatorThenGets === 1,
);

function ThrowingCombinatorCapability(executor) {
	executor(
		() => {
			throw new Error("combinator-handler-unhandled-marker");
		},
		() => {
			throw new Error("combinator-handler-unhandled-marker");
		},
	);
	this.kind = "throwing combinator capability";
}
ThrowingCombinatorCapability.resolve = (value) => value;
Promise.race.call(ThrowingCombinatorCapability, [Promise.resolve(12)]);

const combinatorFailure = {};
const rejectFailure = {};
const rejectionOrder = [];
function AbruptCombinatorCapability(executor) {
	executor(
		() => {},
		(reason) => {
			rejectionOrder.push(reason);
			throw rejectFailure;
		},
	);
}
Object.defineProperty(AbruptCombinatorCapability, "resolve", {
	configurable: true,
	get() {
		throw combinatorFailure;
	},
});
const abruptInput = {
	[Symbol.iterator]() {
		rejectionOrder.push("open");
		return {
			next: () => ({ value: 1, done: false }),
			return() {
				rejectionOrder.push("close");
				return {};
			},
		};
	},
};
ok(
	"throwing reject escapes Promise.all after a resolve getter failure",
	caught(() => Promise.all.call(AbruptCombinatorCapability, abruptInput)) ===
		rejectFailure &&
		rejectionOrder.length === 1 &&
		rejectionOrder[0] === combinatorFailure,
);
Object.defineProperty(AbruptCombinatorCapability, "resolve", {
	value() {
		throw combinatorFailure;
	},
});
rejectionOrder.length = 0;
ok(
	"Promise.all closes the iterator before calling a throwing reject",
	caught(() => Promise.all.call(AbruptCombinatorCapability, abruptInput)) ===
		rejectFailure &&
		rejectionOrder.length === 3 &&
		rejectionOrder[0] === "open" &&
		rejectionOrder[1] === "close" &&
		rejectionOrder[2] === combinatorFailure,
);

function ReturningCombinatorCapability(executor) {
	executor(
		() => {},
		(reason) => {
			this.reason = reason;
		},
	);
}
ReturningCombinatorCapability.resolve = AbruptCombinatorCapability.resolve;
const returnedCapability = Promise.all.call(ReturningCombinatorCapability, [1]);
ok(
	"returning reject lets Promise.all return its capability",
	returnedCapability instanceof ReturningCombinatorCapability &&
		returnedCapability.reason === combinatorFailure,
);

const exact = Promise.resolve(20).then((value) => value + 22);
ok(
	"exact intrinsic then result",
	exact instanceof Promise &&
		exact.constructor === Promise &&
		Object.getPrototypeOf(exact) === Promise.prototype,
);
fulfilled("exact intrinsic settlement", exact, (value) => value === 42);

let releasePending;
const pendingSource = new Promise((resolve) => {
	releasePending = resolve;
});
const pendingResult = pendingSource.then((value) => value + 1);
if (typeof __mal_collect_garbage === "function") __mal_collect_garbage();
releasePending(50);
fulfilled(
	"pending reaction retains direct target",
	pendingResult,
	(value) => value === 51,
);

const lookupLog = [];
const lookupSource = Promise.resolve(3);
const lookupConstructor = {};
Object.defineProperty(lookupSource, "constructor", {
	get() {
		lookupLog.push("constructor");
		return lookupConstructor;
	},
});
Object.defineProperty(lookupConstructor, Symbol.species, {
	get() {
		lookupLog.push("species");
		return Promise;
	},
});
const lookupResult = lookupSource.then((value) => value * 2);
ok("constructor and species lookup order", lookupLog.join(",") === "constructor,species");
fulfilled("custom lookup selecting intrinsic", lookupResult, (value) => value === 6);

class IntrinsicSpeciesPromise extends Promise {
	static get [Symbol.species]() {
		return Promise;
	}
}
const intrinsicSpeciesResult = new IntrinsicSpeciesPromise((resolve) => resolve(8)).then(
	(value) => value + 1,
);
ok(
	"subclass selecting exact intrinsic",
	intrinsicSpeciesResult instanceof Promise &&
		!(intrinsicSpeciesResult instanceof IntrinsicSpeciesPromise) &&
		Object.getPrototypeOf(intrinsicSpeciesResult) === Promise.prototype,
);
fulfilled(
	"subclass intrinsic species settlement",
	intrinsicSpeciesResult,
	(value) => value === 9,
);

const subclassExecutors = [];
class SubPromise extends Promise {
	constructor(executor) {
		subclassExecutors.push(typeof executor);
		super(executor);
	}
}
const subclassSource = new SubPromise((resolve) => resolve(10));
const subclassExecutorCount = subclassExecutors.length;
const subclassResult = subclassSource.then((value) => value + 2);
ok(
	"subclass uses NewPromiseCapability",
	subclassResult instanceof SubPromise &&
		subclassExecutors.length === subclassExecutorCount + 1 &&
		subclassExecutors[subclassExecutors.length - 1] === "function",
);
fulfilled("subclass capability settles", subclassResult, (value) => value === 12);

let customResolve;
let customReject;
function CustomCapability(executor) {
	ok("custom constructor receives callable executor", typeof executor === "function");
	executor(
		(value) => {
			customResolve = value;
		},
		(reason) => {
			customReject = reason;
		},
	);
	this.custom = true;
}
const customSource = Promise.resolve(5);
customSource.constructor = { [Symbol.species]: CustomCapability };
const customResult = customSource.then((value) => value + 7);
ok("custom species result object", customResult.custom === true);
checks.push(
	Promise.resolve().then(() => {
		ok(
			"custom species callable resolve",
			customResolve === 12 && customReject === undefined,
		);
	}),
);

const constructorError = { kind: "constructor" };
const throwingConstructorSource = Promise.resolve();
Object.defineProperty(throwingConstructorSource, "constructor", {
	get() {
		throw constructorError;
	},
});
ok(
	"throwing constructor getter",
	caught(() => throwingConstructorSource.then(() => {})) === constructorError,
);

const speciesError = { kind: "species" };
const throwingSpeciesSource = Promise.resolve();
throwingSpeciesSource.constructor = {};
Object.defineProperty(throwingSpeciesSource.constructor, Symbol.species, {
	get() {
		throw speciesError;
	},
});
ok(
	"throwing species getter",
	caught(() => throwingSpeciesSource.then(() => {})) === speciesError,
);

const constructionError = { kind: "construction" };
function ThrowingCapability() {
	throw constructionError;
}
const throwingCapabilitySource = Promise.resolve();
throwingCapabilitySource.constructor = { [Symbol.species]: ThrowingCapability };
ok(
	"throwing species constructor",
	caught(() => throwingCapabilitySource.then(() => {})) === constructionError,
);

const badConstructorSource = Promise.resolve();
badConstructorSource.constructor = 1;
ok(
	"non-object constructor",
	caught(() => badConstructorSource.then(() => {})) instanceof TypeError,
);
const badSpeciesSource = Promise.resolve();
badSpeciesSource.constructor = { [Symbol.species]: {} };
ok(
	"non-callable species",
	caught(() => badSpeciesSource.then(() => {})) instanceof TypeError,
);

let cycle;
cycle = Promise.resolve().then(() => cycle);
rejected(
	"direct self-resolution cycle",
	cycle,
	(error) => error instanceof TypeError && /Chaining cycle/.test(error.message),
);

const settledAdoption = Promise.resolve().then(() => Promise.resolve(61));
fulfilled("canonical settled Promise adoption", settledAdoption, (value) => value === 61);

const adoptedRejectReason = { kind: "adopted rejection" };
rejected(
	"canonical rejected Promise adoption",
	Promise.resolve().then(() => Promise.reject(adoptedRejectReason)),
	(reason) => reason === adoptedRejectReason,
);

let releaseAdoption;
const pendingAdoptionSource = new Promise((resolve) => {
	releaseAdoption = resolve;
});
const pendingAdoptionOrder = [];
pendingAdoptionSource.then(() => pendingAdoptionOrder.push("source"));
const pendingAdoption = Promise.resolve().then(() => pendingAdoptionSource);
Promise.resolve().then(() =>
	Promise.resolve().then(() => {
		releaseAdoption(62);
	}),
);
if (typeof __mal_collect_garbage === "function") __mal_collect_garbage();
fulfilled(
	"canonical pending Promise adoption retains FIFO and GC reachability",
	pendingAdoption,
	(value) => value === 62 && pendingAdoptionOrder.join(",") === "source",
);

const adoptionJobOrder = [];
const orderingAdoptionSource = Promise.resolve(63);
const orderingAdoption = Promise.resolve().then(() => {
	adoptionJobOrder.push("handler");
	return orderingAdoptionSource;
});
Promise.resolve().then(() => {
	adoptionJobOrder.push("peer");
	Promise.resolve().then(() => {
		adoptionJobOrder.push("child");
		Promise.resolve().then(() => adoptionJobOrder.push("grandchild"));
	});
});
fulfilled(
	"canonical adoption preserves the PromiseResolveThenableJob turn",
	orderingAdoption,
	(value) => {
		adoptionJobOrder.push("dependent");
		return (
			value === 63 &&
			adoptionJobOrder.join(",") === "handler,peer,child,grandchild,dependent"
		);
	},
);

let adoptionThenGets = 0;
let adoptionThenCalls = 0;
const overriddenAdoptionSource = Promise.resolve(64);
Object.defineProperty(overriddenAdoptionSource, "then", {
	get() {
		adoptionThenGets++;
		return (resolve) => {
			adoptionThenCalls++;
			resolve(65);
		};
	},
});
const overriddenAdoption = Promise.resolve().then(() => overriddenAdoptionSource);
fulfilled(
	"native Promise adoption observes own then override",
	overriddenAdoption,
	(value) => value === 65 && adoptionThenGets === 1 && adoptionThenCalls === 1,
);

let subclassAdoptionThenCalls = 0;
class AdoptionSubclass extends Promise {
	then(onFulfilled, onRejected) {
		subclassAdoptionThenCalls++;
		return super.then(onFulfilled, onRejected);
	}
}
const subclassAdoption = Promise.resolve().then(
	() => new AdoptionSubclass((resolve) => resolve(66)),
);
fulfilled(
	"native Promise adoption observes subclass prototype method",
	subclassAdoption,
	(value) => value === 66 && subclassAdoptionThenCalls === 1,
);

const adoptionMutationReason = { kind: "adoption constructor mutation" };
let resolveMutationTarget;
const adoptionMutationSource = Promise.resolve(67);
const adoptionMutationTarget = new Promise((resolve) => {
	resolveMutationTarget = resolve;
});
resolveMutationTarget(adoptionMutationSource);
let adoptionConstructorGets = 0;
Object.defineProperty(adoptionMutationSource, "constructor", {
	get() {
		adoptionConstructorGets++;
		throw adoptionMutationReason;
	},
});
rejected(
	"native adoption observes constructor mutation after then capture",
	adoptionMutationTarget,
	(reason) => reason === adoptionMutationReason && adoptionConstructorGets === 1,
);

const adoptionRealm = new ShadowRealm();
const startRealmAdoptionFallback = adoptionRealm.evaluate(`
	() => {
		globalThis.adoptionRealmResult = "pending";
		const pair = Proxy.revocable({}, {});
		const source = Promise.resolve(pair.proxy);
		let resolveTarget;
		const target = new Promise((resolve) => { resolveTarget = resolve; });
		resolveTarget(source);
		source.constructor = undefined;
		pair.revoke();
		target.then(
			() => { globalThis.adoptionRealmResult = "fulfilled"; },
			(error) => {
				globalThis.adoptionRealmResult =
					error instanceof TypeError ? "inner TypeError" : "foreign TypeError";
			},
		);
	}
`);
const readRealmAdoptionFallback = adoptionRealm.evaluate(
	"() => globalThis.adoptionRealmResult",
);
startRealmAdoptionFallback();
fulfilled(
	"native adoption fallback creates callbacks in the target realm",
	Promise.resolve()
		.then(() => {})
		.then(() => {})
		.then(() => readRealmAdoptionFallback()),
	(value) => value === "inner TypeError",
);

checks.push(
	settledAdoption
		.then(() => {
			const originalConstructor = Object.getOwnPropertyDescriptor(
				Promise.prototype,
				"constructor",
			);
			let constructorGets = 0;
			Object.defineProperty(Promise.prototype, "constructor", {
				configurable: true,
				get() {
					constructorGets++;
					return Promise;
				},
			});
			const result = Promise.resolve(66).then((value) => value + 1);
			Object.defineProperty(Promise.prototype, "constructor", originalConstructor);
			return result.then((value) => {
				ok(
					"mutated Promise.prototype.constructor takes guarded fallback",
					value === 67 && constructorGets === 1,
				);
			});
		})
		.then(() => {
			const originalConstructor = Object.getOwnPropertyDescriptor(
				Promise.prototype,
				"constructor",
			);
			let constructorGets = 0;
			Object.defineProperty(Promise.prototype, "constructor", {
				configurable: true,
				get() {
					constructorGets++;
					return Promise;
				},
			});
			const result = (async () => await Promise.resolve(68))();
			Object.defineProperty(Promise.prototype, "constructor", originalConstructor);
			return result.then((value) => {
				ok(
					"await observes inherited Promise constructor getter",
					value === 68 && constructorGets === 1,
				);
			});
		})
		.then(() => {
			const originalSpecies = Object.getOwnPropertyDescriptor(Promise, Symbol.species);
			let speciesGets = 0;
			Object.defineProperty(Promise, Symbol.species, {
				configurable: true,
				get() {
					speciesGets++;
					return Promise;
				},
			});
			const result = Promise.resolve(67).then((value) => value + 1);
			Object.defineProperty(Promise, Symbol.species, originalSpecies);
			return result.then((value) => {
				ok(
					"mutated Promise Symbol.species takes guarded fallback",
					value === 68 && speciesGets === 1,
				);
			});
		})
		.then(() => {
			const originalThen = Promise.prototype.then;
			Promise.prototype.then = function (onFulfilled, onRejected) {
				return originalThen.call(this, onFulfilled, onRejected);
			};
			Promise.prototype.then = originalThen;
			return Promise.resolve().then(() => Promise.resolve(68));
		})
		.then((value) => {
			ok("restored intrinsic method takes guarded adoption fallback", value === 68);
		}),
);

let repeatedCalls = 0;
const repeatedThenable = {
	then(resolve, reject) {
		repeatedCalls++;
		ok("thenable receives resolve callable", typeof resolve === "function");
		ok("thenable receives reject callable", typeof reject === "function");
		resolve(31);
		reject(32);
		resolve(33);
		throw new Error("ignored after resolve");
	},
};
const repeatedResult = Promise.resolve().then(() => repeatedThenable);
fulfilled(
	"returned thenable settles once",
	repeatedResult,
	(value) => value === 31 && repeatedCalls === 1,
);

const getterError = { kind: "then getter" };
let getterCount = 0;
const throwingThenGetter = {};
Object.defineProperty(throwingThenGetter, "then", {
	get() {
		getterCount++;
		throw getterError;
	},
});
const getterResult = Promise.resolve().then(() => throwingThenGetter);
rejected(
	"throwing then getter read exactly once",
	getterResult,
	(error) => error === getterError && getterCount === 1,
);

const nonCallableThen = { then: 1 };
fulfilled(
	"non-callable then fulfills with object",
	Promise.resolve().then(() => nonCallableThen),
	(value) => value === nonCallableThen,
);

const asyncThrowReason = { kind: "async throw" };
const asyncAwaitRejectReason = { kind: "async await reject" };
async function asyncFulfill() {
	return 47;
}
async function asyncThrow() {
	throw asyncThrowReason;
}
async function asyncAwaitPrimitive() {
	return (await 48) + 1;
}
async function asyncAwaitRejected() {
	await Promise.reject(asyncAwaitRejectReason);
}
async function asyncReturnThenable() {
	return {
		then(resolve, reject) {
			ok("async return thenable resolve callable", typeof resolve === "function");
			ok("async return thenable reject callable", typeof reject === "function");
			resolve(50);
			reject(51);
		},
	};
}
async function asyncAwaitThenable() {
	const value = await {
		then(resolve, reject) {
			ok("await thenable resolve callable", typeof resolve === "function");
			ok("await thenable reject callable", typeof reject === "function");
			resolve(52);
			reject(53);
		},
	};
	return value + 1;
}
async function asyncAwaitExactPromise() {
	const exact = Promise.resolve(54);
	let thenCalls = 0;
	exact.then = () => {
		thenCalls++;
		throw new Error("await called overridden exact .then");
	};
	const value = await exact;
	ok("await exact Promise bypasses overridden .then", thenCalls === 0);
	return value + 1;
}

let awaitSubclassThenCalls = 0;
class AwaitSubclass extends Promise {
	then(onFulfilled, onRejected) {
		awaitSubclassThenCalls++;
		ok(
			"await subclass normalization receives callable pair",
			typeof onFulfilled === "function" && typeof onRejected === "function",
		);
		return super.then(onFulfilled, onRejected);
	}
}
async function asyncAwaitSubclass() {
	return await new AwaitSubclass((resolve) => resolve(55));
}

const awaitRejectFirstReason = { kind: "await reject first" };
let awaitRejectFirstCalls = 0;
async function asyncAwaitRejectFirstThenable() {
	return await {
		then(resolve, reject) {
			awaitRejectFirstCalls++;
			reject(awaitRejectFirstReason);
			resolve(56);
			throw new Error("ignored after await reject");
		},
	};
}

const asyncFulfilled = asyncFulfill();
ok(
	"async result is exact intrinsic Promise",
	asyncFulfilled instanceof Promise &&
		asyncFulfilled.constructor === Promise &&
		Object.getPrototypeOf(asyncFulfilled) === Promise.prototype,
);
fulfilled("async return fulfills direct result", asyncFulfilled, (value) => value === 47);
rejected(
	"async throw rejects direct result",
	asyncThrow(),
	(reason) => reason === asyncThrowReason,
);
fulfilled(
	"await primitive uses direct normalization",
	asyncAwaitPrimitive(),
	(value) => value === 49,
);
rejected(
	"await rejection rejects direct async result",
	asyncAwaitRejected(),
	(reason) => reason === asyncAwaitRejectReason,
);
fulfilled(
	"async return assimilates thenable",
	asyncReturnThenable(),
	(value) => value === 50,
);
fulfilled("await assimilates thenable", asyncAwaitThenable(), (value) => value === 53);
fulfilled(
	"await exact Promise uses typed continuation",
	asyncAwaitExactPromise(),
	(value) => value === 55,
);
fulfilled(
	"await subclass normalizes through intrinsic Promise",
	asyncAwaitSubclass(),
	(value) => value === 55 && awaitSubclassThenCalls === 1,
);
rejected(
	"await rejecting thenable settles once",
	asyncAwaitRejectFirstThenable(),
	(reason) => reason === awaitRejectFirstReason && awaitRejectFirstCalls === 1,
);

let awaitChangedConstructorGets = 0;
const awaitChangedConstructorPromise = Promise.resolve(57);
Object.defineProperty(awaitChangedConstructorPromise, "constructor", {
	get() {
		awaitChangedConstructorGets++;
		return {};
	},
});
fulfilled(
	"await changed-constructor Promise normalizes",
	(async () => await awaitChangedConstructorPromise)(),
	(value) => value === 57 && awaitChangedConstructorGets === 2,
);

const awaitThenGetterError = { kind: "await then getter" };
let awaitThenGetterCount = 0;
const awaitThrowingThenGetter = {};
Object.defineProperty(awaitThrowingThenGetter, "then", {
	get() {
		awaitThenGetterCount++;
		throw awaitThenGetterError;
	},
});
rejected(
	"await throwing then getter rejects once",
	(async () => await awaitThrowingThenGetter)(),
	(reason) => reason === awaitThenGetterError && awaitThenGetterCount === 1,
);

const awaitConstructorError = { kind: "await constructor getter" };
const awaitPoisonedPromise = Promise.resolve(54);
Object.defineProperty(awaitPoisonedPromise, "constructor", {
	get() {
		throw awaitConstructorError;
	},
});
async function awaitPoisoned() {
	return await awaitPoisonedPromise;
}
rejected(
	"await preserves PromiseResolve constructor abrupt completion",
	awaitPoisoned(),
	(reason) => reason === awaitConstructorError,
);

let asyncCycle;
async function asyncSelfResolution() {
	await 0;
	return asyncCycle;
}
asyncCycle = asyncSelfResolution();
rejected(
	"async direct self-resolution cycle",
	asyncCycle,
	(error) => error instanceof TypeError && /Chaining cycle/.test(error.message),
);

let releaseAsyncGate;
const asyncGate = new Promise((resolve) => {
	releaseAsyncGate = resolve;
});
async function asyncAcrossGc() {
	const value = await asyncGate;
	return value + 1;
}
const asyncGcResult = asyncAcrossGc();
if (typeof __mal_collect_garbage === "function") __mal_collect_garbage();
releaseAsyncGate(54);
fulfilled(
	"async direct target survives suspension GC",
	asyncGcResult,
	(value) => value === 55,
);

const order = [];
const ordered = Promise.resolve().then(() => {
	order.push("handler");
	return {
		get then() {
			order.push("get then");
			return (resolve) => {
				order.push("call then");
				resolve("ordered");
			};
		},
	};
});
Promise.resolve().then(() => order.push("peer"));
checks.push(
	ordered.then((value) => {
		order.push("dependent");
		ok(
			"thenable microtask order",
			value === "ordered" &&
				order.join(",") === "handler,get then,peer,call then,dependent",
		);
	}),
);

// The dependent is intentionally ignored. Its direct rejection must still be
// retained and reported by the checkpoint's unhandled-rejection pass.
Promise.resolve().then(() => {
	throw new Error("direct-unhandled-marker");
});
Promise.reject(new Error("direct-intrinsic-unhandled-marker"));
async function asyncUnhandled() {
	throw new Error("direct-async-unhandled-marker");
}
asyncUnhandled();

if (typeof ShadowRealm === "function") {
	const realm = new ShadowRealm();
	const runInner = realm.evaluate(`(report) => {
		let cycle;
		cycle = Promise.resolve(1).then(() => cycle);
		cycle.then(undefined, (error) => report(
			error instanceof TypeError &&
			Object.getPrototypeOf(cycle) === Promise.prototype
		));
	}`);
	const crossRealm = new Promise((resolve) => runInner(resolve));
	fulfilled("cross-realm direct capability realm", crossRealm, (value) => value === true);

	const runInnerAsync = realm.evaluate(`(report) => {
		const reason = {};
		async function fulfill() {
			const exact = Promise.resolve(60);
			exact.then = () => report(false);
			return (await exact) + 1;
		}
		async function reject() { throw reason; }
		let cycle;
		async function selfResolve() { await 0; return cycle; }
		cycle = selfResolve();
		const fulfilled = fulfill();
		Promise.all([
			fulfilled.then((value) =>
				value === 61 && Object.getPrototypeOf(fulfilled) === Promise.prototype),
			reject().then(undefined, (error) => error === reason),
			cycle.then(undefined, (error) => error instanceof TypeError),
		]).then((values) => report(values[0] && values[1] && values[2]));
	}`);
	const crossRealmAsync = new Promise((resolve) => runInnerAsync(resolve));
	fulfilled(
		"cross-realm intrinsic and async result realm",
		crossRealmAsync,
		(value) => value === true,
	);
}

// Results with one layout, some of which have a `then` by the time a promise takes them.
class Entries extends Map {}
class Bytes extends Uint8Array {}
const ordinary = {};
for (const [shared, create] of [
	[ordinary, () => Object.create(ordinary)],
	[Entries.prototype, () => new Entries()],
	[Bytes.prototype, () => new Bytes(1)],
]) {
	const becomes = (answer) => (resolve) => resolve(answer);
	const results = [];
	for (let i = 0; i < 12; i++) {
		const value = create();
		value.id = i;
		if (i === 4) shared.then = becomes("inherited");
		if (i === 6) delete shared.then;
		if (i === 8) value.then = becomes("own");
		if (i === 10) {
			Object.defineProperty(shared, "then", {
				configurable: true,
				get() {
					return this.id === 10 ? becomes("getter") : undefined;
				},
			});
		}
		const settled =
			i % 2 === 0 ? new Promise((resolve) => resolve(value)) : (async () => value)();
		results.push(
			settled.then((result) => (typeof result === "string" ? result : result.id)),
		);
	}
	fulfilled(
		"then is read from each result",
		Promise.all(results),
		(values) => values.join() === "0,1,2,3,inherited,inherited,6,7,own,9,getter,11",
	);
}

// Promises with a constructor of their own between others that inherit it.
{
	class Derived extends Promise {}
	const species = [];
	for (let i = 0; i < 6; i++) {
		const promise = Promise.resolve(i);
		if (i === 3) promise.constructor = { [Symbol.species]: Derived };
		species.push(promise.then((value) => value) instanceof Derived);
		ok(
			"resolve keeps its own promises",
			(Promise.resolve(promise) === promise) === (i !== 3),
		);
	}
	ok("constructor is read from each promise", species.indexOf(true) === 3);
	ok("one promise has another species", species.lastIndexOf(true) === 3);

	const receivers = [
		{ then: () => 1 },
		{ a: 0, then: () => 2 },
		{ then: () => 3 },
		Promise.resolve(),
	];
	const answers = receivers.map((receiver) =>
		Promise.prototype.catch.call(receiver, () => {}),
	);
	ok("catch calls the then of its receiver", answers.slice(0, 3).join() === "1,2,3");
	ok("catch of a promise gives a promise", answers[3] instanceof Promise);
	for (const receiver of [undefined, null, 5, {}]) {
		ok(
			"catch needs a then",
			caught(() => Promise.prototype.catch.call(receiver)) instanceof TypeError,
		);
	}
}

Promise.all(checks).then(() => {
	ok("focused checks ran", passed >= 55);
	// The rejection checkpoint runs before the next immediate.
	setImmediate(() => {
		process.removeListener("unhandledRejection", recordUnhandled);
		const expectedMessages = [
			"combinator-handler-unhandled-marker",
			"direct-async-unhandled-marker",
			"direct-intrinsic-unhandled-marker",
			"direct-unhandled-marker",
		];
		ok(
			"reports each ignored rejection",
			unhandledMessages.sort().join() === expectedMessages.join(),
		);
		console.log("promise-direct-capability PASS");
		Promise.reject(new Error("direct-fatal-unhandled-marker"));
	});
});

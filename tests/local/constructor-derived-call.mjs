let checks = 0;
function ok(name, condition) {
	if (!condition) throw new Error(`constructor-derived-call failure: ${name}`);
	checks++;
}

class Service {
	run(value) {
		this.last = value;
		return value + 100;
	}
}

function invokeService(value) {
	try {
		return new Service().run(value);
	} catch (error) {
		return error.message;
	}
}

ok("prototype method", invokeService(5) === 105);
Service.prototype.run = function replacement(value) {
	return value + 200;
};
ok("prototype replacement fallback", invokeService(5) === 205);
let accessorReads = 0;
Object.defineProperty(Service.prototype, "run", {
	configurable: true,
	get() {
		accessorReads++;
		throw new Error("prototype accessor throw");
	},
});
ok(
	"prototype accessor fallback",
	invokeService(5) === "prototype accessor throw" && accessorReads === 1,
);

let capturedReceiver;
function makeCapturedService(offset) {
	return class {
		run(value) {
			capturedReceiver = this;
			this.last = value;
			return value + offset;
		}
	};
}
let CapturedService = makeCapturedService(700);
function invokeCapturedService(value) {
	return new CapturedService().run(value);
}
ok(
	"captured prototype method",
	invokeCapturedService(5) === 705 && capturedReceiver.last === 5,
);
CapturedService = makeCapturedService(800);
ok(
	"same-index closure replacement",
	invokeCapturedService(5) === 805 && capturedReceiver.last === 5,
);

let ReboundService = class {
	run(value) {
		return value + 900;
	}
};
function invokeReboundService(value) {
	return new ReboundService().run(value);
}
ok("constructor binding hit", invokeReboundService(5) === 905);
ReboundService = class {
	run(value) {
		return value + 1000;
	}
};
ok("constructor binding replacement", invokeReboundService(5) === 1005);

class ReturningService {
	constructor() {
		return {
			run(value) {
				return value + 300;
			},
		};
	}

	run(value) {
		return value + 400;
	}
}
ok("explicit object substitution", new ReturningService().run(5) === 305);

class BaseService {
	run(value) {
		return value + 500;
	}
}
class DerivedService extends BaseService {}
ok("derived construction", new DerivedService().run(5) === 505);

const ProxiedService = new Proxy(BaseService, {
	construct() {
		return {
			run(value) {
				return value + 600;
			},
		};
	},
});
ok("proxy construction", new ProxiedService().run(5) === 605);
ok("check count", checks === 10);

console.log("constructor-derived-call PASS");

class Fields {
	base = 1;
	#seed = 3;
	constructor(value) {
		if (value < 0) throw new RangeError("negative field");
		if (value === 0) value = 1;
		this.first = value;
		this.last = value + 1;
		this.target = new.target.name;
	}
	seed() {
		return this.#seed;
	}
}

class MiddleFields extends Fields {
	middle = Fields.prototype.seed.call(this) + 1;
	#increment = 5;
	constructor(value) {
		if (value === 0) {
			super(2);
		} else {
			const adjusted = value + 1;
			super(adjusted);
		}
		this.midLast = this.#increment;
	}
}

class OptionalFields extends MiddleFields {
	leaf = this.middle + 1;
	#result = 6;
	constructor(value, optional) {
		super(value);
		if (optional) {
			this.optional = this.#result;
			this[10] = "ten";
		}
		this[2] = "two";
		this.leafLast = this.#result;
	}
}

class ReplacementFields extends MiddleFields {
	constructor(value) {
		if (value === 0) return { early: true, value };
		super(value);
		if (value === 1) return { late: true, value };
		this.kept = true;
	}
}

class AlternateTarget {
	skipped = 10;
}

function fieldResult(name, construct, prototype) {
	try {
		const value = construct();
		const keys = Object.keys(value);
		console.log(
			JSON.stringify([
				name,
				keys,
				keys.map((key) => value[key]),
				Object.getPrototypeOf(value) === prototype,
				Fields.prototype.seed.call(value),
			]),
		);
	} catch (error) {
		console.log(JSON.stringify([name, error.name, error.message]));
	}
}

function plainResult(name, value) {
	const keys = Object.keys(value);
	console.log(JSON.stringify([name, keys, keys.map((key) => value[key])]));
}

fieldResult("base", () => new Fields(0), Fields.prototype);
fieldResult("throw", () => new Fields(-1), Fields.prototype);
fieldResult("middle first branch", () => new MiddleFields(0), MiddleFields.prototype);
fieldResult("middle second branch", () => new MiddleFields(5), MiddleFields.prototype);
fieldResult(
	"leaf without optional fields",
	() => new OptionalFields(0, false),
	OptionalFields.prototype,
);
fieldResult(
	"leaf with optional fields",
	() => new OptionalFields(5, true),
	OptionalFields.prototype,
);
plainResult("before super replacement", new ReplacementFields(0));
plainResult("after super replacement", new ReplacementFields(1));
fieldResult(
	"retained receiver",
	() => new ReplacementFields(2),
	ReplacementFields.prototype,
);
fieldResult(
	"Reflect.construct uses alternate new.target",
	() => Reflect.construct(OptionalFields, [5, true], AlternateTarget),
	AlternateTarget.prototype,
);
fieldResult(
	"Reflect.construct only runs the requested base body",
	() => Reflect.construct(Fields, [5], OptionalFields),
	OptionalFields.prototype,
);

// One `new` site whose callee only the runtime knows, so each kind of function takes
// the generic construct dispatch and its fallbacks.
class SwappedParent extends Fields {}
Object.setPrototypeOf(SwappedParent, () => {});
const dynamicCallees = [
	["base class", Fields],
	["derived class", MiddleFields],
	[
		"plain function",
		function Plain(value) {
			this.value = value;
		},
	],
	["arrow", (value) => value],
	[
		"method",
		{
			method(value) {
				return value;
			},
		}.method,
	],
	["generator", function* generator() {}],
	["async function", async function asyncFunction() {}],
	[
		"getter",
		Object.getOwnPropertyDescriptor(
			{
				get value() {
					return 1;
				},
			},
			"value",
		).get,
	],
	["bound class", Fields.bind(null, 7)],
	[
		"derived without super",
		class extends Fields {
			constructor() {}
		},
	],
	[
		"derived reading this before super",
		class extends Fields {
			constructor(value) {
				this.early = value;
				super(value);
			}
		},
	],
	[
		"derived returning a primitive",
		class extends Fields {
			constructor(value) {
				super(value);
				return value;
			}
		},
	],
	["parent that is not a constructor", SwappedParent],
];
for (let round = 0; round < 2; round++) {
	for (const [name, callee] of dynamicCallees) {
		try {
			const value = new callee(3);
			const keys = Object.keys(value);
			console.log(
				JSON.stringify([
					name,
					keys,
					keys.map((key) => value[key]),
					Object.getPrototypeOf(value).constructor.name,
				]),
			);
		} catch (error) {
			console.log(JSON.stringify([name, error.name]));
		}
	}
}

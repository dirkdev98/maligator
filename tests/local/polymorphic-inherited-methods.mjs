class Standard {
	quote() {
		return this.amount + 1;
	}
}

class Priority {
	quote() {
		return this.amount + 2;
	}
}

class Volume {
	quote() {
		return this.amount + 3;
	}
}

function invoke(rule) {
	return rule.quote();
}

const standard = new Standard();
const priority = new Priority();
const volume = new Volume();
const rules = [standard, priority, volume];
standard.amount = 10;
priority.amount = 20;
volume.amount = 30;
const before = [];
for (let index = 0; index < 12; index++) before.push(invoke(rules[index % rules.length]));

switch (process.env.INHERITED_METHOD_CASE) {
	case "prototype replacement invalidates an alternate row":
		Priority.prototype.quote = function () {
			return this.amount * 2;
		};
		break;
	case "an inherited getter receives the current receiver":
		Object.defineProperty(Volume.prototype, "quote", {
			get() {
				const price = this.amount;
				return () => price * 3;
			},
		});
		break;
	case "own shadowing takes precedence after a shape change":
		Object.defineProperty(standard, "quote", {
			value() {
				return this.amount * 4;
			},
			configurable: true,
		});
		break;
	default:
		throw new Error("Unrecognized fixture scenario");
}
console.log(JSON.stringify([before, rules.map(invoke)]));

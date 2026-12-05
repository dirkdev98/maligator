let ownCalls = 0;
let inheritedCalls = 0;

function own() {}
Object.defineProperty(own, "ownValue", {
	get() {
		ownCalls++;
		return 2;
	},
});

// A small class getter would be probed and inlined at the loop's read, leaving no
// static load to profile.
class Base {}
Object.defineProperty(Base.prototype, "inheritedValue", {
	get() {
		inheritedCalls++;
		return 3;
	},
});
class Child extends Base {}
const inherited = new Child();
const absent = [];

let total = 0;
for (let i = 0; i < 50; i++) {
	total += own.ownValue;
	total += inherited.inheritedValue;
	total += absent.missingValue === undefined ? 1 : 0;
}
console.log(total, ownCalls, inheritedCalls);

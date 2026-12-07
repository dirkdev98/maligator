// A loop reads a name two classes define as getters through a callback its helper
// inlines. The getters it dispatches to read another name two classes define as getters,
// which the loop then probes too. Every read keeps calling the current getter.
let steps = 0;
class Tier {
	get amount() {
		return undefined;
	}
	get step() {
		return 1;
	}
}
class MiddleTier extends Tier {
	get amount() {
		steps = (steps + this.step) | 0;
		return steps;
	}
}
class LeafTier extends MiddleTier {
	get step() {
		return 2;
	}
}
const tiers = [new MiddleTier(), new LeafTier(), new Tier()];
function repeat(rounds, read) {
	let last;
	for (let round = 0; round < rounds; round++) last = read(round);
	return last;
}
const readTier = (round) => tiers[round % 3].amount;
const lines = [`steady ${repeat(3000, readTier)} ${steps}`];
Object.defineProperty(LeafTier.prototype, "step", {
	get() {
		return 10;
	},
	configurable: true,
});
lines.push(`step redefined ${repeat(30, readTier)} ${steps}`);
Object.defineProperty(tiers[0], "amount", { value: "own" });
lines.push(`own amount ${repeat(30, readTier)} ${steps}`);
console.log(lines.join("\n"));

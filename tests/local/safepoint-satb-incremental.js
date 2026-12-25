// The holder keeps `dead` alive until the C entry has tenured it, so only a major
// collection, whose snapshot includes the suspended frame, can clear the weak target.
let holder;

function* suspendedFrame(round) {
	const dead = { round };
	holder = dead;
	yield new WeakRef(dead);
	return round + 1;
}

// More than one marking step traces, so the generator resumes before the last one.
globalThis.__satbBallast = Array.from({ length: 40_000 }, (_, index) => ({ index }));

const generator = suspendedFrame(16);
globalThis.__satbWeak = generator.next().value;
globalThis.__satbRelease = () => {
	holder = undefined;
};
globalThis.__satbResume = () => generator.next().value;

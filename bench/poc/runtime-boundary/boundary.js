function readOwner(owner) {
	try {
		return owner.value;
	} finally {
		cleanup();
	}
}

// The program caller.c stands in for. Node runs it as the oracle for the frame
// location a throwing getter reports and for how often the finally block runs.
let cleanupCalls = 0;
globalThis.cleanup = () => {
	cleanupCalls++;
};
const owner = Object.defineProperty({}, "value", {
	get() {
		throw new Error("getter threw");
	},
});
try {
	readOwner(owner);
} catch (error) {
	const frame = /\n {4}at readOwner \(.*:(\d+:\d+)\)/.exec(error.stack);
	console.log(
		JSON.stringify({ message: error.message, readOwnerAt: frame?.[1], cleanupCalls }),
	);
}

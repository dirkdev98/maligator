let initialized = { value: 17 };

function readInitialized() {
	return initialized;
}

let checksum = 0;
for (let index = 0; index < 20_000; index++) {
	checksum += readInitialized().value;
}

function readBeforeInitialization(survivor) {
	let outcome;
	try {
		outcome = unavailable;
	} catch (error) {
		if (!(error instanceof ReferenceError)) throw error;
		if (survivor.value !== 42) throw new Error("live root was lost");
		outcome = survivor;
	}
	let unavailable = 1;
	return outcome;
}

const survivor = { value: 42 };
const outcome = readBeforeInitialization(survivor);
if (checksum !== 340_000) throw new Error("initialized TDZ fast path");
if (outcome !== survivor) throw new Error("TDZ fallback did not throw");

console.log("tdz-root-mask PASS");

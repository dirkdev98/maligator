function loadProbe(value) {
	return value.probe;
}

const proto = { probe: 1 };
const receiver = Object.create(proto);
const initialReads = 10;
const updatedReads = 5;
for (let i = 0; i < initialReads; i++) {
	if (loadProbe(receiver) !== 1) throw new Error("FAIL initial inherited slot value");
}
proto.probe = 2;
for (let i = 0; i < updatedReads; i++) {
	if (loadProbe(receiver) !== 2) throw new Error("FAIL updated inherited slot value");
}
console.log("probe reads=" + (initialReads + updatedReads));
console.log("inherited-property-slot-cache PASS");

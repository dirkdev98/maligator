// Without Node's `process`, a listener's error still ends the program like a timer's.
const target = new EventTarget();
target.addEventListener("note", () => {
	throw new Error("from the listener");
});
target.addEventListener("note", () => console.log("next listener"));
console.log("dispatched", target.dispatchEvent(new Event("note")));

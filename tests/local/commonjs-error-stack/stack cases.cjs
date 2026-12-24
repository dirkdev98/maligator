Error.stackTraceLimit = 30;
const text = (value) =>
	console.log(
		value.stack
			.split("\n")
			.slice(1)
			.filter((line) => line.includes(__dirname))
			.join("\n"),
	);
function take() {
	return new Error();
}
function captured() {
	const target = {};
	Error.captureStackTrace(target);
	return target;
}
function Ordinary() {
	return take();
}
class Constructed {
	constructor() {
		return captured();
	}
}
class Field {
	value = take();
}
class Static {
	static {
		this.value = captured();
	}
}
text(new Ordinary());
text(Ordinary());
text(new Constructed());
text(new Field().value);
text(Static.value);
Error.prepareStackTrace = (_, sites) =>
	sites
		.filter((site) => site.getFileName()?.startsWith(__dirname))
		.map((site) => [
			site.getFileName(),
			site.getFunctionName(),
			site.isConstructor(),
			site.toString(),
		]);
for (const value of [new Ordinary(), Ordinary(), new Constructed(), new Field().value]) {
	console.log(JSON.stringify(value.stack));
}
class CustomStatic {
	static {
		console.log(JSON.stringify(captured().stack));
	}
}

// Prints local fields and setters of dates around the changes of a time zone, for a comparison
// with what Node prints in the same zone.
const HOUR = 3600000;
const fields = (date) =>
	[
		date.getTime(),
		date.getFullYear(),
		date.getMonth(),
		date.getDate(),
		date.getDay(),
		date.getHours(),
		date.getMinutes(),
		date.getSeconds(),
		date.getMilliseconds(),
		date.getTimezoneOffset(),
	].join(",");

// Every change of offset from 1990 to 2029, by bisection.
const changes = [];
for (let time = Date.UTC(1990, 0, 1); time < Date.UTC(2030, 0, 1); time += 24 * HOUR) {
	const offset = new Date(time).getTimezoneOffset();
	if (new Date(time + 24 * HOUR).getTimezoneOffset() === offset) continue;
	let before = time;
	let after = time + 24 * HOUR;
	while (after - before > 1) {
		const middle = Math.floor((before + after) / 2);
		if (new Date(middle).getTimezoneOffset() === offset) before = middle;
		else after = middle;
	}
	changes.push(after);
}
console.log("changes", changes.length);

// Two dates on both sides, read in turns.
for (const change of changes) {
	const before = new Date(change - 1);
	const after = new Date(change);
	console.log(fields(before), fields(after), fields(before));
	for (const distance of [-50, -49, -25, -2, -1, 0, 1, 2, 25, 47, 49]) {
		const date = new Date(change + distance * HOUR);
		const local = new Date(
			date.getFullYear(),
			date.getMonth(),
			date.getDate(),
			date.getHours(),
			30,
		);
		const moved = new Date(date);
		moved.setHours(moved.getHours() + 1, 15);
		const nextDay = new Date(date);
		nextDay.setDate(nextDay.getDate() + 1);
		const nextMonth = new Date(date);
		nextMonth.setMonth(nextMonth.getMonth() + 1);
		console.log(
			distance,
			fields(local),
			moved.getTime(),
			nextDay.getTime(),
			nextMonth.getTime(),
		);
	}
}

// A setter goes on with the time from before a conversion that changes the date.
const changed = new Date(2024, 5, 15, 12, 30, 45, 678);
changed.setHours({
	valueOf() {
		changed.setTime(0);
		return 1;
	},
});
console.log("converted", fields(changed));

const set = (start, name, ...values) => {
	const date = new Date(start);
	const result = date[name](...values);
	console.log(name, values.join(), result, date.getTime());
};
for (const start of [NaN, 0, -1, 951782400000, -62198755200000, 8.64e15, -8.64e15]) {
	for (const suffix of ["", "UTC"]) {
		set(start, `set${suffix}FullYear`, 2000, 1, 29);
		set(start, `set${suffix}FullYear`, -1);
		set(start, `set${suffix}Month`, 25);
		set(start, `set${suffix}Month`, -1, -1);
		set(start, `set${suffix}Date`, 0);
		set(start, `set${suffix}Date`, 1e8);
		set(start, `set${suffix}Date`, -2e8);
		set(start, `set${suffix}Date`, NaN);
		set(start, `set${suffix}Date`);
		set(start, `set${suffix}Date`, 1.9);
		set(start, `set${suffix}Hours`, 25, 61, 61, 1001);
		set(start, `set${suffix}Hours`, -1);
		set(start, `set${suffix}Minutes`, 1e11);
		set(start, `set${suffix}Minutes`, -0.5, Infinity);
		set(start, `set${suffix}Seconds`, 20, -1);
		set(start, `set${suffix}Milliseconds`, 2 ** 24 + 1);
		set(start, `set${suffix}Milliseconds`, 1, 2, 3);
	}
	set(start, "setYear", 99);
	set(start, "setYear", 99, 5);
	set(start, "setYear", 1e6);
}
for (const values of [
	[2024],
	[NaN],
	[99, 1],
	[2024, 13, 32, 25, 61, 61, 1001],
	[2024, -13, -32, -25, -61, -61, -1001],
	[275760, 8, 13],
	[275760, 8, 13, 0, 0, 0, 1],
	[1970, 0, 1, 2 ** 33, -60 * 2 ** 33],
	[2024, 1.9, 1.9],
	[2024, undefined],
]) {
	console.log("UTC", values.join(), Date.UTC(...values));
	if (values.length > 1)
		console.log("local", values.join(), new Date(...values).getTime());
}

function createReport(minimum, prefix) {
	const amounts = new Map();
	const listeners = [];
	let accepted = 0;
	let rejected = 0;

	function notify(kind, item) {
		for (const listener of listeners) listener(kind, item);
	}

	return {
		subscribe(listener) {
			listeners.push(listener);
			return () => {
				const index = listeners.indexOf(listener);
				if (index >= 0) listeners.splice(index, 1);
			};
		},
		accept(item) {
			if (item.amount < minimum) {
				rejected++;
				notify("rejected", item);
				return;
			}
			const key = prefix + item.category;
			amounts.set(key, (amounts.get(key) ?? 0) + item.amount);
			accepted++;
			notify("accepted", item);
		},
		snapshot() {
			const rows = Array.from(amounts, ([key, amount]) => ({ key, amount }));
			rows.sort((left, right) => right.amount - left.amount);
			return { accepted, rejected, rows };
		},
	};
}

function reporter(report) {
	let maximum = 0;
	const recent = [];
	const stop = report.subscribe((kind, item) => {
		if (kind === "accepted") maximum = Math.max(maximum, item.amount);
		recent.push(item.category);
		if (recent.length > 4) recent.shift();
	});
	return () => {
		stop();
		return { ...report.snapshot(), maximum, recent };
	};
}

const orders = JSON.parse(process.argv[2] ?? "[]");
const filters = [createReport(10, "retail:"), createReport(100, "wholesale:")];
const finish = filters.map(reporter);
for (const item of orders) {
	for (const report of filters) report.accept(item);
}
console.log(JSON.stringify(finish.map((snapshot) => snapshot())));

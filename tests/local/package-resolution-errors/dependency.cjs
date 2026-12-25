function report(error) {
	console.log(
		JSON.stringify([
			error.constructor.name,
			error.code,
			error.message,
			error.requireStack,
			String(error),
			error.stack.split("\n")[0],
		]),
	);
}

exports.run = async function run() {
	for (const request of [
		"sealed",
		"sealed/private",
		"sealed/invalid",
		"sealed/segments",
		"sealed/array",
		"sealed/missing",
		"#absent",
		"#invalid",
		"absent/subpath",
		"./absent.cjs",
	]) {
		try {
			require(request);
		} catch (error) {
			report(error);
		}
		try {
			require.resolve(request);
		} catch (error) {
			report(error);
		}
		try {
			await import(request);
		} catch (error) {
			report(error);
		}
	}
	try {
		await import("sealed/private");
	} catch (error) {
		report(error);
	}
};

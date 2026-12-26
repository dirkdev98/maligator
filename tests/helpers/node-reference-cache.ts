/** Shares a deterministic Node oracle across native test variants in one file. */
export function cacheNodeReference<Scenario, Output>(
	run: (scenario: Scenario) => Output,
): (scenario: Scenario) => Output {
	const outputs = new Map<Scenario, { output: Output }>();
	return (scenario) => {
		const previous = outputs.get(scenario);
		if (previous !== undefined) return previous.output;
		const output = run(scenario);
		outputs.set(scenario, { output });
		return output;
	};
}

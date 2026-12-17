function mixer(name: string, start: number, steps: number): string {
	const body = Array.from({ length: steps }, (_, index) => {
		const step = start + index;
		return `if ((value & ${1 << (step % 16)}) === 0) value = Math.imul(value + ${step + 1}, 33);
else value = Math.imul(value ^ ${step + 1}, 17);`;
	});
	return `function ${name}(value) {
${body.join("\n")}
return value;
}`;
}

export function independentFunctions(): string {
	const mixers = Array.from({ length: 96 }, (_, index) =>
		mixer(`mix${index}`, index * 24, 24),
	);
	const calls = mixers.map((_, index) => `mix${index}(seed)`);
	return `${mixers.join("\n")}\nconst seed = Number(process.argv[2]);\nconsole.log(${calls.join(", ")});\n`;
}

export function dominantFunction(): string {
	return `${mixer("mix", 0, 768)}\nconsole.log(mix(Number(process.argv[2])));\n`;
}

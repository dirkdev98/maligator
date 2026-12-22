function descend(callback) {
	for (let i = 0; i < 2; i++) callback();
}

const recurse = new Proxy(() => descend(recurse), {});
try {
	descend(recurse);
} catch (error) {
	console.log(error.name);
}

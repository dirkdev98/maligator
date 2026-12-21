export async function suspend(wait, a, b, c, after) {
	await wait;
	after(a, b, c);
}

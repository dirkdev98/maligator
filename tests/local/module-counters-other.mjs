export let total = 0;
export let latest = null;
export const add = (value) => {
	total += value;
	return (latest = { value });
};

const id = JSON.parse('"node:os"');
try {
	require(id);
} catch (error) {
	console.log(JSON.stringify({ code: error.code, message: error.message }));
}

module.exports = {
	filename: __filename,
	dirname: __dirname,
	moduleFilename: module.filename,
	id: module.id,
	main: require.main,
	isMain: require.main === module,
};

const { runCli } = require('../dist/modules/metrics/metrics-compare');

process.exit(runCli(process.argv.slice(2)));

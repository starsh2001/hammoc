// RU-14.2 v2 #8 fixture: a container whose boot never finishes — it takes
// the start message and then never beats (the isolate build awaiting an
// esbuild service that never answers). Leaves with its host.
process.on('message', () => {});
process.on('disconnect', () => process.exit(0));
setInterval(() => {}, 1000);

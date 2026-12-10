// Test-only child preload. Expose slow synchronous imports even before Nest logs.
const Module = require('node:module');
const start = performance.now();
const elapsed = () => Math.round(performance.now() - start);
console.error('[e2e] child preload', elapsed());
const load = Module._load;
Module._load = function (name, ...args) {
  const before = elapsed();
  const result = load.call(this, name, ...args);
  if (elapsed() - before >= 1000) console.error('[e2e] loaded', name, elapsed() - before, 'ms');
  return result;
};

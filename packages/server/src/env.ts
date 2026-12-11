// Default NODE_ENV to 'production' when it is not already set.
//
// This module has side effects only and MUST be the first import in index.ts.
// ES module static imports are hoisted and evaluated in source order before the
// importing module's body, so importing this first guarantees NODE_ENV is set
// before app.ts / logger.ts (which read it at module-load time) are evaluated.
//
// The built dist is only ever the production artifact: the dev entry (dev.ts)
// sets 'development' before importing index.js, and vitest sets its own env.
// With this default in place, `node dist/index.js` no longer needs a cross-env
// wrapper to force production mode, so the start script stays a plain node call
// and does not depend on a hoisted binary being present in node_modules.
//
// Defaulting to 'production' is the fail-secure direction: it enables secure
// cookies, static client serving, and error-detail hiding when the env is
// otherwise ambiguous.
if (!process.env.NODE_ENV) {
  process.env.NODE_ENV = 'production';
}

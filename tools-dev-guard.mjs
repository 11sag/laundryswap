// Every test and the local site write to whatever @vercel/blob turns out to be.
// Without the dev loader that is the real store, so a run on a machine holding
// a real token would write test records into the live ledgers. This stops the
// run before any handler is loaded unless the in-memory stand-in is the one in use.
// Import it first, before anything that reads or writes the store.
const stub = await import('./tools-dev-blob-stub.mjs');
const used = await import('@vercel/blob').catch(() => null);
if (!used || used.knobs !== stub.knobs) {
  console.error('Stopped before touching any store. Run it with: node --import ./tools-dev-register.mjs ' + String(process.argv[1] || '').split('/').pop());
  process.exit(1);
}
// Nothing below should ever reach the real store, even by mistake.
delete process.env.BLOB_READ_WRITE_TOKEN;

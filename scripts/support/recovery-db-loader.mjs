// Test-only dependency injection: never import the app's production DB bootstrap.
export async function resolve(specifier, context, nextResolve) {
  const out = await nextResolve(specifier, context);
  if (out.url.endsWith('/server/db.js')) {
    if (process.env.RECOVERY_ISOLATED_TEST !== '1') throw new Error('Recovery DB loader is for isolated tests only.');
    return { url: 'data:text/javascript,export function getDb(){if(!globalThis.__recoveryTestDb)throw new Error("Missing isolated test DB");return globalThis.__recoveryTestDb};export function getSetting(){throw new Error("Not allowed in recovery tests")};export function getExchangeRate(){throw new Error("Not allowed in recovery tests")};export function newId(){throw new Error("Order creation prohibited in recovery tests")}', shortCircuit: true };
  }
  return out;
}

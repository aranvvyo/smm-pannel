// TEST-ONLY resolve hook. The sandbox lacks the dotenv package. This maps the bare
// specifier 'dotenv/config' to an empty module so server/config.js can load. It does
// not read or write any .env file and changes no behaviour otherwise.
export async function resolve(specifier, context, next) {
  if (specifier === 'dotenv/config') return { url: 'data:text/javascript,export {}', shortCircuit: true };
  return next(specifier, context);
}

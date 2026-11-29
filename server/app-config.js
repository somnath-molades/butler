// Store-backed runtime config: a thin wrapper the server reads per request. On first boot,
// env values seed the store (back-compat for env-configured boxes), then the store is the source.

export function seedFromEnv(store, env = process.env) {
  const seeds = [
    ['public_url', env.BUTLER_PUBLIC_URL, false], // used only for the setup-code log line
    ['api_key', env.ANTHROPIC_API_KEY, true], // fed to agent turns
  ];
  for (const [key, val, secret] of seeds) if (val && !store.has(key)) store.set(key, val, { secret });
}

export function makeConfig(store) {
  return {
    get: (k) => store.get(k),
    set: (k, v, o) => store.set(k, v, o),
    setMany: (entries) => store.setMany(entries),
    has: (k) => store.has(k),
    delete: (k) => store.delete(k),
  };
}

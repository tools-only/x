export type ReviewPolicy = { adapt_every: number; adapt_on_failure: boolean; adapt_rounds: number; adapt_timeout_seconds: number };

export function reviewPolicy(body: string): ReviewPolicy {
  const values = body.trim().startsWith("{") ? JSON.parse(body) : Object.fromEntries(
    body.split(/\r?\n/).filter(line => /^adapt_\w+\s*:/.test(line)).map(line => {
      const separator = line.indexOf(":");
      return [line.slice(0, separator).trim(), line.slice(separator + 1).trim()];
    }));
  const policy: ReviewPolicy = { adapt_every: 1, adapt_on_failure: true, adapt_rounds: 0, adapt_timeout_seconds: 600 };
  for (const key of ["adapt_every", "adapt_rounds", "adapt_timeout_seconds"] as const) {
    if (values[key] === undefined) continue;
    const raw: unknown = values[key];
    const value = typeof raw === "number" || typeof raw === "string" && /^\d+$/.test(raw) ? Number(raw) : NaN;
    const minimum = key === "adapt_timeout_seconds" ? 1 : 0;
    const maximum = key === "adapt_timeout_seconds" ? 1800 : Number.MAX_SAFE_INTEGER;
    if (!Number.isSafeInteger(value) || value < minimum || value > maximum) throw new Error(`invalid ${key}: expected ${minimum}..${maximum}`);
    policy[key] = value;
  }
  if (values.adapt_on_failure !== undefined) {
    if (![true, false, "true", "false"].includes(values.adapt_on_failure)) throw new Error("invalid adapt_on_failure: expected boolean");
    policy.adapt_on_failure = values.adapt_on_failure === true || values.adapt_on_failure === "true";
  }
  return policy;
}

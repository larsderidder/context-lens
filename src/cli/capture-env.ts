const CAPTURE_ENV_KEYS = [
  "PI_CODING_AGENT_DIR",
  "ANTHROPIC_BASE_URL",
  "OPENAI_BASE_URL",
  "https_proxy",
  "HTTPS_PROXY",
  "NPM_CONFIG_HTTPS_PROXY",
  "WSS_PROXY",
  "NODE_USE_ENV_PROXY",
  "SSL_CERT_FILE",
  "NODE_EXTRA_CA_CERTS",
  "REQUESTS_CA_BUNDLE",
] as const;

/** Remember only routing settings, never credentials or the complete environment. */
export function snapshotCaptureEnv(env: NodeJS.ProcessEnv): string {
  const original: Record<string, string | null> = {};
  for (const key of CAPTURE_ENV_KEYS) {
    original[key] = env[key] ?? null;
  }
  return JSON.stringify(original);
}

/** Restore the routing that existed before capture, preserving unrelated settings. */
export function restoreCaptureEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  let original: unknown;
  try {
    original = JSON.parse(env.CONTEXT_LENS_ORIGINAL_ENV ?? "");
  } catch {
    throw new Error(
      "Original routing is unavailable. Restart Pi outside Context Lens to disable capture.",
    );
  }
  if (!original || typeof original !== "object" || Array.isArray(original)) {
    throw new Error("Invalid original capture environment.");
  }
  const values = original as Record<string, unknown>;
  const restored = { ...env };
  for (const key of CAPTURE_ENV_KEYS) {
    const value = values[key];
    if (
      !Object.hasOwn(values, key) ||
      (value !== null && typeof value !== "string")
    ) {
      throw new Error("Invalid original capture environment.");
    }
    if (value === null) {
      delete restored[key];
    } else {
      restored[key] = value;
    }
  }
  delete restored.CONTEXT_LENS_ACTIVE;
  delete restored.CONTEXT_LENS_SOURCE;
  delete restored.CONTEXT_LENS_ORIGINAL_ENV;
  delete restored.CONTEXT_LENS_CONTROL;
  return restored;
}

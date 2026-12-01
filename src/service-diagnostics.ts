import { formatWithOptions } from "node:util";
import { Diagnostics } from "./diagnostics.js";

/** Tee service stderr locally without changing stream or fatal-error semantics. */
export function installServiceDiagnostics(service: "proxy" | "analysis"): void {
  let defaultPort = "4040";
  if (service === "analysis") {
    defaultPort = "4041";
  }
  const port = Number.parseInt(
    process.env[`CONTEXT_LENS_${service.toUpperCase()}_PORT`] || defaultPort,
    10,
  );
  let label = "invalid";
  if (Number.isInteger(port) && port >= 0 && port <= 65535) {
    label = String(port);
  }
  const diagnostics = new Diagnostics(
    `${service}-${label}`,
    `Warning: ${service} diagnostics unavailable; service will continue.`,
  );
  const stderrWrite = process.stderr.write;
  process.stderr.write = function (chunk, ...args) {
    let bytes: Buffer;
    if (typeof chunk === "string") {
      let encoding: BufferEncoding = "utf8";
      if (typeof args[0] === "string") {
        encoding = args[0];
      }
      bytes = Buffer.from(chunk, encoding);
    } else {
      bytes = Buffer.from(chunk);
    }
    diagnostics.write("stderr", bytes);
    return Reflect.apply(stderrWrite, this, [chunk, ...args]);
  };

  // Node's native fatal report bypasses stderr.write. Observe, never handle it.
  process.on("uncaughtExceptionMonitor", (error, origin) => {
    diagnostics.flushSync();
    let detail = "Fatal error";
    try {
      detail = formatWithOptions({ customInspect: false }, error);
    } catch {
      // A broken error formatter must not replace Node's fatal handling.
    }
    diagnostics.write("stderr", Buffer.from(`${origin}: ${detail}\n`));
    diagnostics.flushSync();
  });
  process.once("exit", () => {
    diagnostics.closeSync();
  });
}

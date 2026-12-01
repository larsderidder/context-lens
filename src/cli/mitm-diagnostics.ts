import { type DiagnosticOptions, Diagnostics } from "../diagnostics.js";

/** Private, bounded runtime logs. One writer owns each mitmproxy port. */
export class MitmDiagnostics extends Diagnostics {
  constructor(port: number, options: DiagnosticOptions = {}) {
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new RangeError("Invalid mitmproxy port");
    }
    super(
      `mitmproxy-${port}`,
      "Warning: mitmproxy diagnostics unavailable; capture will continue.",
      options,
    );
  }
}

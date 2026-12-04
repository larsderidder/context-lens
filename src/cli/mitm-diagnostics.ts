import { type DiagnosticOptions, Diagnostics } from "../diagnostics.js";

/** Private, bounded runtime logs for fixed ports or OS-assigned listeners. */
export class MitmDiagnostics extends Diagnostics {
  constructor(port: number, options: DiagnosticOptions = {}) {
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      throw new RangeError("Invalid mitmproxy port");
    }
    let name = `mitmproxy-${port}`;
    if (port === 0) {
      name = `mitmproxy-auto-${process.pid}`;
    }
    super(
      name,
      "Warning: mitmproxy diagnostics unavailable; capture will continue.",
      options,
    );
  }
}

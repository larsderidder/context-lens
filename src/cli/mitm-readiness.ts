import { lstatSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Private, per-launch handshake shared with the bundled mitmproxy addon. */
export class MitmReadiness {
  readonly directory = mkdtempSync(join(tmpdir(), "context-lens-mitm-"));
  readonly path = join(this.directory, "ready.json");

  /** Return the bound port only after the spawned addon publishes its identity. */
  readPort(pid: number | undefined, expectedPort: number): number | undefined {
    let content: string;
    try {
      const file = lstatSync(this.path);
      if (!file.isFile() || file.size > 1024) {
        throw new Error("Invalid mitmproxy readiness file");
      }
      content = readFileSync(this.path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return undefined;
      }
      throw error;
    }
    const ready: unknown = JSON.parse(content);
    if (
      !ready ||
      typeof ready !== "object" ||
      !("version" in ready) ||
      ready.version !== 1 ||
      !("pid" in ready) ||
      ready.pid !== pid ||
      !("host" in ready) ||
      ready.host !== "127.0.0.1" ||
      !("port" in ready) ||
      typeof ready.port !== "number" ||
      !Number.isInteger(ready.port) ||
      ready.port < 1 ||
      ready.port > 65535 ||
      (expectedPort !== 0 && ready.port !== expectedPort)
    ) {
      throw new Error("Invalid mitmproxy readiness message");
    }
    return ready.port;
  }

  /** Remove the handshake after startup or any failed launch. */
  close(): void {
    rmSync(this.directory, { recursive: true, force: true });
  }
}

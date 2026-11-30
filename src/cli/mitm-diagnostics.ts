import { constants } from "node:fs";
import { type FileHandle, lstat, mkdir, open, rename } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";

const MAX_QUEUE_BYTES = 256 * 1024;
const MAX_LINE_BYTES = 16 * 1024;
const DROPPED_OUTPUT = "[diagnostic output dropped: queue full]";
const DROPPED_LINE = "[diagnostic line dropped: too long]";
type Stream = "stdout" | "stderr";

type PendingLine = { bytes: Buffer; dropping: boolean };

/** Redact complete lines, never fragments that could split a credential. */
function redact(line: string): string {
  return stripVTControlCharacters(line)
    .replace(/\p{Cc}/gu, " ")
    .replace(/(\b[a-z][a-z\d+.-]*:\/\/)[^\s/]*@/gi, "$1[REDACTED]@")
    .replace(/(\b[a-z][a-z\d+.-]*:\/\/[^\s?]+)\?[^\s"'<>]*/gi, "$1?[REDACTED]")
    .replace(/([?&][^\s=&#]+)=.*/g, "$1=[REDACTED]")
    .replace(
      /\b((?:proxy-)?authorization|(?:set-)?cookie|(?:x-)?api[-_]?key|x-auth-token|access[-_]?token|refresh[-_]?token|token|password|passwd|secret|client[-_]?secret|signature)["']?\s*[:=].*/gi,
      "$1=[REDACTED]",
    )
    .replace(/\b(Bearer|Basic)\s+.*/gi, "$1 [REDACTED]");
}

/** Private, bounded runtime logs. One writer owns each mitmproxy port. */
export class MitmDiagnostics {
  readonly path: string;
  private readonly directory: string;
  private readonly maxBytes: number;
  private readonly lineLimit: number;
  private readonly lines: Record<Stream, PendingLine> = {
    stdout: { bytes: Buffer.alloc(0), dropping: false },
    stderr: { bytes: Buffer.alloc(0), dropping: false },
  };
  private readonly queue: Buffer[] = [];
  private queuedBytes = 0;
  private dropped = false;
  private failed = false;
  private closed = false;
  private file?: FileHandle;
  private size = 0;
  private worker?: Promise<void>;
  private closing?: Promise<void>;

  constructor(
    port: number,
    options: { directory?: string; maxBytes?: number } = {},
  ) {
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new RangeError("Invalid mitmproxy port");
    }
    this.maxBytes = options.maxBytes ?? 1024 * 1024;
    if (!Number.isSafeInteger(this.maxBytes) || this.maxBytes < 128) {
      throw new RangeError("Diagnostic log size must be at least 128 bytes");
    }
    this.directory =
      options.directory ?? join(homedir(), ".context-lens", "logs");
    this.path = join(this.directory, `mitmproxy-${port}.log`);
    this.lineLimit = Math.min(MAX_LINE_BYTES, this.maxBytes - 64);
    this.start();
  }

  /** Consume output synchronously without retaining the caller's chunk. */
  write(stream: Stream, chunk: Buffer): void {
    if (this.closed || this.failed) {
      return;
    }
    const line = this.lines[stream];
    let offset = 0;
    while (offset < chunk.length) {
      const newline = chunk.indexOf(10, offset);
      let end = newline;
      if (end === -1) {
        end = chunk.length;
      }
      if (line.bytes.length + end - offset > this.lineLimit) {
        line.bytes = Buffer.alloc(0);
        line.dropping = true;
      } else if (!line.dropping) {
        line.bytes = Buffer.concat([line.bytes, chunk.subarray(offset, end)]);
      }
      if (newline === -1) {
        break;
      }
      this.flushLine(stream);
      offset = newline + 1;
    }
    this.start();
  }

  /** Flush partial lines and pending writes once; later writes are ignored. */
  close(): Promise<void> {
    if (!this.closing) {
      this.closed = true;
      for (const stream of ["stdout", "stderr"] as const) {
        const line = this.lines[stream];
        if (line.bytes.length || line.dropping) {
          this.flushLine(stream);
        }
      }
      this.start();
      this.closing = this.finish();
    }
    return this.closing;
  }

  private flushLine(stream: Stream): void {
    const line = this.lines[stream];
    let text = DROPPED_LINE;
    if (!line.dropping) {
      text = redact(line.bytes.toString("utf8"));
    }
    line.bytes = Buffer.alloc(0);
    line.dropping = false;
    let record = this.record(stream, text);
    if (record.length > this.maxBytes) {
      record = this.record(stream, DROPPED_LINE);
    }
    if (this.queuedBytes + record.length <= MAX_QUEUE_BYTES) {
      this.queue.push(record);
      this.queuedBytes += record.length;
    } else {
      this.dropped = true;
    }
  }

  private record(stream: Stream, text: string): Buffer {
    return Buffer.from(`${new Date().toISOString()} [${stream}] ${text}\n`);
  }

  private start(): void {
    if (this.worker || this.failed) {
      return;
    }
    this.worker = this.drain().finally(() => {
      this.worker = undefined;
      if (this.queue.length || this.dropped) {
        this.start();
      }
    });
  }

  /** Open without following links or blocking on special files. */
  private async openFile(path: string, create: boolean): Promise<FileHandle> {
    let flags =
      constants.O_WRONLY |
      constants.O_APPEND |
      constants.O_NOFOLLOW |
      constants.O_NONBLOCK;
    if (create) {
      flags |= constants.O_CREAT;
    }
    const file = await open(path, flags, 0o600);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.nlink !== 1) {
        throw new Error("Unsafe diagnostic log file");
      }
      await file.chmod(0o600);
      if (stat.size > this.maxBytes) {
        await file.truncate(0);
      }
      return file;
    } catch (error) {
      await file.close();
      throw error;
    }
  }

  private async initialize(): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    if (!(await lstat(this.directory)).isDirectory()) {
      throw new Error("Unsafe diagnostic log directory");
    }
    for (const suffix of [".1", ".2"]) {
      let backup: FileHandle;
      try {
        backup = await this.openFile(`${this.path}${suffix}`, false);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          continue;
        }
        throw error;
      }
      await backup.close();
    }
    this.file = await this.openFile(this.path, true);
    this.size = (await this.file.stat()).size;
  }

  private async rotate(): Promise<void> {
    await this.file?.close();
    this.file = undefined;
    for (const [from, to] of [
      [".1", ".2"],
      ["", ".1"],
    ]) {
      try {
        await rename(`${this.path}${from}`, `${this.path}${to}`);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          throw error;
        }
      }
    }
    this.file = await this.openFile(this.path, true);
    this.size = 0;
  }

  private async drain(): Promise<void> {
    try {
      if (!this.file) {
        await this.initialize();
      }
      while (this.queue.length || this.dropped) {
        let record = this.queue.shift();
        if (record) {
          this.queuedBytes -= record.length;
        } else {
          record = this.record("stderr", DROPPED_OUTPUT);
          this.dropped = false;
        }
        if (this.size + record.length > this.maxBytes) {
          await this.rotate();
        }
        if (this.file) {
          // FileHandle.write can write fewer bytes than requested.
          let offset = 0;
          while (offset < record.length) {
            const { bytesWritten } = await this.file.write(record, offset);
            if (!bytesWritten) {
              throw new Error("Diagnostic write made no progress");
            }
            offset += bytesWritten;
            this.size += bytesWritten;
          }
        }
      }
    } catch {
      this.fail();
    }
  }

  private fail(): void {
    this.failed = true;
    this.queue.length = 0;
    this.queuedBytes = 0;
    this.dropped = false;
    for (const line of Object.values(this.lines)) {
      line.bytes = Buffer.alloc(0);
      line.dropping = false;
    }
    // Never include child output, paths, or filesystem exception text here.
    console.error(
      "Warning: mitmproxy diagnostics unavailable; capture will continue.",
    );
  }

  private async finish(): Promise<void> {
    while (this.worker) {
      await this.worker;
    }
    try {
      await this.file?.close();
    } catch {
      if (!this.failed) {
        this.fail();
      }
    }
    this.file = undefined;
  }
}

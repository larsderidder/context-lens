import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  renameSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";

const MAX_QUEUE_BYTES = 256 * 1024;
const MAX_LINE_BYTES = 16 * 1024;
const DRAIN_BYTES = 64 * 1024;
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
    .replace(/\b(Bearer|Basic)\s+.*/gi, "$1 [REDACTED]")
    .replace(
      /\b(?:sk-[\w-]{12,}|gh[pousr]_[\w]{12,}|github_pat_[\w]{12,}|AKIA[A-Z\d]{16}|eyJ[\w-]+\.[\w-]+\.[\w-]+)\b/g,
      "[REDACTED]",
    );
}

export interface DiagnosticOptions {
  directory?: string;
  maxBytes?: number;
}

/** Private, bounded runtime logs. One service owns each service/port filename. */
export class Diagnostics {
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
  private file?: number;
  private size = 0;
  private worker?: NodeJS.Immediate;
  private closing?: Promise<void>;

  constructor(
    name: string,
    private readonly warning: string,
    options: DiagnosticOptions = {},
  ) {
    if (
      !/^(?:(?:mitmproxy|proxy|analysis)-(?:\d{1,5}|invalid)|mitmproxy-auto-\d{1,10})$/.test(
        name,
      )
    ) {
      throw new RangeError("Invalid diagnostic log name");
    }
    this.maxBytes = options.maxBytes ?? 1024 * 1024;
    if (!Number.isSafeInteger(this.maxBytes) || this.maxBytes < 128) {
      throw new RangeError("Diagnostic log size must be at least 128 bytes");
    }
    this.directory = resolve(
      options.directory ?? join(homedir(), ".context-lens", "logs"),
    );
    this.path = join(this.directory, `${name}.log`);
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

  /** Flush partial lines and at most the bounded queue, including on fatal exit. */
  flushSync(): void {
    if (this.failed || this.closed) {
      return;
    }
    for (const stream of ["stdout", "stderr"] as const) {
      const line = this.lines[stream];
      if (line.bytes.length || line.dropping) {
        this.flushLine(stream);
      }
    }
    this.cancelWorker();
    this.drain(MAX_QUEUE_BYTES + 1024);
  }

  /** Close immediately without relying on an event loop surviving process.exit. */
  closeSync(): void {
    if (this.closed) {
      return;
    }
    this.flushSync();
    this.closed = true;
    this.cancelWorker();
    try {
      if (this.file !== undefined) {
        closeSync(this.file);
      }
    } catch {
      this.fail();
    }
    this.file = undefined;
  }

  /** Keep the existing asynchronous caller contract; shutdown itself is synchronous. */
  close(): Promise<void> {
    if (!this.closing) {
      this.closeSync();
      this.closing = Promise.resolve();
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

  private cancelWorker(): void {
    if (this.worker) {
      clearImmediate(this.worker);
      this.worker = undefined;
    }
  }

  private start(): void {
    if (this.worker || this.failed || this.closed) {
      return;
    }
    this.worker = setImmediate(() => {
      this.worker = undefined;
      this.drain(DRAIN_BYTES);
      if (this.queue.length || this.dropped) {
        this.start();
      }
    });
  }

  /** Open without following links or blocking on special files. */
  private openFile(path: string, create: boolean): number {
    let flags =
      constants.O_WRONLY |
      constants.O_APPEND |
      constants.O_NOFOLLOW |
      constants.O_NONBLOCK;
    if (create) {
      flags |= constants.O_CREAT;
    }
    const file = openSync(path, flags, 0o600);
    try {
      const stat = fstatSync(file);
      if (
        !stat.isFile() ||
        stat.nlink !== 1 ||
        (process.getuid && stat.uid !== process.getuid())
      ) {
        throw new Error("Unsafe diagnostic log file");
      }
      fchmodSync(file, 0o600);
      if (stat.size > this.maxBytes) {
        ftruncateSync(file, 0);
      }
      return file;
    } catch (error) {
      closeSync(file);
      throw error;
    }
  }

  private initialize(): void {
    // HOME and system temporary directories may have trusted symlinked ancestors.
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    if (!lstatSync(this.directory).isDirectory()) {
      throw new Error("Unsafe diagnostic log directory");
    }
    const directory = openSync(
      this.directory,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );
    try {
      if (process.getuid && fstatSync(directory).uid !== process.getuid()) {
        throw new Error("Unsafe diagnostic log directory owner");
      }
      fchmodSync(directory, 0o700);
    } finally {
      closeSync(directory);
    }
    for (const suffix of [".1", ".2"]) {
      try {
        closeSync(this.openFile(`${this.path}${suffix}`, false));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          throw error;
        }
      }
    }
    this.file = this.openFile(this.path, true);
    this.size = fstatSync(this.file).size;
  }

  private rotate(): void {
    if (this.file !== undefined) {
      closeSync(this.file);
      this.file = undefined;
    }
    for (const [from, to] of [
      [".1", ".2"],
      ["", ".1"],
    ]) {
      try {
        renameSync(`${this.path}${from}`, `${this.path}${to}`);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          throw error;
        }
      }
    }
    this.file = this.openFile(this.path, true);
    this.size = fstatSync(this.file).size;
  }

  private drain(budget: number): void {
    if (this.failed) {
      return;
    }
    try {
      if (this.file === undefined) {
        this.initialize();
      }
      let written = 0;
      while ((this.queue.length || this.dropped) && written < budget) {
        let record = this.queue.shift();
        if (record) {
          this.queuedBytes -= record.length;
        } else {
          record = this.record("stderr", DROPPED_OUTPUT);
          this.dropped = false;
        }
        if (this.size + record.length > this.maxBytes) {
          this.rotate();
        }
        if (this.file !== undefined) {
          let offset = 0;
          while (offset < record.length) {
            const bytesWritten = writeSync(this.file, record, offset);
            if (!bytesWritten) {
              throw new Error("Diagnostic write made no progress");
            }
            offset += bytesWritten;
            this.size += bytesWritten;
            written += bytesWritten;
          }
        }
      }
    } catch {
      this.fail();
    }
  }

  private fail(): void {
    if (this.failed) {
      return;
    }
    this.failed = true;
    this.queue.length = 0;
    this.queuedBytes = 0;
    this.dropped = false;
    this.cancelWorker();
    try {
      if (this.file !== undefined) {
        closeSync(this.file);
      }
    } catch {
      // Logging failure must not escape into the service.
    }
    this.file = undefined;
    for (const line of Object.values(this.lines)) {
      line.bytes = Buffer.alloc(0);
      line.dropping = false;
    }
    // Never include captured output, paths, or filesystem exception text here.
    console.error(this.warning);
  }
}

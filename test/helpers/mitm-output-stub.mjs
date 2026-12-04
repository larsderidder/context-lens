#!/usr/bin/env node
import { renameSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";

const pidPath = process.env.MITM_OUTPUT_PID;
writeFileSync(pidPath, String(process.pid));
process.once("SIGTERM", () => {
  rmSync(pidPath, { force: true });
  process.exit(0);
});

const output = Buffer.alloc(512 * 1024, "x");
output[output.length - 1] = 10;
if (process.env.MITM_OUTPUT_MODE === "fail") {
  process.stderr.write(output, () => {
    process.stderr.write("\nfixture binding failure\n", () => {
      rmSync(pidPath, { force: true });
      process.exit(1);
    });
  });
} else {
  // Listen only after flushing more stdout than an unread pipe can hold.
  process.stdout.write(output, () => {
    const port = Number(
      process.argv[process.argv.indexOf("--listen-port") + 1],
    );
    const server = net.createServer((socket) => {
      if (!["runtime", "auto"].includes(process.env.MITM_OUTPUT_MODE)) {
        socket.end();
        return;
      }
      socket.once("data", () => {
        const args = process.argv.slice(2);
        if (
          args.includes("--quiet") ||
          !args.includes("flow_detail=0") ||
          !args.includes("termlog_verbosity=info") ||
          process.env.PYTHONUNBUFFERED !== "1"
        ) {
          process.exit(2);
        }
        process.stdout.write("fixture upstream connection failed\n", () => {
          process.stderr.write("fixture runtime stderr\n", () => {
            socket.end("logged");
          });
        });
      });
    });
    server.listen(port, "127.0.0.1", () => {
      const address = server.address();
      if (["collision", "timeout"].includes(process.env.MITM_OUTPUT_MODE)) {
        process.stdout.write(
          `HTTP(S) proxy listening at 127.0.0.1:${address.port}.\n`,
        );
        if (process.env.MITM_OUTPUT_MODE === "collision") {
          setTimeout(() => {
            process.stdout.write("fixture binding failure\n", () => {
              process.exit(1);
            });
          }, 600);
        }
        return;
      }
      const readyPath = process.env.CONTEXT_LENS_MITM_READY_FILE;
      const ready = {
        version: 1,
        pid: process.pid,
        host: "127.0.0.1",
        port: address.port,
      };
      if (process.env.MITM_OUTPUT_MODE === "wrong-pid") {
        ready.pid += 1;
      }
      const payload = JSON.stringify(ready);
      writeFileSync(`${readyPath}.tmp`, payload.slice(0, 10), { mode: 0o600 });
      // Neither human log wording nor partially written temporary files imply readiness.
      process.stdout.write("fixture listener started\n");
      setTimeout(() => {
        writeFileSync(`${readyPath}.tmp`, payload, { mode: 0o600 });
        renameSync(`${readyPath}.tmp`, readyPath);
      }, 100);
    });
  });
}

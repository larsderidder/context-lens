#!/usr/bin/env node
import { rmSync, writeFileSync } from "node:fs";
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
    net
      .createServer((socket) => {
        if (process.env.MITM_OUTPUT_MODE !== "runtime") {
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
      })
      .listen(port, "localhost");
  });
}

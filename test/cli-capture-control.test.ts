import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { it } from "node:test";

import { registerCaptureControl } from "../src/cli/capture-control.js";

const controlUrl = new URL(
  "../../extensions/capture-control.js",
  import.meta.url,
);
const { detachCapture } = await import(controlUrl.href);

it("releases the private MITM process before acknowledging detachment", {
  timeout: 10000,
}, async () => {
  const mitm = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore",
  });
  const child = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import { detachCapture } from ${JSON.stringify(controlUrl.href)};
    await detachCapture();
    process.send("resumed");
    process.disconnect();
  `,
    ],
    {
      env: { CONTEXT_LENS_CONTROL: "1" },
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    },
  );
  let detached = false;
  let resumed = false;
  registerCaptureControl(child, mitm, () => {
    detached = true;
  });
  child.on("message", (message) => {
    if (message === "resumed") {
      resumed = true;
      assert.ok(mitm.exitCode !== null || mitm.signalCode !== null);
    }
  });
  try {
    const [code] = await once(child, "exit");
    assert.equal(code, 0);
    assert.equal(detached, true);
    assert.equal(resumed, true);
  } finally {
    child.kill("SIGKILL");
    mitm.kill("SIGKILL");
  }
});

it("rejects an unavailable wrapper channel without restarting", async () => {
  await assert.rejects(
    detachCapture({ env: { CONTEXT_LENS_CONTROL: "1" }, connected: false }),
    /channel is unavailable/,
  );
});

it("resumes without an IPC request for older wrappers", async () => {
  await detachCapture({ env: {} });
});

it("supports a wrapper with no MITM listener", { timeout: 10000 }, async () => {
  const child = spawn(
    process.execPath,
    [
      "-e",
      'process.on("message", (message) => { if (message === "context-lens:detached") process.disconnect(); }); process.send("context-lens:detach")',
    ],
    {
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    },
  );
  registerCaptureControl(child, null, () => {});
  try {
    const [code] = await once(child, "exit");
    assert.equal(code, 0);
  } finally {
    child.kill("SIGKILL");
  }
});

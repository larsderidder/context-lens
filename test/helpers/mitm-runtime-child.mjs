import assert from "node:assert/strict";
import net from "node:net";

let mode = process.argv[3];
let port = Number(process.argv[2]);
let host = "127.0.0.1";
if (mode.startsWith("auto")) {
  const proxy = new URL(process.env.https_proxy);
  port = Number(proxy.port);
  host = proxy.hostname;
  assert.ok(port > 0);
  assert.equal(host, "127.0.0.1");
  assert.equal(process.env.WSS_PROXY, proxy.href.replace(/\/$/, ""));
  if (mode.endsWith("-real")) {
    mode = "upstream-failure";
  } else {
    mode = "runtime";
  }
}
console.log("CHILD_STARTED");
if (mode !== "runtime" && mode !== "upstream-failure") {
  process.exit(17);
}

const socket = net.connect(port, host, () => {
  if (mode === "upstream-failure") {
    socket.write(
      `GET http://127.0.0.1:${process.argv[4]}/ HTTP/1.1\r\nHost: 127.0.0.1:${process.argv[4]}\r\nConnection: close\r\n\r\n`,
    );
  } else {
    socket.write("runtime");
  }
});
let response = "";
socket.on("data", (chunk) => {
  response += chunk.toString();
});
socket.on("end", () => {
  if (mode === "upstream-failure") {
    assert.match(response, /^HTTP\/1\.1 50[23]/);
  } else {
    assert.equal(response, "logged");
  }
  process.exit(17);
});
socket.on("error", () => {
  process.exit(1);
});
socket.setTimeout(5000, () => {
  process.exit(1);
});

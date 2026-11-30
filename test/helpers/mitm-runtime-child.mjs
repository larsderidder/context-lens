import assert from "node:assert/strict";
import net from "node:net";

const mode = process.argv[3];
console.log("CHILD_STARTED");
if (mode !== "runtime" && mode !== "upstream-failure") {
  process.exit(17);
}

const socket = net.connect(Number(process.argv[2]), "localhost", () => {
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

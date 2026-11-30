import type { ChildProcess } from "node:child_process";

/** Let the wrapped Pi release its private listener without stopping shared servers. */
export function registerCaptureControl(
  child: ChildProcess,
  mitm: ChildProcess | null,
  onDetach: () => void,
): void {
  child.on("message", (message) => {
    if (message !== "context-lens:detach") {
      return;
    }
    onDetach();
    const acknowledge = () => {
      if (child.connected) {
        child.send("context-lens:detached", () => {});
      }
    };
    if (mitm && mitm.exitCode === null && mitm.signalCode === null) {
      mitm.once("exit", acknowledge);
      mitm.kill();
    } else {
      acknowledge();
    }
  });
}

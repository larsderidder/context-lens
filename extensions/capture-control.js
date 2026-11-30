/** Release the wrapper's private MITM listener before resuming without capture. */
export function detachCapture(runtime = process) {
  if (runtime.env.CONTEXT_LENS_CONTROL !== "1") {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    if (!runtime.connected || typeof runtime.send !== "function") {
      reject(
        new Error("The Context Lens wrapper control channel is unavailable."),
      );
      return;
    }
    const finish = (error) => {
      clearTimeout(timeout);
      runtime.removeListener("message", onMessage);
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    };
    const onMessage = (message) => {
      if (message === "context-lens:detached") {
        finish();
      }
    };
    const timeout = setTimeout(() => {
      finish(new Error("Context Lens did not release its capture listener."));
    }, 5000);
    runtime.on("message", onMessage);
    runtime.send("context-lens:detach", (error) => {
      if (error) {
        finish(new Error("Could not contact the Context Lens wrapper."));
      }
    });
  });
}

import { getUpdateInfo } from "../update-check.js";

export { isNewerVersion, splitSemver } from "../update-check.js";

/** Print a non-blocking update hint using the shared daily check. */
export function checkForUpdate(currentVersion: string): void {
  void getUpdateInfo(currentVersion)
    .then((info) => {
      if (info.updateAvailable && info.latestVersion) {
        printUpdateNotice(currentVersion, info.latestVersion);
      }
    })
    .catch(() => {});
}

export function printUpdateNotice(
  currentVersion: string,
  latestVersion: string,
): void {
  console.error(
    `\nUpdate available: context-lens ${currentVersion} -> ${latestVersion}`,
  );
  console.error("Run: npm install -g context-lens");
  console.error(
    "Skip this check: --no-update-check or CONTEXT_LENS_NO_UPDATE_CHECK=1\n",
  );
}

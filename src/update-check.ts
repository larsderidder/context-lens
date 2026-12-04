import fs from "node:fs";
import https from "node:https";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

interface UpdateCheckCache {
  checkedAt: number;
  latestVersion: string | null;
}

export interface UpdateInfo {
  currentVersion: string;
  latestVersion: string | null;
  updateAvailable: boolean;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_BODY_BYTES = 64 * 1024;
const memoryCache = new Map<string, UpdateCheckCache>();
const pending = new Map<string, Promise<string | null>>();
const STABLE_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const VERSION =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

function isStableVersion(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 64 &&
    value === value.trim() &&
    STABLE_VERSION.test(value)
  );
}

function readCache(cachePath: string): UpdateCheckCache | null {
  const memory = memoryCache.get(cachePath);
  if (memory) {
    return memory;
  }
  try {
    if (fs.statSync(cachePath).size > 4096) {
      return null;
    }
    const parsed = JSON.parse(fs.readFileSync(cachePath, "utf8"));
    if (
      parsed &&
      Number.isFinite(parsed.checkedAt) &&
      (parsed.latestVersion === null || isStableVersion(parsed.latestVersion))
    ) {
      return parsed;
    }
  } catch {}
  return null;
}

function fetchLatestVersion(): Promise<string | null> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (version: string | null) => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(version);
    };
    const req = https.get(
      "https://registry.npmjs.org/context-lens/latest",
      { timeout: 1500, signal: AbortSignal.timeout(1500) },
      (res) => {
        res.on("error", () => {
          finish(null);
        });
        res.on("close", () => {
          finish(null);
        });
        if (res.statusCode !== 200) {
          finish(null);
          res.destroy();
          return;
        }
        let body = "";
        let bytes = 0;
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          bytes += Buffer.byteLength(chunk);
          if (bytes > MAX_BODY_BYTES) {
            finish(null);
            req.destroy();
            return;
          }
          body += chunk;
        });
        res.on("end", () => {
          try {
            const parsed = JSON.parse(body);
            if (isStableVersion(parsed?.version)) {
              finish(parsed.version);
              return;
            }
          } catch {}
          finish(null);
        });
      },
    );
    req.on("error", () => {
      finish(null);
    });
    req.on("timeout", () => {
      finish(null);
      req.destroy();
    });
  });
}

/** Share the daily registry result between CLI and UI, including failed attempts. */
export async function getUpdateInfo(
  currentVersion: string,
): Promise<UpdateInfo> {
  const info: UpdateInfo = {
    currentVersion,
    latestVersion: null,
    updateAvailable: false,
  };
  if (process.env.CONTEXT_LENS_NO_UPDATE_CHECK === "1") {
    return info;
  }
  const cachePath = join(homedir(), ".context-lens", "update-check.json");
  const cached = readCache(cachePath);
  const age = Date.now() - (cached?.checkedAt ?? 0);
  if (cached && age >= 0 && age < DAY_MS) {
    info.latestVersion = cached.latestVersion;
  } else {
    let check = pending.get(cachePath);
    if (!check) {
      check = fetchLatestVersion()
        .catch(() => null)
        .then((latestVersion) => {
          const result = { checkedAt: Date.now(), latestVersion };
          memoryCache.set(cachePath, result);
          try {
            fs.mkdirSync(dirname(cachePath), { recursive: true, mode: 0o700 });
            fs.writeFileSync(cachePath, `${JSON.stringify(result)}\n`, {
              mode: 0o600,
            });
          } catch {}
          return latestVersion;
        })
        .finally(() => {
          pending.delete(cachePath);
        });
      pending.set(cachePath, check);
    }
    info.latestVersion = await check;
  }
  if (info.latestVersion) {
    info.updateAvailable = isNewerVersion(info.latestVersion, currentVersion);
  }
  return info;
}

/** Compare a stable registry release with an installed version. */
export function isNewerVersion(candidate: string, current: string): boolean {
  if (
    !isStableVersion(candidate) ||
    current.length > 64 ||
    current !== current.trim() ||
    !VERSION.test(current)
  ) {
    return false;
  }
  const a = splitSemver(candidate);
  const b = splitSemver(current);
  if (![...a, ...b].every(Number.isSafeInteger)) {
    return false;
  }
  for (let i = 0; i < 3; i++) {
    if (a[i] > b[i]) {
      return true;
    }
    if (a[i] < b[i]) {
      return false;
    }
  }
  return current.split("+", 1)[0].includes("-");
}

/** Read the numeric core of a version, retaining the CLI helper's forgiving parsing. */
export function splitSemver(version: string): [number, number, number] {
  const [major, minor, patch] = version.split(".", 3).map((part) => {
    const parsed = Number.parseInt(part.replace(/[^0-9].*$/, ""), 10);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
    return 0;
  });
  return [major ?? 0, minor ?? 0, patch ?? 0];
}

// starter-slice1/extensions/ptc-mode/settingsFile.ts
// Read-modify-write for Pi's settings.json. Same rules Pi follows: a BOM is fine, anything else unparsable is an
// error and the file is left alone; writers hold the `<real path>.lock` directory; the new file is swapped in whole.

import fs from "node:fs";
import path from "node:path";

type Settings = Record<string, unknown>;

const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_MS = 4_000;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Missing or blank file: `{}`. Damaged or unreadable file: throws. */
export function readSettings(settingsPath: string): Settings {
  let text: string;
  try {
    text = fs.readFileSync(settingsPath, "utf8").replace(/^\ufeff/, "");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return {};
    throw new Error("settings.json 读不了，没有改动");
  }
  if (text.trim() === "") return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // The parser's own message quotes file content, so it is not passed on.
    throw new Error("settings.json 格式有错，没有改动");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("settings.json 最外层不是 { }，没有改动");
  return parsed as Settings;
}

async function acquireLock(lockDir: string): Promise<void> {
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      fs.mkdirSync(lockDir);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "EEXIST" && code !== "EPERM") throw err;
    }
    try {
      if (Date.now() - fs.statSync(lockDir).mtimeMs > LOCK_STALE_MS) fs.rmdirSync(lockDir);
    } catch {
      // Released or cleaned up by someone else in the meantime.
    }
    if (Date.now() > deadline) throw new Error("settings.json 正被占用，没有改动");
    await sleep(25);
  }
}

async function replaceFile(tmp: string, target: string): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      fs.renameSync(tmp, target);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code ?? "";
      if (!["EPERM", "EACCES", "EBUSY"].includes(code) || attempt === 6) throw err;
      await sleep(attempt * 15);
    }
  }
}

/** `mutate` edits the settings in place; return `false` to leave the file untouched. */
export async function updateSettings(settingsPath: string, mutate: (settings: Settings) => boolean): Promise<void> {
  let target = path.resolve(settingsPath);
  try {
    target = fs.realpathSync(settingsPath);
  } catch {
    fs.mkdirSync(path.dirname(target), { recursive: true });
  }
  const lockDir = `${target}.lock`;
  await acquireLock(lockDir);
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  try {
    const settings = readSettings(target);
    if (!mutate(settings)) return;
    fs.writeFileSync(tmp, JSON.stringify(settings, null, 2) + "\n", "utf8");
    await replaceFile(tmp, target);
  } finally {
    fs.rmSync(tmp, { force: true });
    try {
      fs.rmdirSync(lockDir);
    } catch {
      // Already gone.
    }
  }
}

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const home = process.env.HOME || os.homedir() || process.cwd();
const tmpDir = path.join(home, "tmp");
fs.mkdirSync(tmpDir, { recursive: true });

const command = process.platform === "win32" ? "npx.cmd" : "npx";
const result = spawnSync(command, ["playwright", "install", "chromium-headless-shell"], {
  stdio: "inherit",
  shell: true,
  env: {
    ...process.env,
    TMPDIR: tmpDir,
    TMP: tmpDir,
    TEMP: tmpDir,
  },
});

if (result.status !== 0) {
  console.warn(
    "[browser] Chromium headless-shell install failed; the bot will continue and fall back to other browse providers.",
  );
}

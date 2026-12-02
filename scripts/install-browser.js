import { spawnSync } from "node:child_process";

const command = process.platform === "win32" ? "npx.cmd" : "npx";
const result = spawnSync(command, ["playwright", "install", "chromium"], {
  stdio: "inherit",
  shell: true,
});

if (result.status !== 0) {
  console.warn(
    "[browser] Chromium install failed; the bot will continue and fall back to other browse providers.",
  );
}

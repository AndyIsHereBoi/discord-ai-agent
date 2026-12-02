import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

if (process.platform === "win32") process.exit(0);

const home = process.env.HOME || os.homedir() || process.cwd();
const fontDir = path.join(home, ".local", "share", "fonts");
fs.mkdirSync(fontDir, { recursive: true });

const fonts = [
  ["NotoSans-Regular.ttf", "https://raw.githubusercontent.com/googlefonts/noto-fonts/main/hinted/ttf/NotoSans/NotoSans-Regular.ttf"],
  ["NotoSans-Bold.ttf", "https://raw.githubusercontent.com/googlefonts/noto-fonts/main/hinted/ttf/NotoSans/NotoSans-Bold.ttf"],
  ["NotoSans-Italic.ttf", "https://raw.githubusercontent.com/googlefonts/noto-fonts/main/hinted/ttf/NotoSans/NotoSans-Italic.ttf"],
  ["NotoSerif-Regular.ttf", "https://raw.githubusercontent.com/googlefonts/noto-fonts/main/hinted/ttf/NotoSerif/NotoSerif-Regular.ttf"],
  ["NotoSerif-Bold.ttf", "https://raw.githubusercontent.com/googlefonts/noto-fonts/main/hinted/ttf/NotoSerif/NotoSerif-Bold.ttf"],
  ["Roboto-Regular.ttf", "https://raw.githubusercontent.com/googlefonts/roboto/main/src/hinted/Roboto-Regular.ttf"],
  ["Roboto-Bold.ttf", "https://raw.githubusercontent.com/googlefonts/roboto/main/src/hinted/Roboto-Bold.ttf"],
  ["OpenSans-Regular.ttf", "https://raw.githubusercontent.com/googlefonts/opensans/main/fonts/ttf/OpenSans-Regular.ttf"],
  ["OpenSans-Bold.ttf", "https://raw.githubusercontent.com/googlefonts/opensans/main/fonts/ttf/OpenSans-Bold.ttf"],
  ["NotoSansMono-Regular.ttf", "https://raw.githubusercontent.com/googlefonts/noto-fonts/main/hinted/ttf/NotoSansMono/NotoSansMono-Regular.ttf"],
  ["Lato-Regular.ttf", "https://raw.githubusercontent.com/google/fonts/main/ofl/lato/Lato-Regular.ttf"],
  ["Poppins-Regular.ttf", "https://raw.githubusercontent.com/google/fonts/main/ofl/poppins/Poppins-Regular.ttf"],
  ["Montserrat.ttf", "https://raw.githubusercontent.com/google/fonts/main/ofl/montserrat/Montserrat%5Bwght%5D.ttf"],
  ["RobotoCondensed.ttf", "https://raw.githubusercontent.com/google/fonts/main/ofl/robotocondensed/RobotoCondensed%5Bwght%5D.ttf"],
  ["SourceSans3.ttf", "https://raw.githubusercontent.com/google/fonts/main/ofl/sourcesans3/SourceSans3%5Bwght%5D.ttf"],
  ["Bitter.ttf", "https://raw.githubusercontent.com/google/fonts/main/ofl/bitter/Bitter%5Bwght%5D.ttf"],
  ["Inconsolata.ttf", "https://raw.githubusercontent.com/google/fonts/main/ofl/inconsolata/Inconsolata%5Bwdth,wght%5D.ttf"],
  ["FiraSans-Regular.ttf", "https://raw.githubusercontent.com/google/fonts/main/ofl/firasans/FiraSans-Regular.ttf"],
];

for (const [name, url] of fonts) {
  const target = path.join(fontDir, name);
  try {
    if (fs.existsSync(target) && fs.statSync(target).size > 10_000) continue;
    const response = await fetch(url);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length < 10_000) throw new Error("file too small");
    fs.writeFileSync(target, buffer);
    console.log(`[fonts] installed ${name}`);
  } catch (error) {
    console.warn(`[fonts] failed ${name}: ${error.message}`);
  }
}

spawnSync("fc-cache", ["-f"], { stdio: "ignore" });

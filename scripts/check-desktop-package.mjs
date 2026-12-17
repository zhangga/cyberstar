import { existsSync } from "node:fs";
import { join, normalize } from "node:path";
import { extractFile, listPackage, statFile } from "@electron/asar";
import { checkPublicText } from "./public-content.mjs";

// electron-builder runs this on each target before signing or publishing.
export default function checkDesktopPackage({ packager, appOutDir }) {
  const archive = join(packager.getResourcesDir(appOutDir), "app.asar");
  const required = new Set(["dist/desktop/main.js", "dist/server/plugins/meegoAgent.js", "dist/web/index.html"]);
  for (const entry of listPackage(archive)) {
    const file = entry.replaceAll("\\", "/").replace(/^\/+/, "");
    if (file.startsWith("node_modules/")) continue;
    const path = normalize(file);
    if (statFile(archive, path).files) continue;
    required.delete(file);
    if (/^assets\/brand\/[^/]+\.(?:ico|png)$/.test(file)) continue;
    const compiled = /^dist\/((?:desktop|server|shared)\/.+)\.js$/.exec(file);
    if (compiled) {
      if (!existsSync(join(packager.projectDir, "src", compiled[1] + ".ts"))) {
        throw new Error("Stale compiled module in app.asar: " + file);
      }
    } else if (file !== "package.json" && !/^dist\/web\/.+\.(?:html|css|js|svg|ico|png)$/.test(file)) {
      throw new Error("Unexpected application file in app.asar: " + file);
    }
    if (!/\.(?:ico|png)$/.test(file)) checkPublicText(file, extractFile(archive, path).toString("utf8"));
  }
  if (required.size) throw new Error("Missing application files: " + [...required].join(", "));
}

import { isAbsolute, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { affectsWeb } from "./ignore-vercel-build.mjs";

/** Check resolved modules, including lazy imports and files removed by tree shaking. */
export function vercelInputs(
  root = fileURLToPath(new URL("../../../", import.meta.url)),
) {
  return {
    name: "vercel-inputs",
    apply: "build",
    moduleParsed({ id }) {
      if (!isAbsolute(id)) return;
      const path = relative(root, id.split("?", 1)[0]).split(sep).join("/");
      if (path.startsWith("../") || path.split("/").includes("node_modules"))
        return;
      if (!affectsWeb(path)) {
        this.error(
          `Web build imports ${path}, but Vercel skips changes to it. Update apps/web/tools/ignore-vercel-build.mjs and its tests.`,
        );
      }
    },
  };
}

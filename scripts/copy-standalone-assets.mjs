import { cpSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

export function copyStandaloneAssets({ projectRoot = process.cwd(), distDir = process.env.NEXT_DIST_DIR || ".next" } = {}) {
  if (process.env.NEXT_TRACING_ROOT_MODE === "workspace") {
    console.log("[standalone-assets] Skipping workspace-traced CLI build; CLI packaging handles assets");
    return;
  }

  const buildDir = resolve(projectRoot, distDir);
  const standaloneDir = resolve(buildDir, "standalone");

  if (!existsSync(standaloneDir)) {
    console.log(`[standalone-assets] No standalone build found at ${standaloneDir}`);
    return;
  }

  const staticSource = resolve(buildDir, "static");
  const staticDestination = resolve(standaloneDir, distDir, "static");
  if (existsSync(staticSource)) {
    cpSync(staticSource, staticDestination, { recursive: true, force: true });
    console.log(`[standalone-assets] Copied static assets to ${staticDestination}`);
  }

  const publicSource = resolve(projectRoot, "public");
  const publicDestination = resolve(standaloneDir, "public");
  if (existsSync(publicSource)) {
    cpSync(publicSource, publicDestination, { recursive: true, force: true });
    console.log(`[standalone-assets] Copied public assets to ${publicDestination}`);
  }

  // Without it beside server.js the standalone build serves requests unsanitized.
  const serverWrapperSource = resolve(projectRoot, "custom-server.js");
  const serverWrapperDestination = resolve(standaloneDir, "custom-server.js");
  if (existsSync(serverWrapperSource)) {
    cpSync(serverWrapperSource, serverWrapperDestination, { force: true });
    console.log(`[standalone-assets] Copied custom-server.js to ${serverWrapperDestination}`);
  }

  // MITM runs as a separate Node process. Next traces server.js but misses its
  // relative CommonJS dependencies, including the native identity helper.
  const mitmSource = resolve(projectRoot, "src", "mitm");
  if (existsSync(mitmSource)) {
    cpSync(mitmSource, resolve(standaloneDir, "src", "mitm"), { recursive: true, force: true });
    const toolHostsSource = resolve(projectRoot, "src", "shared", "constants", "mitmToolHosts.js");
    if (existsSync(toolHostsSource)) {
      cpSync(toolHostsSource, resolve(standaloneDir, "src", "shared", "constants", "mitmToolHosts.js"), { force: true });
    }
    // Certificate generation is required directly by the subprocess, outside
    // Next's module graph. node-forge has no runtime package dependencies.
    const forgeSource = resolve(projectRoot, "node_modules", "node-forge");
    if (existsSync(forgeSource)) {
      cpSync(forgeSource, resolve(standaloneDir, "node_modules", "node-forge"), { recursive: true, force: true });
    }
    console.log("[standalone-assets] Copied MITM runtime and shared host definitions");
  }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(dirname(fileURLToPath(import.meta.url)), "copy-standalone-assets.mjs")) {
  copyStandaloneAssets();
}

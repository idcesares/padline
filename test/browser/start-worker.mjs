import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { unstable_dev } from "wrangler";

const root = fileURLToPath(new URL("../../", import.meta.url));
const builtConfig = join(root, "dist/padline/wrangler.json");

export default async function startWorker() {
  const config = JSON.parse(await readFile(builtConfig, "utf8").catch((error) => {
    if (error.code === "ENOENT") throw new Error("Run npm run build before npm run test:browser.");
    throw error;
  }));
  const directory = await mkdtemp(join(tmpdir(), "padline-browser-"));
  let worker;
  const stop = async () => {
    try {
      await worker?.stop();
    } finally {
      await rm(directory, { recursive: true, force: true, maxRetries: 4 });
    }
  };

  try {
    // Keep the built bindings and serve the built assets without loading the
    // checkout's development secrets or reusing its local database.
    const configPath = join(directory, "wrangler.json");
    const statePath = join(directory, "state");
    config.main = resolve(dirname(builtConfig), config.main);
    config.assets.directory = resolve(dirname(builtConfig), config.assets.directory);
    config.routes = [];
    config.vars = { ...config.vars, ACCESS_TEAM_DOMAIN: "", ACCESS_AUD: "", ADMIN_DEV_BYPASS: "1" };
    for (const database of config.d1_databases) {
      database.migrations_dir = resolve(dirname(builtConfig), database.migrations_dir);
    }
    await writeFile(configPath, JSON.stringify(config));
    await writeFile(join(directory, ".dev.vars"), "");

    execFileSync(process.execPath, [
      join(root, "node_modules/wrangler/bin/wrangler.js"),
      "d1", "migrations", "apply", "padline", "--local",
      "--config", configPath, "--persist-to", statePath,
    ], { cwd: directory, stdio: ["ignore", "inherit", "inherit"] });

    worker = await unstable_dev(config.main, {
      config: configPath,
      ip: "127.0.0.1",
      port: 0,
      local: true,
      bundle: false,
      persist: true,
      persistTo: statePath,
      inspect: false,
      experimental: {
        forceLocal: true,
        disableExperimentalWarning: true,
        disableDevRegistry: true,
        watch: false,
      },
    });
    process.env.PADLINE_BROWSER_URL = `http://127.0.0.1:${worker.port}`;
    return stop;
  } catch (error) {
    await stop();
    throw error;
  }
}

// Builds the packaged web folder (www/): the connection screen, the brand logo and config.js with
// the backend address for MOBILE_ENV. The business screens themselves come from the backend.
import { cp, mkdir, rm, writeFile, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveEnvironment } from "../config/environments.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const www = path.join(root, "www");
const env = resolveEnvironment();
const pkg = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));

await rm(www, { recursive: true, force: true });
await mkdir(www, { recursive: true });
await cp(path.join(root, "www-src"), www, { recursive: true });
await cp(path.join(root, "brand", "logo.png"), path.join(www, "logo.png"));
const config = { environment: env.name, serverUrl: env.serverUrl, development: env.development, version: pkg.version };
await writeFile(path.join(www, "config.js"), `window.CITY_CART_APP = ${JSON.stringify(config, null, 2)};\n`);
await writeFile(path.join(www, "env.json"), JSON.stringify(config, null, 2) + "\n");
console.log(`www/ built for ${env.name} → ${env.serverUrl}${env.cleartext ? " (development HTTP allowed)" : ""}`);

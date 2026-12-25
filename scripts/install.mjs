#!/usr/bin/env node
// Updates the installed plugin in gSender with the package in dist/edge-finder/ (run `npm run package` first,
// or `npm run deploy` for both). Same swap as gSender's own installer (src/server/services/pluginregistry/install.js):
// copy next to the target, move the old version aside, move the new one in, roll back on any error.
//
// It only UPDATES: the first install, and any version that asks for more permissions than were granted,
// has to go through gSender's dialog, where the user reviews them. gSender is never closed here, because a job could be
// running; with --start it is opened afterwards if it is not running.
//
//   node scripts/install.mjs [--start] [--plugins-dir <dir>]     (--plugins-dir is for tests)

import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, lstatSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SOURCE = path.join(ROOT, "dist", "edge-finder");
const MANIFEST = "gsender-plugin.json";

const fail = (msg) => {
	console.error(`\n✖ install: ${msg}`);
	process.exit(1);
};
const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));

/** Removes a folder including read-only files (git objects in old full-project installs). */
function remove(dir) {
	if (!existsSync(dir)) return;
	const unlock = (p) => {
		const st = lstatSync(p);
		if (st.isSymbolicLink()) return;
		if (st.isDirectory()) for (const e of readdirSync(p)) unlock(path.join(p, e));
		else if (!(st.mode & 0o200)) chmodSync(p, 0o666);
	};
	unlock(dir);
	rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
}

/** Folders gSender looks in: the one chosen in its settings first, then the default. */
function pluginDirs() {
	const i = process.argv.indexOf("--plugins-dir");
	if (i > 0) return [path.resolve(process.argv[i + 1] ?? fail("--plugins-dir needs a folder"))];
	const appData = process.platform === "darwin" ? path.join(os.homedir(), "Library", "Application Support") : process.platform === "win32" ? process.env.APPDATA : undefined;
	if (!appData) fail("only Windows and macOS are supported");
	const chosen = [".sender_rc", ".edge_rc"]
		.map((name) => path.join(os.homedir(), name))
		.filter((rc) => existsSync(rc))
		.map((rc) => readJson(rc).userPluginsDir);
	return [...chosen, path.join(appData, "gSender", "plugins")].filter((d) => d && existsSync(d));
}

// --- 1. The package ------------------------------------------------------------
if (!existsSync(path.join(SOURCE, MANIFEST))) fail("dist/edge-finder/ is missing – run `npm run package` first");
const next = readJson(path.join(SOURCE, MANIFEST));
const wanted = readJson(path.join(ROOT, "package.json")).version;
if (next.version !== wanted) fail(`dist/ contains v${next.version}, the project is v${wanted} – run \`npm run package\` first`);
if (!existsSync(path.join(SOURCE, next.ui.entry))) fail(`${next.ui.entry} is missing in dist/`);

// --- 2. The installed version ---------------------------------------------------
const target = pluginDirs()
	.flatMap((d) => readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith(".")).map((e) => path.join(d, e.name)))
	.find((p) => existsSync(path.join(p, MANIFEST)) && readJson(path.join(p, MANIFEST)).id === next.id);
if (!target) fail("Edge Finder is not installed yet – install it once in gSender (Tools → Plugins → dist/edge-finder)");
const installed = readJson(path.join(target, MANIFEST));
const dir = path.dirname(target);

// --- 3. Permissions stay exactly as granted in gSender ----------------------------
const missing = (want = [], have = []) => want.filter((p) => !have.includes(p));
const more = [
	...missing(next.permissions, installed.permissions),
	...["requestTypes", "topics", "allowedFunctions"].flatMap((k) => missing(next.capabilities?.[k], installed.capabilities?.[k])),
];
if (more.length) fail(`v${next.version} needs new permissions (${more.join(", ")}) – install it in gSender, so you can review them`);

// --- 4. Swap ------------------------------------------------------------------------
const fresh = path.join(dir, ".edge-finder-new");
const keep = path.join(dir, ".edge-finder-previous"); // one step back, replaced by the next different version
const same = installed.version === next.version;
const previous = same ? path.join(dir, ".edge-finder-old") : keep;
remove(fresh);
cpSync(SOURCE, fresh, { recursive: true });
writeFileSync(
	path.join(fresh, MANIFEST),
	`${JSON.stringify({ ...next, permissions: installed.permissions, capabilities: installed.capabilities }, null, "\t")}\n`,
);
remove(previous);
try {
	renameSync(target, previous);
} catch (err) {
	remove(fresh);
	fail(`the installed version is in use (${err.code}) – close gSender and try again; nothing was changed`);
}
try {
	renameSync(fresh, target);
} catch (err) {
	renameSync(previous, target);
	remove(fresh);
	fail(`could not move the new version in (${err.code}); v${installed.version} was restored`);
}

if (same) remove(previous);

const mac = process.platform === "darwin";
let running = false;
try {
	running = mac
		? /\/gSender[^/]*\.app\/Contents\/MacOS\//i.test(execFileSync("ps", ["-axo", "comm="], { encoding: "utf8" }))
		: /gsender/i.test(execFileSync("tasklist", ["/fo", "csv", "/nh"], { encoding: "utf8" }));
} catch {
	running = true; // unknown: do not start a second one
}
console.log(`\n✔ Edge Finder v${installed.version} → v${readJson(path.join(target, MANIFEST)).version}`);
console.log(`  ${target}`);
if (running) console.log("  gSender is running: restart it (never during a job) to load the new version.");
else if (!process.argv.includes("--start")) console.log("  gSender will load it on the next start.");
else if (mac) {
	// by bundle id: only gSender Edge loads plugins, the classic gSender may be installed next to it
	const ok = spawnSync("open", ["-b", "org.sienci.gsender-edge"]).status === 0;
	console.log(ok ? "  starting gSender Edge …" : "  gSender Edge could not be started – please start it yourself.");
} else {
	const exe = ["gSender Edge", "gSender"].map((n) => path.join(process.env.ProgramFiles ?? "", n, `${n}.exe`)).find((p) => existsSync(p));
	// via Explorer, so gSender does not hang on this terminal (Explorer's exit code says nothing)
	if (exe) spawnSync("explorer.exe", [exe]);
	console.log(exe ? `  starting ${path.basename(exe, ".exe")} …` : "  gSender was not found in the program folder – please start it yourself.");
}

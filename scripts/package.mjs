#!/usr/bin/env node
// Packages the built plugin for gSender's Tools → Plugins install:
//   dist/edge-finder/                 (folder install)
//   dist/edge-finder-<version>.zip    (zip install, one wrapping folder)
// Run via `npm run package` (tests + build first). Deterministic: sorted
// entries and a fixed timestamp, so the same sources give the same zip.

import { createHash } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import JSZip from "jszip";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FOLDER = "edge-finder";
const DIST = path.join(ROOT, "dist");
const OUT_DIR = path.join(DIST, FOLDER);
const FIXED_DATE = new Date("2000-01-01T00:00:00Z");
const SDK_ALLOWED = new Set(["file", "storage", "machine"]); // see CLAUDE.md: machine only via src/host.ts (v0.2)

const fail = (msg) => {
	console.error(`\n✖ package: ${msg}`);
	process.exit(1);
};

const readJson = (rel) => JSON.parse(readFileSync(path.join(ROOT, rel), "utf8"));

function listFiles(dir) {
	const out = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		if (lstatSync(full).isSymbolicLink()) fail(`symlink not allowed in package: ${path.relative(ROOT, full)}`);
		if (entry.isDirectory()) out.push(...listFiles(full));
		else out.push(full);
	}
	return out.sort();
}

// --- 1. Manifest checks -----------------------------------------------------
const pkg = readJson("package.json");
const manifest = readJson("gsender-plugin.json");

for (const field of ["id", "name", "version"]) {
	if (typeof manifest[field] !== "string" || !manifest[field]) fail(`manifest field "${field}" missing`);
}
if (typeof manifest.ui?.entry !== "string") fail('manifest field "ui.entry" missing');
if (manifest.version !== pkg.version)
	fail(`version mismatch: package.json ${pkg.version} vs gsender-plugin.json ${manifest.version}`);
const genVersion = readFileSync(path.join(ROOT, "src/gcode/generate.ts"), "utf8").match(/GENERATOR_VERSION = "([^"]+)"/)?.[1];
if (genVersion !== pkg.version) fail(`version mismatch: GENERATOR_VERSION ${genVersion} (src/gcode/generate.ts) vs package.json ${pkg.version}`);
if (manifest.id.startsWith("com.sienci.")) fail("com.sienci.* ids are reserved for Sienci plugins");
if (!existsSync(path.join(ROOT, manifest.ui.entry))) fail(`${manifest.ui.entry} not found – run "npm run build" first`);

// --- 2. Safety scan of the built bundle --------------------------------------
const uiFiles = listFiles(path.join(ROOT, "ui"));
const sdkImport = /import\s*(\{[^}]*\}|\*\s*as\s+\w+|\w+)\s*from\s*["'](@sienci\/gsender-plugin-sdk(?:\/[\w-]+)?)["']/g;
const used = new Set();
for (const f of uiFiles.filter((f) => f.endsWith(".js") && !f.includes(`${path.sep}vendor${path.sep}`))) {
	const src = readFileSync(f, "utf8");
	for (const m of src.matchAll(sdkImport)) {
		const [, clause, spec] = m;
		if (spec !== "@sienci/gsender-plugin-sdk") fail(`SDK entry "${spec}" is not allowed (${path.relative(ROOT, f)})`);
		if (!clause.startsWith("{")) fail(`namespace/default SDK import is not allowed (${path.relative(ROOT, f)})`);
		for (const part of clause.slice(1, -1).split(",")) {
			const name = part.trim().split(/\s+as\s+/)[0].trim();
			if (name) used.add(name);
		}
	}
	if (/import\(\s*["']@sienci\/gsender-plugin-sdk/.test(src)) fail("dynamic SDK import is not allowed");
}
const forbidden = [...used].filter((n) => !SDK_ALLOWED.has(n));
if (forbidden.length) fail(`forbidden SDK imports in bundle: ${forbidden.join(", ")} (allowed: ${[...SDK_ALLOWED].join(", ")})`);
const declared = new Set(manifest.capabilities?.allowedFunctions ?? []);
const undeclared = [...used].filter((n) => !declared.has(n));
if (undeclared.length) fail(`SDK imports not listed in capabilities.allowedFunctions: ${undeclared.join(", ")}`);

// --- 3. Plugin folder --------------------------------------------------------
rmSync(DIST, { recursive: true, force: true });
mkdirSync(OUT_DIR, { recursive: true });
cpSync(path.join(ROOT, "gsender-plugin.json"), path.join(OUT_DIR, "gsender-plugin.json"));
cpSync(path.join(ROOT, "ui"), path.join(OUT_DIR, "ui"), { recursive: true });
cpSync(path.join(ROOT, "LICENSE"), path.join(OUT_DIR, "LICENSE"));
// React is bundled in ui/vendor/, and its license has to travel with it.
writeFileSync(
	path.join(OUT_DIR, "THIRD-PARTY-LICENSES.txt"),
	`react, react-dom (ui/vendor/)\n\n${readFileSync(path.join(ROOT, "node_modules/react/LICENSE"), "utf8")}`,
);

// --- 4. Zip ------------------------------------------------------------------
const zip = new JSZip();
const files = listFiles(OUT_DIR).map((full) => [full, `${FOLDER}/${path.relative(OUT_DIR, full).split(path.sep).join("/")}`]);
// Explicit folder entries with the fixed date (JSZip would otherwise stamp them with "now").
const dirs = new Set();
for (const [, rel] of files) {
	const parts = rel.split("/").slice(0, -1);
	for (let i = 1; i <= parts.length; i++) dirs.add(parts.slice(0, i).join("/"));
}
for (const dir of [...dirs].sort()) zip.file(`${dir}/`, null, { dir: true, date: FIXED_DATE, unixPermissions: 0o755 });
for (const [full, rel] of files) {
	zip.file(rel, readFileSync(full), { date: FIXED_DATE, unixPermissions: 0o644, createFolders: false });
}
const buf = await zip.generateAsync({
	type: "nodebuffer",
	compression: "DEFLATE",
	compressionOptions: { level: 9 },
	platform: "UNIX",
});
const zipName = `${FOLDER}-${manifest.version}.zip`;
writeFileSync(path.join(DIST, zipName), buf);

const sha = createHash("sha256").update(buf).digest("hex");
console.log(`\n✔ ${manifest.name} v${manifest.version} (${manifest.id})`);
console.log(`  SDK imports: ${[...used].sort().join(", ") || "none"}`);
console.log(`  folder: dist/${FOLDER}/`);
console.log(`  zip:    dist/${zipName}  (${(buf.length / 1024).toFixed(1)} KiB, sha256 ${sha.slice(0, 16)}…)`);
console.log("  Install: gSender → Tools → Plugins → install from folder or zip.");

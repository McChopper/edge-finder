#!/usr/bin/env node
// Renders the workpiece pictures in src/pictures (only needed when scenes.json changes):
//   npm run pictures   → open http://127.0.0.1:8767 in a Chromium browser with a GPU → "Render all pictures"
// The page path-traces the scenes with WebGL2 and posts the .webp files back; local only, not part of the plugin.

import { createServer } from "node:http";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const here = import.meta.dirname;
const out = path.resolve(here, "../../src/pictures");
const files = {
	"/": [path.join(here, "index.html"), "text/html; charset=utf-8"],
	"/scenes.json": [path.join(out, "scenes.json"), "application/json"],
};

createServer((req, res) => {
	const { pathname } = new URL(req.url, "http://x");
	const save = pathname.match(/^\/save\/([a-z0-9-]+\.webp)$/);
	if (req.method === "POST" && save && req.headers.origin === "http://127.0.0.1:8767") {
		const chunks = [];
		req.on("data", (c) => chunks.push(c));
		req.on("end", () => {
			writeFileSync(path.join(out, save[1]), Buffer.concat(chunks));
			res.end("ok");
		});
		return;
	}
	const hit = files[pathname];
	if (!hit) return res.writeHead(404).end();
	res.writeHead(200, { "content-type": hit[1], "cache-control": "no-store" }).end(readFileSync(hit[0]));
}).listen(8767, "127.0.0.1", () => console.log("http://127.0.0.1:8767"));

// Read-only kernel observation of the installed media commands used during the UI run.
import { readdirSync, readlinkSync, readFileSync, writeFileSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
const out = process.argv[2];
const expected = new Set(["ffmpeg", "ffprobe"]);
const found = new Map<string, unknown>();
const start = Date.now();
const known = new Set<string>();
while (Date.now()-start < 420000 && found.size < 2) {
  for (const pid of readdirSync("/proc")) {
    if (!/^\d+$/.test(pid) || known.has(pid)) continue;
    try {
      const dir="/proc/"+pid;
      const exe=readlinkSync(dir+"/exe");
      const name=exe.split("/").pop()!;
      if (!expected.has(name) || !exe.includes("/backend/vendor/bin/")) continue;
      const status=readFileSync(dir+"/status","utf8");
      const uid=Number(status.match(/^Uid:\s+(\d+)/m)?.[1]);
      if (!uid) continue;
      const bytes=readFileSync(exe);
      found.set(name,{pid:Number(pid),uid,executable:exe,sha256:createHash("sha256").update(bytes).digest("hex"),bytes:bytes.length,utc:new Date().toISOString()});
      known.add(pid);writeFileSync(out,JSON.stringify(Object.fromEntries(found),null,2)+"\n");
    } catch { /* A process can exit between enumerating its pid and reading /proc. */ }
  }
  await Bun.sleep(15);
}
process.exit(found.size===2?0:1);

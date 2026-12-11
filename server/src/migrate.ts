// Applies db/*.sql files in order, once each.
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { sql } from "./db.js";

const dir = new URL("../db/", import.meta.url).pathname;

export async function migrate() {
  await sql`create table if not exists schema_migrations (name text primary key, applied_at timestamptz default now())`;
  const done = new Set((await sql<{ name: string }[]>`select name from schema_migrations`).map((r) => r.name));
  for (const file of (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort()) {
    if (done.has(file)) continue;
    const text = await readFile(join(dir, file), "utf8");
    await sql.begin(async (tx) => {
      await tx.unsafe(text);
      await tx`insert into schema_migrations (name) values (${file})`;
    });
    console.log(`applied ${file}`);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  await migrate();
  await sql.end();
}

// Local development database: a real Postgres 17 (same major as Neon) that runs from node_modules.
// Data lives in ~/.local/share/<project folder>/pg, OUTSIDE the project, so the dev server's file
// watcher does not reload the app on every database write. Usage: pnpm db:local   (keep it running while you work)
import EmbeddedPostgres from "embedded-postgres";
import { existsSync } from "node:fs";

import { homedir } from "node:os";
import { basename } from "node:path";
const port = Number(process.env.DB_PORT ?? 54329); // two projects at once: DB_PORT=54330 pnpm db:local
const dir = `${homedir()}/.local/share/${basename(process.cwd())}/pg`;
const pg = new EmbeddedPostgres({ databaseDir: dir, user: "store", password: "store-local", port, persistent: true });
if (!existsSync(dir)) await pg.initialise();
await pg.start();
try { await pg.createDatabase("store"); } catch {}
console.log(`Postgres ready: postgresql://store:store-local@127.0.0.1:${port}/store`);
const stop = async () => { await pg.stop(); process.exit(0); };
process.on("SIGINT", stop); process.on("SIGTERM", stop);

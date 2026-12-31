import fs from "fs";
import path from "path";
import { Client } from "pg";
import { testEnv } from "./test-env";

const MIGRATIONS_DIR = path.resolve(__dirname, "../../migrations");
const TEST_DATABASE_NAME = /^[a-z0-9_]+_test$/;

/** Recreates the test database and applies every migration, so each run also proves they work from scratch. */
export default async function setup(): Promise<void> {
  const url = new URL(testEnv.DATABASE_URL);
  const database = url.pathname.slice(1);
  if (!TEST_DATABASE_NAME.test(database)) {
    throw new Error(`Refusing to recreate "${database}": the test database name must end in _test`);
  }

  const adminUrl = new URL(url);
  adminUrl.pathname = "/postgres";
  const admin = new Client({ connectionString: adminUrl.toString() });
  await admin.connect();
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${database}`);
  } finally {
    await admin.end();
  }

  const client = new Client({ connectionString: url.toString() });
  await client.connect();
  try {
    const files = fs.readdirSync(MIGRATIONS_DIR).filter((name) => name.endsWith(".sql")).sort();
    for (const file of files) {
      try {
        await client.query("BEGIN");
        await client.query(fs.readFileSync(path.join(MIGRATIONS_DIR, file), "utf-8"));
        await client.query("COMMIT");
      } catch (err) {
        console.error(`Migration ${file} failed on an empty database`);
        throw err;
      }
    }
  } finally {
    await client.end();
  }
}

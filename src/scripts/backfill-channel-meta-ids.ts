import { pool, query } from "../db/pool";
import { decryptObject } from "../utils/crypto";

/**
 * One-off for WhatsApp channels created before migration 028. The phone number id and WABA id live inside the
 * encrypted credentials; this copies them into the plain `phone_number_id` / `waba_id` columns so webhooks and the
 * "number already connected elsewhere" check can use an index. It only reads the database (no Meta calls), but it
 * writes, so it is a dry run unless --apply.
 *
 *   npm run backfill:channel-meta-ids                    # dry run, changes nothing
 *   npm run backfill:channel-meta-ids -- --apply         # write the changes
 *
 * Two active channels with the same phone number id cannot both be stored (unique index). Those are listed as
 * conflicts and left unindexed: decide which workspace keeps the number, disconnect the other, then run it again.
 * Conflicts print channel and tenant ids only, never credentials.
 *
 * In production use the compiled script: node dist/scripts/backfill-channel-meta-ids.js --apply
 */
interface ChannelRow {
  id: string;
  tenant_id: string;
  status: string;
  credentials: unknown;
}

const UNIQUE_VIOLATION = "23505";

function numericIdOrNull(value: unknown): string | null {
  return typeof value === "string" && /^[0-9]{1,32}$/.test(value) ? value : null;
}

async function main(): Promise<void> {
  const apply = process.argv.includes("--apply");

  // Newest first, so when two channels share a number the newest (the one webhooks already reach) keeps it.
  const rows = await query<ChannelRow>(
    `SELECT id, tenant_id, status, credentials FROM channels
      WHERE type = 'whatsapp' AND phone_number_id IS NULL AND waba_id IS NULL
      ORDER BY created_at DESC`
  );

  let withIds = 0;
  let withoutIds = 0;
  let written = 0;
  const conflicts: { channelId: string; tenantId: string }[] = [];

  for (const row of rows) {
    let phoneNumberId: string | null = null;
    let wabaId: string | null = null;
    try {
      const creds = decryptObject<{ phoneNumberId?: unknown; wabaId?: unknown }>(row.credentials);
      phoneNumberId = numericIdOrNull(creds.phoneNumberId);
      wabaId = numericIdOrNull(creds.wabaId);
    } catch {
      // Unreadable credentials (for example a Meta-revoked channel): nothing to index.
    }
    if (!phoneNumberId && !wabaId) {
      withoutIds++;
      continue;
    }
    withIds++;
    if (!apply) continue;

    try {
      await query(
        `UPDATE channels SET phone_number_id = $3, waba_id = $4
          WHERE id = $1 AND tenant_id = $2 AND phone_number_id IS NULL AND waba_id IS NULL`,
        [row.id, row.tenant_id, phoneNumberId, wabaId]
      );
      written++;
    } catch (err) {
      if ((err as { code?: string }).code !== UNIQUE_VIOLATION) throw err;
      conflicts.push({ channelId: row.id, tenantId: row.tenant_id });
    }
  }

  console.log(apply ? "Backfill applied:" : "Dry run (no changes written, pass --apply to write):");
  console.log(`  WhatsApp channels without indexed ids: ${rows.length}`);
  console.log(`  Ids found in credentials:              ${withIds}`);
  console.log(`  No ids to index (revoked/empty):       ${withoutIds}`);
  if (apply) {
    console.log(`  Written:                               ${written}`);
    console.log(`  Conflicts (same number already live):  ${conflicts.length}`);
    for (const conflict of conflicts) {
      console.log(`    channel ${conflict.channelId} (tenant ${conflict.tenantId})`);
    }
  }
}

main()
  .catch((err) => {
    console.error("Backfill failed:", err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end();
    // Importing the db layer opens other connections (Redis, Mongo) that would keep the process alive.
    process.exit(process.exitCode ?? 0);
  });

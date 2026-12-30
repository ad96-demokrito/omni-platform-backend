import { pool, query } from "../db/pool";
import { decryptObject } from "../utils/crypto";
import { fetchMetaUserId } from "../modules/whatsapp-onboarding/embedded-signup.service";
import { setChannelMetaUserId } from "../modules/channels/channels.service";

/**
 * One-off for WhatsApp channels connected before Meta's Deauthorize / Data Deletion callbacks existed (migration
 * 026). Those callbacks only carry the Facebook user id, so each channel needs it stored. This asks Meta's
 * debug_token endpoint who authorised each channel's token. It calls Meta, so it is a dry run unless --apply.
 *
 *   npm run backfill:meta-user-id                    # dry run, changes nothing
 *   npm run backfill:meta-user-id -- --apply         # write the changes
 *   npm run backfill:meta-user-id -- --apply --tenant <tenantId>
 *
 * In production use the compiled script: node dist/scripts/backfill-meta-user-id.js --apply
 */
function argValue(flag: string): string | undefined {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

interface ChannelRow {
  id: string;
  tenant_id: string;
  credentials: unknown;
}

async function main() {
  const apply = process.argv.includes("--apply");
  const tenantId = argValue("--tenant");

  const rows = await query<ChannelRow>(
    `SELECT id, tenant_id, credentials FROM channels
      WHERE type = 'whatsapp' AND meta_user_id IS NULL AND status <> 'disabled'
        AND ($1::uuid IS NULL OR tenant_id = $1::uuid)`,
    [tenantId ?? null]
  );

  let resolved = 0;
  let unresolved = 0;
  for (const row of rows) {
    let accessToken: string | undefined;
    try {
      accessToken = decryptObject<{ accessToken?: string }>(row.credentials).accessToken;
    } catch {
      accessToken = undefined;
    }
    const metaUserId = accessToken ? await fetchMetaUserId(accessToken) : null;
    if (!metaUserId) {
      unresolved++;
      continue;
    }
    resolved++;
    if (apply) await setChannelMetaUserId(row.tenant_id, row.id, metaUserId);
  }

  console.log(apply ? "Backfill applied:" : "Dry run (no changes written, pass --apply to write):");
  console.log(`  WhatsApp channels without a Meta user id: ${rows.length}`);
  console.log(`  Meta user id found:                       ${resolved}`);
  console.log(`  Could not resolve (revoked/expired token): ${unresolved}`);
}

main()
  .catch((err) => {
    console.error("Backfill failed:", err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end();
    // Importing the services opens other connections (Redis, Mongo) that would keep the process alive.
    process.exit(process.exitCode ?? 0);
  });

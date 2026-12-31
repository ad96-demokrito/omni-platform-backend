import { pool, query } from "../db/pool";

/**
 * Read-only check for campaign recipients whose contact belongs to another workspace (plan/029, S6). Campaign creation
 * used to accept any contact id. Such rows are no longer shown or messaged; this lists the campaigns that have them.
 *
 *   npm run check:foreign-recipients          (production: npm run check:foreign-recipients:prod)
 *
 * Output is ids and counts only, never names or phone numbers. Changes nothing.
 */
async function run(): Promise<void> {
  const rows = await query<{ campaign_id: string; tenant_id: string; recipients: number }>(
    `SELECT c.id AS campaign_id, c.tenant_id, COUNT(*)::int AS recipients
     FROM campaign_recipients cr
     JOIN campaigns c ON c.id = cr.campaign_id
     JOIN contacts ct ON ct.id = cr.contact_id
     WHERE ct.tenant_id <> c.tenant_id
     GROUP BY c.id, c.tenant_id
     ORDER BY recipients DESC`
  );
  if (rows.length === 0) console.log("No campaign has recipients from another workspace.");
  else console.table(rows);
}

run()
  .catch((err) => {
    console.error("Check failed:", err);
    process.exitCode = 1;
  })
  .finally(() => pool.end());

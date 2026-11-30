import { pool, query, withTransaction } from "../db/pool";
import { normalizePhoneNumber } from "../modules/contacts/contacts.service";

/**
 * One-off repair for contacts imported with a Facebook / Instagram Lead Ads number such as "p:+919391894685".
 * The "p:" is only a label; stored as part of the number it stops WhatsApp from delivering and hides the contact
 * from the real number. The importer is fixed now (it strips the label), this repairs the contacts saved before.
 *
 * A contact is renamed to its clean number (digits with country code, like every other contact). If a contact with
 * the clean number already exists on the same channel the two are NOT merged automatically (they may have
 * conversations, deals and orders of their own): they are listed so a person can decide.
 *
 *   npm run repair:contact-phones                      # dry run, changes nothing, prints counts and ids only
 *   npm run repair:contact-phones -- --apply           # write the changes
 *   npm run repair:contact-phones -- --apply --tenant <tenantId>
 *   npm run repair:contact-phones -- --country 91      # country code for numbers that have no "+" (default 91)
 *
 * In production use the compiled script: node dist/scripts/repair-contact-phone-prefix.js --apply
 * Afterwards run `npm run reindex:search` so the search index shows the clean numbers.
 * Phone numbers are personal data: the output lists contact ids, never numbers.
 */
export interface PrefixRepairReport {
  /** Contacts whose number starts with "p:". */
  found: number;
  /** Renamed to the clean number (or, in a dry run, would be). */
  repaired: number;
  /** Nothing to do: the label was all there was, or the number does not change. */
  unchanged: number;
  /** A contact with the clean number already exists on the channel (or two of these become the same number). */
  collisions: Array<{ contactId: string; tenantId: string; channelId: string; keptContactId: string | null }>;
}

interface PrefixedContact {
  id: string;
  tenant_id: string;
  channel_id: string;
  external_id: string;
}

export async function repairPrefixedContactPhones(options: {
  apply: boolean;
  tenantId?: string | null;
  countryCode?: string;
}): Promise<PrefixRepairReport> {
  const countryCode = options.countryCode ?? "91";
  const candidates = await query<PrefixedContact>(
    `SELECT id, tenant_id, channel_id, external_id
     FROM contacts
     WHERE external_id ~* '^\\s*p:' AND ($1::uuid IS NULL OR tenant_id = $1)
     ORDER BY created_at, id`,
    [options.tenantId ?? null]
  );

  const report: PrefixRepairReport = { found: candidates.length, repaired: 0, unchanged: 0, collisions: [] };
  const renames: Array<{ id: string; tenantId: string; cleaned: string }> = [];
  // Several "p:" contacts on one channel could clean to the same number: only the first may take it.
  const claimed = new Map<string, string>();

  for (const contact of candidates) {
    const cleaned = normalizePhoneNumber(contact.external_id, countryCode);
    if (!cleaned || cleaned === contact.external_id) {
      report.unchanged += 1;
      continue;
    }
    const key = `${contact.channel_id}|${cleaned}`;
    const existing = await query<{ id: string }>(
      "SELECT id FROM contacts WHERE channel_id = $1 AND external_id = $2 AND id <> $3 LIMIT 1",
      [contact.channel_id, cleaned, contact.id]
    );
    const keptContactId = existing[0]?.id ?? claimed.get(key) ?? null;
    if (keptContactId) {
      report.collisions.push({
        contactId: contact.id,
        tenantId: contact.tenant_id,
        channelId: contact.channel_id,
        keptContactId,
      });
      continue;
    }
    claimed.set(key, contact.id);
    renames.push({ id: contact.id, tenantId: contact.tenant_id, cleaned });
  }

  if (options.apply && renames.length > 0) {
    await withTransaction(async (client) => {
      for (const rename of renames) {
        await client.query("UPDATE contacts SET external_id = $3 WHERE id = $1 AND tenant_id = $2", [
          rename.id,
          rename.tenantId,
          rename.cleaned,
        ]);
      }
    });
  }
  report.repaired = renames.length;
  return report;
}

function argValue(flag: string): string | undefined {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main(): Promise<void> {
  const apply = process.argv.includes("--apply");
  const tenantId = argValue("--tenant") ?? null;
  const countryCode = (argValue("--country") ?? "91").replace(/[^\d]/g, "") || "91";

  const report = await repairPrefixedContactPhones({ apply, tenantId, countryCode });

  console.log(apply ? "APPLIED" : "DRY RUN (nothing was changed; add --apply to write)");
  console.log(`  contacts with a "p:" number: ${report.found}`);
  console.log(`  ${apply ? "repaired" : "would be repaired"}: ${report.repaired}`);
  console.log(`  unchanged: ${report.unchanged}`);
  console.log(`  skipped, the clean number already exists on the channel: ${report.collisions.length}`);
  for (const c of report.collisions) {
    console.log(`    contact ${c.contactId} (tenant ${c.tenantId}) duplicates contact ${c.keptContactId}: merge by hand`);
  }
  if (apply && report.repaired > 0) console.log("Now run `npm run reindex:search` so search shows the clean numbers.");
}

if (require.main === module) {
  main()
    .catch((err) => {
      console.error("Repair failed:", err);
      process.exitCode = 1;
    })
    .finally(() => pool.end());
}

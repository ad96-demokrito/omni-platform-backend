import { pool } from "../db/pool";
import { grantSuperAdminAccess } from "../modules/platform-governance/super-admin-access";

/**
 * Creates a super admin for the admin console, or restores access to one (plan/030). Prints a random password once.
 *
 *   npm run create:super-admin -- --email <email> --name "<name>"
 *   npm run create:super-admin -- --email <email> --reset      # new password, MFA off, account active again
 *
 * In production use create:super-admin:prod (compiled). Do not run it where the output is recorded, such as CI.
 */
function argValue(flag: string): string | undefined {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function run(): Promise<void> {
  const email = argValue("--email");
  if (!email) throw new Error('Usage: --email <email> --name "<name>", or --email <email> --reset');
  const access = await grantSuperAdminAccess({
    email,
    name: argValue("--name"),
    reset: process.argv.includes("--reset"),
  });
  console.log(`Super admin: ${access.email}`);
  console.log(`Password (shown only now): ${access.password}`);
}

run()
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => pool.end());

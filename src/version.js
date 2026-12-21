/**
 * Single source of truth for the running build. Printed as the first line of
 * every boot so a log always answers "which version is this?".
 *
 * Bump rules (SemVer, MAJOR.MINOR.PATCH):
 *   - PATCH (0.12.0 -> 0.12.1): bug fixes, wording, refactors with no behaviour change.
 *   - MINOR (0.12.0 -> 0.13.0): a new feature, command, table or integration is added.
 *   - MAJOR (0.12.0 -> 1.0.0): a breaking change, removed feature, or schema change
 *     that requires manual action on the host (env vars, migrations, uploads).
 *
 * The displayed form keeps MAJOR.MINOR for readability: V.0.12 means 0.12.0,
 * with an implicit PATCH of 0. The package version carries the full triplet.
 */
export const BOT_VERSION = 'FPCSBOT V.0.12';

export function printVersionBanner(component = BOT_VERSION) {
  console.log('========================================');
  console.log(`  ${component}`);
  console.log(`  ${new Date().toISOString()}`);
  console.log('========================================');
}

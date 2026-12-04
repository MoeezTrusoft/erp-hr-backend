// scripts/reconcile-mirrored-cases.mjs — bring a person's attendance cases back in line across companies.
//
//   node scripts/reconcile-mirrored-cases.mjs 2026-11-01 2026-11-30 [--write]
//
// For every decided case in the window, an equivalent case (same person, day, type, evidence and roster) in another
// company that is still pending takes the same decision, exactly as a live decision would. Cases decided in different
// ways are listed and never changed. Dry run unless --write.
import prisma from "../src/lib/prisma.js";
import { reconcileMirroredDecisions } from "../src/services/attendanceRequestMirror.service.js";

const dates = process.argv.slice(2).filter((a) => /^\d{4}-\d{2}-\d{2}$/.test(a));
const [from, to] = [dates[0] ?? "2026-11-01", dates[1] ?? "2026-11-30"];
const WRITE = process.argv.includes("--write");

const report = await reconcileMirroredDecisions({ from, to, dryRun: !WRITE });
console.log(`${from} .. ${to}  ${WRITE ? "APPLIED" : "dry run"}  scanned ${report.scanned} decided cases`);
for (const d of report.decisions)
  console.log(`  ${d.decision.padEnd(8)} ${d.date} ${d.type.padEnd(16)} case ${d.from.anomalyId} (${d.from.tenantId.slice(0, 8)}) -> case ${d.to.anomalyId} (${d.to.tenantId.slice(0, 8)})`);
for (const k of report.skipped)
  console.log(`  SKIPPED  ${k.date} ${k.type.padEnd(16)} case ${k.to.anomalyId} (${k.to.tenantId.slice(0, 8)}): ${k.reason}`);
for (const c of report.conflicts)
  console.log(`  CONFLICT ${c.date} ${c.type}: case ${c.a.anomalyId} ${c.a.status} vs case ${c.b.anomalyId} ${c.b.status} (left as decided)`);
console.log(`\n${report.decisions.length} pending case(s) ${WRITE ? "decided" : "would be decided"}, ${report.conflicts.length} conflict(s), ${report.skipped.length} skipped.`);
if (!WRITE) console.log("Re-run with --write to apply.");
await prisma.$disconnect().catch(() => {});

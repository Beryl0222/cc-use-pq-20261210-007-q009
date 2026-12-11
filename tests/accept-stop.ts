import assert from "node:assert/strict";
import { access, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readReport } from "../src/dispatch/archive.js";
import { fixture, key, readyAlpha } from "./fixtures.js";
import { encode } from "../src/intake/frame.js";

const exec = promisify(execFile);
const cli = (args: string[]) => exec(process.execPath, ["dist/src/cli.js", ...args]);

// End-to-end workbench session for the stop-notice feature. All materials are the
// same synthetic hand records / recovery books used by the main acceptance run.
const work = await fixture();
try {
  const report = work.local("issued.json");
  const issued = JSON.parse((await cli(["issue", "--rules", work.inputs.rules, "--sources", work.inputs.source,
    "--cutoff", "100", "--end", "130", "--output", report])).stdout) as { checksum: string; tickets: number };
  assert.equal(issued.tickets, 3);

  // Actual driver receipts: Alpha signed onto the cancelled Morning run, Beta on
  // the adjacent valid Later shift.
  const issuedEnvelope = await readReport(report);
  const betaSeal = issuedEnvelope.report.decisions.find(row => row.ticket === "Beta")!.evidence.at(-1)!.hash;
  await work.json("driver.json", {
    schema: "trip-driver/1", archive: issued.checksum, issuer: "Driver",
    scans: [
      { ticket: "Alpha", coach: "Morning", minute: 101, seal: key(readyAlpha) },
      { ticket: "Beta", coach: "Later", minute: 129, seal: betaSeal },
    ],
  });

  // Independent cancellation notice for the exact Morning issuance only.
  await work.json("cancel.json", {
    schema: "trip-stop/1",
    notices: [{ id: "CancelMorning", kind: "cancel", day: "DayOne", coach: "Morning", depart: 111,
      archive: issued.checksum, minute: 105, outlet: "DeskOne" }],
  });
  const r1Path = work.local("stop-r1.json");
  const r1 = JSON.parse((await cli(["stop", "--rules", work.inputs.rules, "--report", report,
    "--notice", work.local("cancel.json"), "--sources", work.inputs.source,
    "--receipts", work.local("driver.json"), "--cutoff", "105", "--end", "130",
    "--output", r1Path])).stdout) as { checksum: string; review: any };
  const a = r1.review.dispositions.find((row: any) => row.ticket === "Alpha");
  assert.deepEqual(r1.review.scopeTickets, ["Alpha"]);
  assert.equal(a.class, "rebooked");
  assert.equal(a.vehicle, "Later");
  assert.deepEqual(a.offers[0] ? [a.offers[0].vehicle, a.offers[0].currentBags, a.offers[0].currentMass] : null,
    ["Later", 1, 11]);
  assert.deepEqual(r1.review.vehicles.find((v: any) => v.vehicle === "Later").tickets, ["Beta", "Alpha"]);

  // The sibling shift and its already-issued driver receipts still audit.
  const signoff = JSON.parse((await cli(["signoff", "--report", report,
    "--receipts", work.local("driver.json")])).stdout) as { review: { totals: Record<string, number> } };
  assert.equal(signoff.review.totals.accepted, 2);

  // Withdrawal chained to the first stop result: Alpha was already rebooked and
  // must stay on Later; the cancelled issuance is marked restored.
  await work.json("withdraw.json", {
    schema: "trip-stop/1",
    notices: [{ id: "WithdrawMorning", kind: "withdraw", coach: "Morning", depart: 111,
      archive: issued.checksum, minute: 108 }],
  });
  const r2 = JSON.parse((await cli(["stop", "--rules", work.inputs.rules, "--report", report,
    "--notice", work.local("withdraw.json"), "--sources", work.inputs.source,
    "--cutoff", "108", "--end", "130", "--prior", r1Path])).stdout) as { review: any };
  const a2 = r2.review.dispositions.find((row: any) => row.ticket === "Alpha");
  assert.equal(a2.class, "kept_rebooked");
  assert.equal(a2.vehicle, "Later");
  assert.equal(r2.review.targets[0].status, "restored");

  // A half notice (truncated framed record) must fail without writing a result.
  await writeFile(work.local("half.dat"), encode({ schema: "trip-stop/1", notices: [] }).subarray(0, 30));
  await assert.rejects(cli(["stop", "--rules", work.inputs.rules, "--report", report,
    "--notice", work.local("half.dat"), "--cutoff", "105", "--end", "130",
    "--output", work.local("half-out.json")]), /cannot be adjudicated/);
  await assert.rejects(access(work.local("half-out.json")));

  console.log(JSON.stringify({
    issuedTickets: issued.tickets,
    scope: r1.review.scopeTickets,
    alphaRebookedTo: a.vehicle,
    laterBalance: a.offers[0],
    siblingSignoffsAccepted: signoff.review.totals.accepted,
    afterWithdrawal: { class: a2.class, vehicle: a2.vehicle, target: r2.review.targets[0].status },
    halfNoticeRejected: true,
  }));
} finally {
  await work.close();
}

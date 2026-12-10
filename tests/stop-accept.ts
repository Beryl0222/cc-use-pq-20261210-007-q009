import assert from "node:assert/strict";
import { issue, verify } from "../src/dispatch/archive.js";
import { signoff } from "../src/dispatch/signoff.js";
import { handleStopFiles } from "../src/dispatch/stop.js";
import { makeStopWorld, writeBoundArtifacts } from "./stop-world.js";

/**
 * End-to-end acceptance for the stop-notice workbench.
 *
 * Runs the same synthetic batch through: issue the original dispatch archive,
 * receive the exact-trip cancellation (with an arrival tally at the next
 * station, on-site boxes, a promoted waitlist and a neighbouring driver
 * receipt), then receive the withdrawal after one box has been re-routed.
 * Temporary files only; prints a compact JSON summary on success.
 */
const world = await makeStopWorld();
try {
  const issued = await issue({ rules: world.rulesPath, source: world.inputs1, width: 1 },
    100, 140, world.reportPath);
  await writeBoundArtifacts(world, issued.checksum);

  const first = await handleStopFiles({
    rules: world.rulesPath, source: world.inputs1, report: world.reportPath,
    notice: world.stopPath, sweep: world.sweep1Path, receipts: world.driverPath,
    width: 1, at: 110, output: world.review1Path,
  });
  const r1 = first.review;
  assert.equal(r1.status, "applied");
  assert.deepEqual(r1.stops.map(stop => stop.coach), ["TripA"]);
  const d1 = new Map(r1.decisions.map(row => [row.ticket, row]));
  assert.equal(d1.get("Arrive")?.outcome, "arrived");
  assert.equal(d1.get("Arrive")?.at, "Museum");
  assert.equal(d1.get("Move1")?.vehicle, "TripC");
  assert.equal(d1.get("Move2")?.vehicle, "TripC");
  assert.equal(d1.get("WaitC")?.vehicle, "TripC");
  assert.deepEqual(d1.get("WaitF")?.offers, [{
    vehicle: "TripC", reason: "full", currentMass: 23, currentBags: 4,
  }]);
  assert.deepEqual(r1.resend.tickets, ["Move1", "Move2", "WaitC"]);

  // The neighbouring valid shift and its already-issued driver receipt still check.
  const audit = await signoff(world.reportPath, world.driverPath);
  assert.equal(audit.review.totals.accepted, 2);
  assert.ok((await verify(world.reportPath,
    { rules: world.rulesPath, source: world.inputs1, width: 1 })).verified);

  const second = await handleStopFiles({
    rules: world.rulesPath, source: world.inputs2, report: world.reportPath,
    notice: world.withdrawPath, prior: world.review1Path, sweep: world.sweep2Path,
    receipts: world.driverPath, width: 1, at: 120, output: world.review2Path,
  });
  const r2 = second.review;
  assert.equal(r2.status, "withdrawn");
  assert.deepEqual(r2.stops, []);
  assert.deepEqual(r2.withdrawals[0].arrived, ["Arrive"]);
  assert.deepEqual(r2.withdrawals[0].alreadyRebooked.map(row => row.ticket), ["Move1"]);
  assert.deepEqual(r2.withdrawals[0].restorable, ["Move2"]);
  const d2 = new Map(r2.decisions.map(row => [row.ticket, row]));
  assert.equal(d2.get("Move1")?.vehicle, "TripB");
  assert.equal(d2.get("Move1")?.destination, "Garden");
  assert.equal(d2.get("Move2")?.vehicle, "TripA");
  assert.deepEqual(r2.resend.tickets, ["Move1", "WaitC", "WaitF"]);
  // The original issuance archive stays verifiable against its original materials;
  // the withdrawal processing only consumed the later Change book in the stop run.
  assert.ok((await verify(world.reportPath,
    { rules: world.rulesPath, source: world.inputs1, width: 1 })).verified);

  console.log(JSON.stringify({
    archive: issued.checksum.slice(0, 12),
    stop: { status: r1.status, trips: r1.stops.length, arrived: r1.summary.arrived,
      reassigned: r1.summary.reassigned, resend: r1.resend.tickets.length,
      neighborReceiptsAccepted: audit.review.totals.accepted },
    withdrawal: { status: r2.status, rebooked: r2.summary.alreadyRebooked,
      restored: r2.summary.restored, resend: r2.resend.tickets.length },
  }));
} finally {
  await world.close();
}

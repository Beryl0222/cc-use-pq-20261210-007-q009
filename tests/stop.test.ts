import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { issue, verify } from "../src/dispatch/archive.js";
import { signoff } from "../src/dispatch/signoff.js";
import { encode } from "../src/intake/frame.js";
import {
  handleStopFiles, readNoticeFile, readStopReview,
} from "../src/dispatch/stop.js";
import { makeStopWorld, writeBoundArtifacts } from "./stop-world.js";

const exec = promisify(execFile);
const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const cli = join(root, "dist/src/cli.js");
const input = (world: Awaited<ReturnType<typeof makeStopWorld>>) => ({
  rules: world.rulesPath, source: world.inputs1, width: 1024,
});

test("stop notice pins the exact issuance; arrived boxes stay; only eligible boxes are reshuffled with real balances", async t => {
  const world = await makeStopWorld();
  t.after(world.close);
  const issued = await issue(input(world), 100, 140, world.reportPath);
  await writeBoundArtifacts(world, issued.checksum);

  const handled = await handleStopFiles({
    ...input(world), report: world.reportPath, notice: world.stopPath,
    sweep: world.sweep1Path, receipts: world.driverPath, at: 110, output: world.review1Path,
  });
  const r = handled.review;

  assert.equal(r.schema, "trip-stop-review/1");
  assert.equal(r.status, "applied");
  assert.equal(r.archive, issued.checksum);
  assert.deepEqual(r.dispositions.map(row => [row.id, row.state]), [["Stop-TripA-01", "applied"]]);
  assert.deepEqual(r.stops.map(stop => [stop.coach, stop.vehicle, stop.id]),
    [["TripA", "Bus07", "Stop-TripA-01"]]);

  const byTicket = new Map(r.decisions.map(row => [row.ticket, row]));
  // Proven at the next station (Museum tally) -> kept under actual arrival custody.
  const arrive = byTicket.get("Arrive")!;
  assert.equal(arrive.outcome, "arrived");
  assert.equal(arrive.at, "Museum");
  assert.equal(arrive.arrived?.station, "Museum");
  assert.equal(arrive.arrived?.massMatches, true);
  assert.equal(arrive.arrived?.tally, "WalkMuseum");

  // On-site boxes from the cancelled issuance move to the remaining Museum window.
  assert.equal(byTicket.get("Move1")?.outcome, "load");
  assert.equal(byTicket.get("Move1")?.vehicle, "TripC");
  assert.equal(byTicket.get("Move2")?.vehicle, "TripC");
  // A former cabinet 候补 is promoted onto the other car.
  assert.equal(byTicket.get("WaitC")?.outcome, "load");
  assert.equal(byTicket.get("WaitC")?.vehicle, "TripC");

  // The next still-eligible parcel sees the balance after every earlier placement.
  const waitF = byTicket.get("WaitF")!;
  assert.equal(waitF.outcome, "cabinet");
  assert.deepEqual(waitF.offers, [{
    vehicle: "TripC", reason: "full", currentMass: 23, currentBags: 4,
  }]);
  assert.equal(byTicket.get("WaitG")?.outcome, "cabinet");
  assert.equal(byTicket.get("WaitG")?.reason, "awaiting safe handover");

  const tripA = r.vehicles.find(row => row.vehicle === "TripA")!;
  assert.equal(tripA.state, "stopped");
  assert.deepEqual(tripA.archivedTickets, ["Arrive", "Move1", "Move2"]);
  assert.deepEqual(tripA.tickets, []);
  const tripC = r.vehicles.find(row => row.vehicle === "TripC")!;
  assert.equal(tripC.state, "active");
  assert.deepEqual(tripC.archivedTickets, ["Neighbor"]);
  assert.deepEqual(tripC.tickets, ["Neighbor", "Move1", "Move2", "WaitC"]);
  assert.deepEqual(tripC.addedTickets, ["Move1", "Move2", "WaitC"]);
  assert.equal(tripC.totalMass, 23);
  assert.equal(tripC.freeBags, 0);

  // Only the affected tickets are re-sent; the whole station manifest is not.
  assert.deepEqual(r.resend.tickets, ["Move1", "Move2", "WaitC"]);
  assert.deepEqual(r.resend.groups.map(group => [group.vehicle, group.tickets]),
    [["TripC", ["Move1", "Move2", "WaitC"]]]);

  // The same vehicle number's other route and the neighbouring shift stay checkable,
  // and their already-issued driver receipts still audit against the original archive.
  const untouched = new Map(r.untouched.map(row => [row.vehicle, row]));
  assert.deepEqual(untouched.get("TripB")?.archivedTickets, ["GardenOne"]);
  assert.deepEqual(untouched.get("TripB")?.receipts?.accepted, ["GardenOne"]);
  assert.deepEqual(untouched.get("TripC")?.receipts?.accepted, ["Neighbor"]);
  assert.equal(r.receiptTotals?.accepted, 2);
  assert.ok((await verify(world.reportPath, input(world))).verified);
  const audit = await signoff(world.reportPath, world.driverPath);
  const states = new Map(audit.review.actions.map(row => [row.ticket, row.state]));
  assert.equal(states.get("Neighbor"), "accepted");
  assert.equal(states.get("GardenOne"), "accepted");
  assert.equal(states.get("Arrive"), "missing");
  assert.equal(states.get("Move1"), "missing");
  assert.equal(states.get("Move2"), "missing");

  const reread = await readStopReview(world.review1Path);
  assert.equal(reread.checksum, handled.checksum);
  assert.equal((await readFile(world.review1Path, "utf8")).includes('"trip-stop-review/1"'), true);
});

test("withdrawal distinguishes already-reattributed boxes from boxes that can return", async t => {
  const world = await makeStopWorld();
  t.after(world.close);
  const issued = await issue(input(world), 100, 140, world.reportPath);
  await writeBoundArtifacts(world, issued.checksum);
  await handleStopFiles({
    ...input(world), report: world.reportPath, notice: world.stopPath,
    sweep: world.sweep1Path, receipts: world.driverPath, at: 110, output: world.review1Path,
  });

  const second = await handleStopFiles({
    rules: world.rulesPath, source: world.inputs2, report: world.reportPath,
    notice: world.withdrawPath, prior: world.review1Path, sweep: world.sweep2Path,
    receipts: world.driverPath, at: 120, output: world.review2Path,
  });
  const r = second.review;
  assert.equal(r.status, "withdrawn");
  assert.deepEqual(r.stops, []);
  assert.equal(r.dispositions[0].state, "applied");
  assert.match(r.dispositions[0].detail, /withdrew stop Stop-TripA-01/);

  assert.equal(r.withdrawals.length, 1);
  const effect = r.withdrawals[0];
  assert.equal(effect.stopNoticeId, "Stop-TripA-01");
  assert.deepEqual(effect.arrived, ["Arrive"]);
  assert.deepEqual(effect.alreadyRebooked.map(row => row.ticket), ["Move1"]);
  assert.equal(effect.alreadyRebooked[0].toDestination, "Garden");
  assert.equal(effect.alreadyRebooked[0].via, "redirect");
  assert.equal(effect.alreadyRebooked[0].evidence, world.keys.readyMove1Garden);
  assert.deepEqual(effect.restorable, ["Move2"]);

  const byTicket = new Map(r.decisions.map(row => [row.ticket, row]));
  assert.equal(byTicket.get("Arrive")?.outcome, "arrived");
  const move1 = byTicket.get("Move1")!;
  assert.equal(move1.outcome, "load");
  assert.equal(move1.vehicle, "TripB");
  assert.equal(move1.destination, "Garden");
  assert.ok(move1.rebooked);
  const move2 = byTicket.get("Move2")!;
  assert.equal(move2.vehicle, "TripA");
  assert.ok(move2.restored);
  assert.equal(byTicket.get("WaitC")?.vehicle, "TripA");
  assert.equal(byTicket.get("WaitF")?.vehicle, "TripA");
  assert.equal(byTicket.get("WaitG")?.outcome, "cabinet");

  const tripA = r.vehicles.find(row => row.vehicle === "TripA")!;
  assert.equal(tripA.state, "restored");
  assert.deepEqual(tripA.archivedTickets, []);
  assert.deepEqual(tripA.tickets, ["Move2", "WaitC", "WaitF"]);
  assert.equal(tripA.freeBags, 0);
  const tripB = r.vehicles.find(row => row.vehicle === "TripB")!;
  assert.equal(tripB.state, "active");
  assert.deepEqual(tripB.tickets, ["GardenOne", "Move1"]);
  assert.equal(tripB.freeBags, 0);
  const tripC = r.vehicles.find(row => row.vehicle === "TripC")!;
  assert.deepEqual(tripC.tickets, ["Neighbor"]);
  assert.equal(tripC.freeBags, 3);

  // Move2 returns to its original issuance and is not re-sent; Move1 and the
  // promoted waitlist tickets are the only new vehicle documents.
  assert.deepEqual(r.resend.tickets, ["Move1", "WaitC", "WaitF"]);
  assert.deepEqual(r.resend.groups.map(group => [group.vehicle, group.tickets]),
    [["TripA", ["WaitC", "WaitF"]], ["TripB", ["Move1"]]]);
  assert.equal(r.summary.alreadyRebooked, 1);
  assert.equal(r.summary.restored, 1);
  assert.equal(r.summary.arrived, 1);
});

test("a half notice record is a fault interval that cannot be adjudicated", async t => {
  const world = await makeStopWorld();
  t.after(world.close);
  const issued = await issue(input(world), 100, 140, world.reportPath);
  await writeBoundArtifacts(world, issued.checksum);

  const goodFrame = encode({
    id: "Stop-TripA-01", kind: "stop", minute: 102, archive: issued.checksum, coach: "TripA",
    vehicle: "Bus07", depart: 130, station: "Base", destination: "Museum", issuer: "DispatchOffice",
    reason: "framed complete notice",
  });
  const halfFrame = encode({
    id: "Stop-TripB-Half", kind: "stop", minute: 103, archive: issued.checksum,
    coach: "TripB", issuer: "DispatchOffice",
  }).subarray(0, 60);
  await world.write("half-notice.dat", Buffer.concat([goodFrame, halfFrame]));

  const mixed = await readNoticeFile(world.halfPath, 7);
  assert.equal(mixed.file.format, "framed");
  assert.equal(mixed.notices.length, 1);
  assert.equal(mixed.notices[0].id, "Stop-TripA-01");
  assert.deepEqual(mixed.file.faults.map(fault => fault.reason), ["truncated"]);
  assert.equal(mixed.file.faults[0].start, goodFrame.length);
  assert.equal(mixed.file.faults[0].end, goodFrame.length + halfFrame.length);

  const mixedReview = await handleStopFiles({
    ...input(world), report: world.reportPath, notice: world.halfPath,
    sweep: world.sweep1Path, at: 110,
  });
  assert.equal(mixedReview.review.status, "applied");
  assert.equal(mixedReview.review.noticeFiles[0].faults.length, 1);

  const onlyHalf = world.local("only-half.dat");
  await world.write("only-half.dat", halfFrame);
  const blocked = await handleStopFiles({
    ...input(world), report: world.reportPath, notice: onlyHalf, at: 110,
  });
  assert.equal(blocked.review.status, "incomplete");
  assert.deepEqual(blocked.review.stops, []);
  assert.equal(blocked.review.summary.noticeRecords, 0);
  assert.equal(blocked.review.summary.noticeFaults, 1);
  assert.deepEqual(blocked.review.scope, []);
});

test("exact pins and archive binding reject notices that do not name this issuance", async t => {
  const world = await makeStopWorld();
  t.after(world.close);
  const issued = await issue(input(world), 100, 140, world.reportPath);
  await writeBoundArtifacts(world, issued.checksum);

  await world.json("wrong-pin.json", { schema: "trip-stop/1", archive: issued.checksum,
    notices: [{ id: "Stop-BadPin", kind: "stop", minute: 102, coach: "TripA", depart: 131,
      issuer: "DispatchOffice" }] });
  const wrongPin = await handleStopFiles({
    ...input(world), report: world.reportPath, notice: world.local("wrong-pin.json"),
  });
  assert.equal(wrongPin.review.status, "idle");
  assert.equal(wrongPin.review.dispositions[0].state, "rejected");
  assert.match(wrongPin.review.dispositions[0].detail, /departure 131 does not match/);
  assert.deepEqual(wrongPin.review.stops, []);

  await world.json("unknown-trip.json", { schema: "trip-stop/1", archive: issued.checksum,
    notices: [{ id: "Stop-Ghost", kind: "stop", minute: 102, coach: "TripX",
      issuer: "DispatchOffice" }] });
  const unknown = await handleStopFiles({
    ...input(world), report: world.reportPath, notice: world.local("unknown-trip.json"),
  });
  assert.equal(unknown.review.dispositions[0].state, "rejected");
  assert.match(unknown.review.dispositions[0].detail, /not part of the bound issuance/);

  await world.json("foreign.json", { schema: "trip-stop/1", archive: "0".repeat(64),
    notices: [{ id: "Stop-Foreign", kind: "stop", minute: 102, coach: "TripA",
      issuer: "DispatchOffice" }] });
  await assert.rejects(handleStopFiles({
    ...input(world), report: world.reportPath, notice: world.local("foreign.json"),
  }), /another dispatch/);
});

test("the same vehicle number's other route can be stopped on its own without touching TripA", async t => {
  const world = await makeStopWorld();
  t.after(world.close);
  const issued = await issue(input(world), 100, 140, world.reportPath);
  await writeBoundArtifacts(world, issued.checksum);
  await world.json("stop-b.json", { schema: "trip-stop/1", archive: issued.checksum,
    issuer: "DispatchOffice", notices: [{
      id: "Stop-TripB-01", kind: "stop", minute: 103, coach: "TripB", vehicle: "Bus07",
      depart: 125, station: "Base", destination: "Garden", issuer: "DispatchOffice",
    }] });
  const result = await handleStopFiles({
    ...input(world), report: world.reportPath, notice: world.local("stop-b.json"), at: 110,
  });
  const r = result.review;
  assert.equal(r.status, "applied");
  assert.deepEqual(r.stops.map(stop => stop.coach), ["TripB"]);
  const tripB = r.vehicles.find(row => row.vehicle === "TripB")!;
  assert.equal(tripB.state, "stopped");
  assert.deepEqual(tripB.archivedTickets, ["GardenOne"]);
  const tripA = r.vehicles.find(row => row.vehicle === "TripA")!;
  assert.equal(tripA.state, "active");
  assert.deepEqual(tripA.archivedTickets, ["Arrive", "Move1", "Move2"]);
  // The TripA issuance and its driver receipts remain independently verifiable.
  const audit = await signoff(world.reportPath, world.driverPath);
  assert.equal(audit.review.totals.accepted, 2);
});

test("desk stop CLI and cancel alias expose the workbench with checked JSON output", async t => {
  const world = await makeStopWorld();
  t.after(world.close);
  const issued = await issue(input(world), 100, 140, world.reportPath);
  await writeBoundArtifacts(world, issued.checksum);

  const help = await exec(process.execPath, [cli, "--help"], { cwd: root });
  assert.match(help.stdout, /desk stop --rules/);

  const output = world.local("cli-review.json");
  const run = await exec(process.execPath, [cli, "stop",
    "--rules", world.rulesPath, "--sources", world.inputs1, "--report", world.reportPath,
    "--notice", world.stopPath, "--sweep", world.sweep1Path, "--receipts", world.driverPath,
    "--at", "110", "--output", output], { cwd: root });
  const parsed = JSON.parse(run.stdout) as { checksum: string; review: { status: string } };
  assert.equal(parsed.review.status, "applied");
  const envelope = JSON.parse(await readFile(output, "utf8")) as { checksum: string };
  assert.equal(envelope.checksum, parsed.checksum);

  const alias = await exec(process.execPath, [cli, "cancel",
    "--rules", world.rulesPath, "--sources", world.inputs1, "--report", world.reportPath,
    "--notice", world.stopPath, "--at", "110"], { cwd: root });
  assert.equal((JSON.parse(alias.stdout) as { review: { status: string } }).review.status, "applied");

  await assert.rejects(exec(process.execPath, [cli, "stop",
    "--rules", world.rulesPath, "--sources", world.inputs1, "--notice", world.stopPath], { cwd: root }),
    /missing --report/);
});

test("notice parsers accept document aliases and disambiguate a shared vehicle number", async t => {
  const world = await makeStopWorld();
  t.after(world.close);
  const issued = await issue(input(world), 100, 140, world.reportPath);
  await writeBoundArtifacts(world, issued.checksum);

  // Alternative schema/field vocabulary maps to the same exact trip.
  await world.json("alias.json", { schema: "trip-cancel/1", archive: issued.checksum, issuer: "Ops",
    stops: [{ id: "Alias-1", type: "cancel", minute: 104, trip: "TripA", carNumber: "Bus07",
      departure: 130, origin: "Base", dest: "Museum" }] });
  const alias = await handleStopFiles({
    ...input(world), report: world.reportPath, notice: world.local("alias.json"), at: 110,
  });
  assert.equal(alias.review.status, "applied");
  assert.deepEqual(alias.review.stops.map(stop => [stop.coach, stop.vehicle]), [["TripA", "Bus07"]]);

  // A bare car number plus the exact departure pin picks the other Bus07 route.
  await world.json("car-pinned.json", { schema: "trip-stop/1", archive: issued.checksum,
    notices: [{ id: "Car-1", kind: "stop", minute: 105, vehicle: "Bus07", depart: 125, issuer: "Ops" }] });
  const pinned = await handleStopFiles({
    ...input(world), report: world.reportPath, notice: world.local("car-pinned.json"), at: 110,
  });
  assert.deepEqual(pinned.review.stops.map(stop => stop.coach), ["TripB"]);

  // The same car number without the exact issuance pin cannot be adjudicated.
  await world.json("car-ambiguous.json", { schema: "trip-stop/1", archive: issued.checksum,
    notices: [{ id: "Car-2", kind: "stop", minute: 105, vehicle: "Bus07", issuer: "Ops" }] });
  const ambiguous = await handleStopFiles({
    ...input(world), report: world.reportPath, notice: world.local("car-ambiguous.json"), at: 110,
  });
  assert.equal(ambiguous.review.dispositions[0].state, "rejected");
  assert.match(ambiguous.review.dispositions[0].detail, /shared by 2 issued trips/);
  assert.deepEqual(ambiguous.review.stops, []);

  // A bare single-record JSON file using the report's `vehicle` trip vocabulary.
  await world.json("bare.json", { id: "Bare-1", kind: "stop", minute: 106,
    archive: issued.checksum, vehicle: "TripA", issuer: "Ops" });
  const bare = await handleStopFiles({
    ...input(world), report: world.reportPath, notice: world.local("bare.json"), at: 110,
  });
  assert.equal(bare.review.status, "applied");
  assert.deepEqual(bare.review.stops.map(stop => stop.coach), ["TripA"]);
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { issue, verify } from "../src/dispatch/archive.js";
import { signoff } from "../src/dispatch/signoff.js";
import { parseNoticeBytes, readStopResult, stop } from "../src/dispatch/stop.js";
import { signature } from "../src/custody/shape.js";
import { encode } from "../src/intake/frame.js";
import { packBook } from "../src/intake/seals.js";
import { action, alpha, fixture, key, readyAlpha, tag } from "./fixtures.js";

const exec = promisify(execFile);
const cli = (args: string[]) => exec(process.execPath, ["dist/src/cli.js", ...args]);

const cancelNotice = (checksum: string, extra: Record<string, unknown> = {}) => ({
  id: "StopMorning", kind: "cancel", day: "DayOne", coach: "Morning", depart: 111,
  archive: checksum, minute: 105, outlet: "DeskOne", ...extra,
});

test("stop targets the exact issuance, rebooks only its eligible bags and shows real balances", async t => {
  const work = await fixture();
  t.after(work.close);
  const reportPath = work.local("issued.json");
  const issued = await issue({ ...work.inputs, width: 1 }, 100, 130, reportPath);
  await work.json("driver.json", {
    schema: "trip-driver/1", archive: issued.checksum, issuer: "Driver",
    scans: [
      { ticket: "Alpha", coach: "Morning", minute: 101, seal: key(readyAlpha) },
      { ticket: "Beta", coach: "Later", minute: 129,
        seal: issued.report.decisions.find(row => row.ticket === "Beta")!.evidence.at(-1)!.hash },
    ],
  });
  await work.json("stop.json", { schema: "trip-stop/1", notices: [cancelNotice(issued.checksum)] });

  const result = await stop({
    rules: work.inputs.rules, report: reportPath, notice: work.local("stop.json"),
    sources: work.inputs.source, width: 4096, receipts: work.local("driver.json"),
    cutoff: 105, end: 130, output: work.local("stop-review.json"),
  });
  const review = result.review;
  assert.equal(review.schema, "trip-stop-review/1");
  // Only the exact cancelled trip's signed tickets are in scope: no station-wide resend.
  assert.deepEqual(review.scopeTickets, ["Alpha"]);
  assert.equal(review.targets[0].key, "Morning@111");
  assert.equal(review.targets[0].status, "cancelled");

  const alpha = review.dispositions.find(row => row.ticket === "Alpha")!;
  assert.equal(alpha.class, "rebooked");
  assert.equal(alpha.outcome, "load");
  assert.equal(alpha.vehicle, "Later");
  // Later already carries Beta from the issued plan: the offer must quote the
  // real remaining balance (1 bag / 11 mass), not a fresh zero garage.
  assert.deepEqual(alpha.offers.map(offer => [offer.vehicle, offer.reason, offer.currentBags, offer.currentMass]),
    [["Later", "loaded", 1, 11]]);

  const morning = review.vehicles.find(row => row.vehicle === "Morning")!;
  assert.equal(morning.status, "cancelled");
  assert.deepEqual(morning.tickets, []);
  assert.deepEqual(morning.removedTickets, ["Alpha"]);
  const later = review.vehicles.find(row => row.vehicle === "Later")!;
  assert.equal(later.status, "active");
  assert.deepEqual(later.tickets, ["Beta", "Alpha"]);
  assert.equal(later.totalMass, 19);
  assert.equal(later.freeBags, 1);
  const park = review.vehicles.find(row => row.vehicle === "Park")!;
  assert.deepEqual(park.tickets, []);

  // Actual sign-off onto the cancelled trip still produces a recovery task.
  assert.ok(review.handover.tasks.some(task =>
    task.ticket === "Alpha" && task.action === "recover_from_trip"));

  // The persisted envelope is checksummed and reloadable.
  const saved = await readStopResult(work.local("stop-review.json"));
  assert.equal(saved.checksum, result.checksum);
  assert.equal((saved.review as unknown as Record<string, unknown>).checksum, undefined);

  // The untouched original archive and the sibling shift's driver receipt still audit.
  const audit = await signoff(reportPath, work.local("driver.json"));
  assert.equal(audit.review.totals.accepted, 2);
  assert.equal(audit.review.actions.find(row => row.ticket === "Beta")?.state, "accepted");
  assert.equal(audit.review.actions.find(row => row.ticket === "Alpha")?.state, "accepted");
});

test("a box proven to have reached the next station stays in arrival custody and is not rebooked", async t => {
  const work = await fixture({
    scan: {
      schema: "trip-sweeps/1",
      sweeps: [{
        id: "MuseumWalk", station: "Museum", outlet: "Checker", scanned: 108, seen: 109,
        found: [{ ticket: "Alpha", bin: "M-Bin", mass: alpha.mass }],
      }],
    },
  });
  t.after(work.close);
  const reportPath = work.local("issued.json");
  const issued = await issue(work.inputs, 100, 130, reportPath);
  await work.json("stop.json", { schema: "trip-stop/1", notices: [cancelNotice(issued.checksum)] });

  const result = await stop({
    rules: work.inputs.rules, report: reportPath, notice: work.local("stop.json"),
    sources: work.inputs.source, sweep: work.inputs.sweep, cutoff: 110, end: 130,
  });
  const arrived = result.review.dispositions.find(row => row.ticket === "Alpha")!;
  assert.equal(arrived.class, "arrived");
  assert.equal(arrived.vehicle, null);
  assert.deepEqual(arrived.custody, { station: "Museum", state: "arrived", basis: "independent_sweep" });
  assert.equal(result.review.totals.arrived, 1);
  assert.deepEqual(result.review.waitlist, []);

  const morning = result.review.vehicles.find(row => row.vehicle === "Morning")!;
  assert.deepEqual(morning.tickets, []);
  const later = result.review.vehicles.find(row => row.vehicle === "Later")!;
  assert.deepEqual(later.tickets, ["Beta"]);
  assert.ok(!result.review.handover.tasks.some(task => task.ticket === "Alpha"));
});

test("a half notice (truncated frame or half JSON) cannot be adjudicated and writes no result", async t => {
  const work = await fixture();
  t.after(work.close);
  const reportPath = work.local("issued.json");
  const issued = await issue(work.inputs, 100, 130, reportPath);
  const noticeDoc = { schema: "trip-stop/1", notices: [cancelNotice(issued.checksum)] };

  const framedHalf = encode(noticeDoc).subarray(0, 40);
  const parsed = parseNoticeBytes(framedHalf);
  assert.equal(parsed.complete, false);
  assert.ok(parsed.issues.some(issue => issue.code === "truncated"));
  await writeFile(work.local("half.dat"), framedHalf);
  await assert.rejects(
    stop({
      rules: work.inputs.rules, report: reportPath, notice: work.local("half.dat"),
      cutoff: 105, end: 130, output: work.local("half-review.json"),
    }),
    /cannot be adjudicated/,
  );
  await assert.rejects(access(work.local("half-review.json")));

  await writeFile(work.local("half.json"), '{"schema":"trip-stop/1","notices":[');
  await assert.rejects(
    stop({ rules: work.inputs.rules, report: reportPath, notice: work.local("half.json"), cutoff: 105, end: 130 }),
    /JSON|Unexpected|end of/i,
  );

  // A complete framed stream of independent notice frames is accepted.
  const frames = Buffer.concat([encode(cancelNotice(issued.checksum)),
    encode({ id: "Other", kind: "cancel", coach: "Park", depart: 120, archive: issued.checksum, minute: 106 })]);
  const whole = parseNoticeBytes(frames);
  assert.equal(whole.complete, true);
  assert.deepEqual(whole.notices.map(notice => notice.id), ["StopMorning", "Other"]);
});

async function buildWithdrawBoard() {
  const directory = await mkdtemp(join(tmpdir(), "stop-withdraw-"));
  const local = (name: string) => join(directory, name);
  const rules = {
    exercise: "StopWithdraw",
    stations: [{ id: "Base", slots: 2 }, { id: "Museum", slots: 4 }],
    outlets: [
      { id: "DeskOne", edition: "manual", stations: ["Base"], actions: ["tag", "hold", "void"] },
      { id: "Restore", edition: "recovered", stations: ["Base", "Museum"],
        actions: ["tag", "accept", "ready", "hold", "void", "redirect"] },
    ],
    coaches: [
      { id: "Stop", from: "Base", destination: "Museum", open: 90, depart: 111, limit: 100, maxBags: 2 },
      { id: "Alt", from: "Base", destination: "Museum", open: 100, depart: 130, limit: 100, maxBags: 2 },
    ],
  };
  await writeFile(local("rules.json"), JSON.stringify(rules) + "\n");
  const a = tag("A", 1, { mass: 5 });
  const b = tag("B", 2, { mass: 5 });
  const c = tag("C", 3, { mass: 5 });
  const a1 = action("accept", "A", 1, key(a), { seen: 81 });
  const a2 = action("ready", "A", 2, key(a1), { seen: 82 });
  const b1 = action("accept", "B", 3, key(b), { seen: 88 });
  const b2 = action("ready", "B", 4, key(b1), { seen: 92 });
  const c1 = action("accept", "C", 5, key(c), { seen: 93 });
  const c2 = action("ready", "C", 6, key(c1), { seen: 94 });
  await writeFile(local("paper.dat"), packBook("DeskOne", "DayOne", "manual", [a, b, c]));
  await writeFile(local("terminal.dat"),
    packBook("Restore", "DayOne", "recovered", [a1, a2, b1, b2, c1, c2]));
  await writeFile(local("inputs.json"), JSON.stringify({
    sources: [{ label: "Paper", file: "paper.dat" }, { label: "Recovered", file: "terminal.dat" }],
  }) + "\n");
  const inputs = { rules: local("rules.json"), source: local("inputs.json"), width: 1024 };
  const reportPath = local("issued.json");
  const issued = await issue(inputs, 100, 130, reportPath);
  assert.deepEqual(issued.report.vehicles.map(row => [row.vehicle, row.tickets]),
    [["Alt", ["C"]], ["Stop", ["A", "B"]]]);
  const cancel = {
    schema: "trip-stop/1",
    notices: [{ id: "CancelStop", kind: "cancel", coach: "Stop", depart: 111,
      archive: issued.checksum, minute: 105 }],
  };
  await writeFile(local("cancel.json"), JSON.stringify(cancel) + "\n");
  const withdraw = {
    schema: "trip-stop/1",
    notices: [{ id: "WithdrawStop", kind: "withdraw", coach: "Stop", depart: 111,
      archive: issued.checksum, minute: 108 }],
  };
  await writeFile(local("withdraw.json"), JSON.stringify(withdraw) + "\n");
  const both = {
    schema: "trip-stop/1",
    notices: [cancel.notices[0], { ...withdraw.notices[0], id: "WithdrawSameBatch" }],
  };
  await writeFile(local("both.json"), JSON.stringify(both) + "\n");
  return {
    directory, local, inputs, reportPath, checksum: issued.checksum,
    cancelPath: local("cancel.json"), withdrawPath: local("withdraw.json"), bothPath: local("both.json"),
  };
}

test("real balances drive the waitlist queue; withdrawal keeps rebooked bags and restores the rest", async t => {
  const board = await buildWithdrawBoard();
  t.after(() => rm(board.directory, { recursive: true, force: true }));
  const common = { rules: board.inputs.rules, report: board.reportPath, sources: board.inputs.source, width: 1024 };

  // First run: cancel only. A takes the last-but-one Alt slot (C is the issued
  // baseline); B is the next eligible bag and must see Alt already full.
  const r1Path = board.local("r1.json");
  const r1 = await stop({ ...common, notice: board.cancelPath, cutoff: 105, end: 130, output: r1Path });
  const r1Review = r1.review;
  assert.deepEqual(r1Review.scopeTickets, ["A", "B"]);
  const a1 = r1Review.dispositions.find(row => row.ticket === "A")!;
  const b1 = r1Review.dispositions.find(row => row.ticket === "B")!;
  assert.equal(a1.class, "rebooked");
  assert.equal(a1.vehicle, "Alt");
  assert.deepEqual([a1.offers[0].reason, a1.offers[0].currentBags, a1.offers[0].currentMass],
    ["loaded", 1, 5]);
  assert.equal(b1.class, "standby");
  assert.equal(b1.vehicle, null);
  assert.deepEqual(b1.offers.map(offer => [offer.vehicle, offer.reason, offer.currentBags, offer.currentMass]),
    [["Alt", "full", 2, 10]]);
  assert.deepEqual(r1Review.waitlist, ["B"]);
  assert.deepEqual(r1Review.vehicles.find(row => row.vehicle === "Alt")!.tickets, ["C", "A"]);
  assert.deepEqual(r1Review.vehicles.find(row => row.vehicle === "Stop")!.tickets, []);
  assert.deepEqual(r1Review.cabinets.find(row => row.station === "Base")?.occupied, ["B"]);

  // Withdrawal arriving as a second independent run chained to the prior result:
  // A stays on Alt (already rebooked), B returns to the reinstated Stop trip.
  const r2 = await stop({ ...common, notice: board.withdrawPath, cutoff: 108, end: 130, prior: r1Path });
  const r2Review = r2.review;
  const a2 = r2Review.dispositions.find(row => row.ticket === "A")!;
  const b2 = r2Review.dispositions.find(row => row.ticket === "B")!;
  assert.equal(a2.class, "kept_rebooked");
  assert.equal(a2.vehicle, "Alt");
  assert.equal(b2.class, "restored");
  assert.equal(b2.vehicle, "Stop");
  assert.equal(r2Review.targets[0].status, "restored");
  assert.deepEqual(r2Review.vehicles.find(row => row.vehicle === "Alt")!.tickets, ["C", "A"]);
  assert.deepEqual(r2Review.vehicles.find(row => row.vehicle === "Stop")!.tickets, ["B"]);
  assert.deepEqual(r2Review.cabinets.find(row => row.station === "Base")?.occupied, []);
  assert.equal(r2Review.totals.keptRebooked, 1);
  assert.equal(r2Review.totals.restored, 1);

  // Cancel and withdraw in one independent notice sequence obey the same rule.
  const sameBatch = await stop({ ...common, notice: board.bothPath, cutoff: 108, end: 130 });
  const a3 = sameBatch.review.dispositions.find(row => row.ticket === "A")!;
  const b3 = sameBatch.review.dispositions.find(row => row.ticket === "B")!;
  assert.equal(a3.class, "kept_rebooked");
  assert.equal(a3.vehicle, "Alt");
  assert.equal(b3.class, "restored");
  assert.equal(b3.vehicle, "Stop");
  assert.deepEqual(sameBatch.review.steps.map(step => [step.kind, step.counts.rebooked,
    step.counts.restored, step.counts.keptRebooked]),
  [["cancel", 1, 0, 0], ["withdraw", 0, 1, 1]]);

  // A prior result bound to another archive must not be reused.
  const wrongReview = { ...r2Review, archive: "f".repeat(64) };
  await writeFile(board.local("wrong-prior.json"),
    JSON.stringify({ checksum: signature(wrongReview), review: wrongReview }) + "\n");
  await assert.rejects(
    stop({ ...common, notice: board.withdrawPath, cutoff: 108, end: 130,
      prior: board.local("wrong-prior.json") }),
    /prior stop result belongs to another dispatch/,
  );
});

test("stop is exposed through the desk CLI with strict flags and the cancel alias", async t => {
  const work = await fixture();
  t.after(work.close);
  const saved = work.local("issued.json");
  const issued = await issue(work.inputs, 100, 130, saved);
  await work.json("stop.json", {
    schema: "trip-stop/1",
    notices: [cancelNotice(issued.checksum, { id: "CliStop" })],
  });
  const help = await cli(["--help"]);
  assert.match(help.stdout, /desk stop --rules/);
  const core = ["--rules", work.inputs.rules, "--report", saved, "--notice", work.local("stop.json"),
    "--cutoff", "105", "--end", "130", "--sources", work.inputs.source];
  const run = JSON.parse((await cli(["stop", ...core, "--output", work.local("cli-review.json")])).stdout);
  assert.equal(run.review.totals.affected, 1);
  assert.equal(run.review.dispositions[0].vehicle, "Later");
  const alias = JSON.parse((await cli(["cancel", ...core])).stdout);
  assert.equal(alias.review.targets[0].coach, "Morning");
  const windowFlags = ["--rules", work.inputs.rules, "--report", saved,
    "--notice", work.local("stop.json"), "--cutoff", "105", "--end", "50",
    "--sources", work.inputs.source];
  await assert.rejects(cli(["stop", ...windowFlags]), /bounds/);
  await assert.rejects(cli(["stop", ...core, "--unknown", "x"]), /Unknown|unknown/);
});

test("synonymous notice vocabulary and runbook flag spellings are accepted", async t => {
  const work = await fixture();
  t.after(work.close);
  const saved = work.local("issued.json");
  const issued = await issue(work.inputs, 100, 130, saved);
  // Alternative schema name and kind vocabulary normalize to the canonical model.
  await work.json("alt-notice.json", {
    schema: "trip-cancel/1",
    notices: [{ id: "AltStop", kind: "stop", coach: "Morning", depart: 111,
      archive: issued.checksum, minute: 105 }],
  });
  const direct = await stop({
    rules: work.inputs.rules, report: saved, notice: work.local("alt-notice.json"),
    sources: work.inputs.source, cutoff: 105, end: 130,
  });
  assert.equal(direct.review.notices[0].kind, "cancel");
  assert.equal(direct.review.targets[0].status, "cancelled");

  // The reroute command with aliased flags --archive / --notice-file / --source.
  const run = JSON.parse((await cli(["reroute",
    "--rules", work.inputs.rules, "--archive", saved, "--notice-file", work.local("alt-notice.json"),
    "--cutoff", "105", "--end", "130", "--source", work.inputs.source])).stdout);
  assert.equal(run.review.totals.affected, 1);
  assert.equal(run.review.dispositions[0].class, "rebooked");
});

test("a notice for an unknown trip or another archive is refused before any arrangement", async t => {
  const work = await fixture();
  t.after(work.close);
  const saved = work.local("issued.json");
  const issued = await issue(work.inputs, 100, 130, saved);
  const base = { rules: work.inputs.rules, report: saved, cutoff: 105, end: 130 };

  await work.json("bad-coach.json", {
    schema: "trip-stop/1",
    notices: [cancelNotice(issued.checksum, { id: "BadCoach", coach: "NoSuchCoach" })],
  });
  await assert.rejects(stop({ ...base, notice: work.local("bad-coach.json") }),
    /absent from the issued dispatch/);

  await work.json("bad-archive.json", {
    schema: "trip-stop/1",
    notices: [cancelNotice("0".repeat(64), { id: "BadArchive" })],
  });
  await assert.rejects(stop({ ...base, notice: work.local("bad-archive.json") }),
    /bound to another dispatch archive/);

  // The original archive is untouched and still verifies.
  const verified = await verify(saved, work.inputs);
  assert.equal(verified.verified, true);
});

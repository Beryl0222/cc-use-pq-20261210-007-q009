import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { packBook } from "../src/intake/seals.js";
import { action, key, tag } from "./fixtures.js";

/**
 * Shared stop-notice world.
 *
 * TripA  Bus07 Base->Museum dep130 maxBags3  <- the issuance being stopped
 * TripB  Bus07 Base->Garden dep125 maxBags2  <- same 车号, another valid route
 * TripC  Bus11 Base->Museum dep140 maxBags4  <- neighbouring same-station shift
 *
 * At the issued cutoff 100: Arrive/Move1/Move2 fill TripA; Neighbor is on TripC
 * with a driver receipt; GardenOne is on TripB with a driver receipt; WaitC and
 * WaitF are only accepted, WaitG is still a manual tag. Late ready actions arrive
 * by minute 107; a post-stop redirect moves Move1 to Garden by minute 117.
 */
export const stopRules = {
  exercise: "FerryStop",
  stations: [
    { id: "Base", slots: 8 },
    { id: "Museum", slots: 4 },
    { id: "Garden", slots: 4 },
  ],
  outlets: [
    { id: "DeskOne", edition: "manual", stations: ["Base"], actions: ["tag", "hold", "void"] },
    { id: "Restore", edition: "recovered", stations: ["Base", "Museum"],
      actions: ["tag", "accept", "ready", "hold", "void", "redirect"] },
    { id: "Checker", edition: "recovered", stations: ["Base", "Museum", "Garden"], actions: ["hold"] },
  ],
  coaches: [
    { id: "TripA", vehicle: "Bus07", from: "Base", destination: "Museum", open: 90, depart: 130, limit: 40, maxBags: 3 },
    { id: "TripB", vehicle: "Bus07", from: "Base", destination: "Garden", open: 95, depart: 125, limit: 30, maxBags: 2 },
    { id: "TripC", vehicle: "Bus11", from: "Base", destination: "Museum", open: 100, depart: 140, limit: 60, maxBags: 4 },
  ],
};

export interface StopWorld {
  directory: string;
  local: (name: string) => string;
  json: (name: string, value: unknown) => Promise<void>;
  write: (name: string, data: Buffer | string) => Promise<void>;
  rulesPath: string;
  inputs1: string;
  inputs2: string;
  reportPath: string;
  review1Path: string;
  review2Path: string;
  sweep1Path: string;
  sweep2Path: string;
  driverPath: string;
  stopPath: string;
  withdrawPath: string;
  halfPath: string;
  keys: Record<string, string>;
  close: () => Promise<void>;
}

export function sweepDocument(baseScanned: number, baseSeen: number) {
  return { schema: "trip-sweeps/1", sweeps: [
    { id: "WalkMuseum", station: "Museum", outlet: "Checker", scanned: 108, seen: 109,
      found: [{ ticket: "Arrive", bin: "M-Arrive", mass: 8 }] },
    { id: "WalkBase", station: "Base", outlet: "Checker", scanned: baseScanned, seen: baseSeen,
      found: [
        { ticket: "Move1", bin: "B-Move1", mass: 6 },
        { ticket: "Move2", bin: "B-Move2", mass: 5 },
        { ticket: "WaitC", bin: "B-WaitC", mass: 7 },
        { ticket: "WaitF", bin: "B-WaitF", mass: 4 },
        { ticket: "WaitG", bin: "B-WaitG", mass: 3 },
      ] },
  ] };
}

export function driverDocument(checksum: string) {
  return { schema: "trip-driver/1", archive: checksum, issuer: "DriverTeam",
    scans: [
      { ticket: "Neighbor", coach: "TripC", minute: 105, seal: undefined as unknown as string },
      { ticket: "GardenOne", coach: "TripB", minute: 102, seal: undefined as unknown as string },
    ] };
}

export function stopDocument(checksum: string, extraNotices: unknown[] = []) {
  return { schema: "trip-stop/1", archive: checksum, issuer: "DispatchOffice",
    notices: [
      { id: "Stop-TripA-01", kind: "stop", minute: 102, coach: "TripA", vehicle: "Bus07",
        depart: 130, station: "Base", destination: "Museum", issuer: "DispatchOffice",
        reason: "Bus07 TripA departure cancelled for this issuance" },
      ...extraNotices,
    ] };
}

export function withdrawDocument(checksum: string) {
  return { schema: "trip-stop/1", archive: checksum, issuer: "DispatchOffice",
    notices: [
      { id: "Withdraw-TripA-01", kind: "withdraw", minute: 118, reference: "Stop-TripA-01",
        coach: "TripA", vehicle: "Bus07", depart: 130, station: "Base", destination: "Museum",
        issuer: "DispatchOffice", reason: "service restored" },
    ] };
}

export async function makeStopWorld(): Promise<StopWorld> {
  const directory = await mkdtemp(join(tmpdir(), "stop-desk-"));
  const local = (name: string) => join(directory, name);
  const json = async (name: string, value: unknown) =>
    writeFile(local(name), JSON.stringify(value, null, 2) + "\n");
  const write = async (name: string, data: Buffer | string) =>
    writeFile(local(name), data);

  // --- Original handbooks -------------------------------------------------
  const tagArrive = tag("Arrive", 1, { mass: 8 });
  const tagMove1 = tag("Move1", 2, { mass: 6 });
  const tagMove2 = tag("Move2", 3, { mass: 5 });
  const tagWaitC = tag("WaitC", 4, { mass: 7 });
  const tagWaitF = tag("WaitF", 5, { mass: 4 });
  const tagWaitG = tag("WaitG", 6, { mass: 3 });
  const tagNeighbor = tag("Neighbor", 7, { mass: 5 });
  const tagGarden = tag("GardenOne", 8, { mass: 6, destination: "Garden" });
  const paper = packBook("DeskOne", "StopDay", "manual",
    [tagArrive, tagMove1, tagMove2, tagWaitC, tagWaitF, tagWaitG, tagNeighbor, tagGarden]);

  const accArrive = action("accept", "Arrive", 1, key(tagArrive), { seen: 81 });
  const rdyArrive = action("ready", "Arrive", 2, key(accArrive), { seen: 82 });
  const accMove1 = action("accept", "Move1", 3, key(tagMove1), { seen: 83 });
  const rdyMove1 = action("ready", "Move1", 4, key(accMove1), { seen: 84 });
  const accMove2 = action("accept", "Move2", 5, key(tagMove2), { seen: 85 });
  const rdyMove2 = action("ready", "Move2", 6, key(accMove2), { seen: 86 });
  const accNeighbor = action("accept", "Neighbor", 7, key(tagNeighbor), { seen: 87 });
  const rdyNeighbor = action("ready", "Neighbor", 8, key(accNeighbor), { seen: 88 });
  const accGarden = action("accept", "GardenOne", 9, key(tagGarden), { seen: 89 });
  const rdyGarden = action("ready", "GardenOne", 10, key(accGarden), { seen: 90 });
  const accWaitC = action("accept", "WaitC", 11, key(tagWaitC), { seen: 91 });
  const accWaitF = action("accept", "WaitF", 12, key(tagWaitF), { seen: 92 });
  const recovered = packBook("Restore", "StopDay", "recovered", [
    accArrive, rdyArrive, accMove1, rdyMove1, accMove2, rdyMove2,
    accNeighbor, rdyNeighbor, accGarden, rdyGarden, accWaitC, accWaitF,
  ]);

  // --- Late readiness for the former waitlist -----------------------------
  const rdyWaitC = action("ready", "WaitC", 1, key(accWaitC),
    { serial: "ReadyWaitC", tick: 104, seen: 106 });
  const rdyWaitF = action("ready", "WaitF", 2, key(accWaitF),
    { serial: "ReadyWaitF", tick: 105, seen: 107 });
  const late = packBook("Restore", "StopLate", "recovered", [rdyWaitC, rdyWaitF]);

  // --- Post-stop rebooking of Move1 to Garden (redirect + re-confirm) -----
  const redirectMove1 = action("redirect", "Move1", 1, key(rdyMove1),
    { serial: "RedirMove1Garden", destination: "Garden", tick: 112, seen: 113 });
  const acceptMove1Garden = action("accept", "Move1", 2, key(redirectMove1),
    { serial: "AcceptMove1Garden", tick: 114, seen: 115 });
  const readyMove1Garden = action("ready", "Move1", 3, key(acceptMove1Garden),
    { serial: "ReadyMove1Garden", tick: 116, seen: 117 });
  const change = packBook("Restore", "StopChange", "recovered",
    [redirectMove1, acceptMove1Garden, readyMove1Garden]);

  await Promise.all([
    json("rules.json", stopRules),
    write("paper.dat", paper),
    write("recovered.dat", recovered),
    write("late.dat", late),
    write("change.dat", change),
    json("inputs1.json", { sources: [
      { label: "Paper", file: "paper.dat" },
      { label: "Recovered", file: "recovered.dat" },
      { label: "Late", file: "late.dat" },
    ] }),
    json("inputs2.json", { sources: [
      { label: "Paper", file: "paper.dat" },
      { label: "Recovered", file: "recovered.dat" },
      { label: "Late", file: "late.dat" },
      { label: "Change", file: "change.dat" },
    ] }),
    json("sweep1.json", sweepDocument(108, 109)),
    json("sweep2.json", sweepDocument(118, 119)),
  ]);

  const keys = {
    tagArrive: key(tagArrive), rdyArrive: key(rdyArrive),
    tagMove1: key(tagMove1), rdyMove1: key(rdyMove1),
    redirectMove1: key(redirectMove1), readyMove1Garden: key(readyMove1Garden),
    rdyMove2: key(rdyMove2), rdyNeighbor: key(rdyNeighbor), rdyGarden: key(rdyGarden),
    rdyWaitC: key(rdyWaitC), rdyWaitF: key(rdyWaitF),
  };

  return {
    directory, local, json, write,
    rulesPath: local("rules.json"),
    inputs1: local("inputs1.json"),
    inputs2: local("inputs2.json"),
    reportPath: local("report.json"),
    review1Path: local("review1.json"),
    review2Path: local("review2.json"),
    sweep1Path: local("sweep1.json"),
    sweep2Path: local("sweep2.json"),
    driverPath: local("driver.json"),
    stopPath: local("stop1.json"),
    withdrawPath: local("withdraw1.json"),
    halfPath: local("half-notice.dat"),
    keys,
    close: () => rm(directory, { recursive: true, force: true }),
  };
}

/** Write the checksum-bound driver receipt and the two notice documents. */
export async function writeBoundArtifacts(world: StopWorld, checksum: string) {
  const driver = driverDocument(checksum);
  driver.scans[0].seal = world.keys.rdyNeighbor;
  driver.scans[1].seal = world.keys.rdyGarden;
  await world.json("driver.json", driver);
  await world.json("stop1.json", stopDocument(checksum));
  await world.json("withdraw1.json", withdrawDocument(checksum));
}

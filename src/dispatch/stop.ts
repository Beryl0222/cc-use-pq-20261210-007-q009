import { createHash } from "node:crypto";
import {
  identifier, instructions, list, quantity, shaText, signature, sorted, table, message,
} from "../custody/shape.js";
import { publicSettings, readContract, type Contract, type Coach } from "../custody/schedule.js";
import type { Citation, Frame } from "../intake/frame.js";
import { Decoder, MARK, MAX_STREAM } from "../intake/frame.js";
import { readIntake, readJSON, regular, writeOnce } from "../intake/files.js";
import { material } from "../custody/reconcile.js";
import { ledger, type Parcel } from "../custody/ledger.js";
import { readSweeps, reconcileFloor, type Physical } from "./sweep.js";
import { readReport, type Report } from "./archive.js";
import { auditHandover, type ReceiptAudit } from "./signoff.js";

export const STOP_SCHEMA = "trip-stop/1";
export const STOP_REVIEW_SCHEMA = "trip-stop-review/1";
/** Schema names accepted for an independent stop/withdrawal incoming document. */
export const NOTICE_SCHEMAS: ReadonlySet<string> = new Set([
  STOP_SCHEMA, "trip-cancel/1", "trip-notice/1", "trip-suspension/1",
]);

export type NoticeKind = "stop" | "withdraw";
export type NoticeState =
  | "applied"
  | "already_active"
  | "duplicate"
  | "rejected"
  | "unresolved";

export interface NoticeFault {
  start: number;
  end: number;
  reason: string;
}

export interface StopNotice {
  id: string;
  kind: NoticeKind;
  minute: number;
  archive: string;
  /** Exact issued trip id (车次) inside the bound dispatch archive; optional for a
   * withdrawal that names the original stop notice via `reference`. */
  coach?: string;
  /** Physical vehicle number (车号), when the notice pins it. */
  vehicle?: string;
  depart?: number;
  station?: string;
  destination?: string;
  issuer: string;
  reason?: string;
  /** Withdrawal references the id of the stop notice it rescinds. */
  reference?: string;
  order: number;
  source: string;
}

export interface NoticeFileInfo {
  source: string;
  format: "json" | "framed";
  bytes: number;
  digest: string;
  notices: number;
  faults: NoticeFault[];
}

export interface NoticeDisposition {
  id: string;
  kind: NoticeKind;
  minute: number;
  coach: string;
  issuer: string;
  source: string;
  state: NoticeState;
  detail: string;
}

export interface ActiveStop {
  id: string;
  minute: number;
  archive: string;
  coach: string;
  vehicle?: string;
  depart?: number;
  station?: string;
  destination?: string;
  issuer: string;
  reason?: string;
  source: string;
}

export interface RebookedTicket {
  ticket: string;
  fromDestination: string;
  toDestination: string;
  via: "redirect" | "driver_receipt" | "route_change";
  evidence: string;
  at: number;
}

export interface WithdrawalEffect {
  noticeId: string;
  reference: string;
  coach: string;
  minute: number;
  stopNoticeId: string;
  arrived: string[];
  alreadyRebooked: RebookedTicket[];
  restorable: string[];
}

export interface ArrivalProof {
  station: string;
  tally: string;
  scanned: number;
  outlet: string;
  bin: string;
  mass: number;
  massMatches: boolean;
}

export interface ScopeTicket {
  ticket: string;
  role: "archived" | "waitlist";
  coach?: string;
  classification: "arrived" | "arrival_disputed" | "eligible" | "void" | "missing";
  detail: string;
  arrival?: ArrivalProof;
  floorState?: Physical["state"];
}

export interface PlanOffer {
  vehicle: string;
  reason: "loaded" | "too_early" | "closed" | "over_mass" | "full";
  currentMass: number;
  currentBags: number;
}

export interface PlanDecision {
  ticket: string;
  group: string;
  at: string;
  destination: string;
  mass: number;
  currentStage: Parcel["stage"];
  scopeRole: "archived" | "waitlist";
  outcome: "load" | "cabinet" | "overflow" | "removed" | "arrived";
  reason: string;
  offers: PlanOffer[];
  vehicle?: string;
  vehicleNumber?: string;
  cabinetSlot?: number;
  evidence: Citation[];
  arrived?: ArrivalProof;
  restored?: boolean;
  rebooked?: RebookedTicket;
}

export interface StopVehicleBalance {
  vehicle: string;
  vehicleNumber: string;
  from: string;
  destination: string;
  open: number;
  depart: number;
  limit: number;
  maxBags: number;
  state: "stopped" | "restored" | "active";
  archivedTickets: string[];
  tickets: string[];
  addedTickets: string[];
  totalMass: number;
  freeBags: number;
}

export interface ResendGroup {
  vehicle: string;
  vehicleNumber: string;
  from: string;
  destination: string;
  open: number;
  depart: number;
  tickets: string[];
}

export interface StopReview {
  schema: typeof STOP_REVIEW_SCHEMA;
  exercise: string;
  archive: string;
  archiveCutoff: number;
  archiveEnd: number;
  at: number;
  settings: string;
  noticeFiles: NoticeFileInfo[];
  dispositions: NoticeDisposition[];
  stops: ActiveStop[];
  withdrawals: WithdrawalEffect[];
  scope: ScopeTicket[];
  decisions: PlanDecision[];
  vehicles: StopVehicleBalance[];
  cabinets: { station: string; occupied: string[]; remaining: number }[];
  resend: { tickets: string[]; groups: ResendGroup[] };
  untouched: {
    vehicle: string;
    vehicleNumber: string;
    from: string;
    destination: string;
    depart: number;
    archivedTickets: string[];
    receipts?: { accepted: string[]; unresolved: string[] };
  }[];
  receiptTotals?: ReceiptAudit["totals"];
  status: "applied" | "withdrawn" | "incomplete" | "idle";
  summary: {
    noticeRecords: number;
    noticeFaults: number;
    stoppedTrips: number;
    arrived: number;
    rehandled: number;
    reassigned: number;
    waiting: number;
    alreadyRebooked: number;
    restored: number;
  };
}

const NOTICE_FIELDS = [
  "id", "kind", "type", "minute", "at", "time", "sequence",
  "archive", "checksum",
  "coach", "trip", "run", "tripId", "vehicleId",
  "vehicle", "vehicleNumber", "carNumber", "carNo", "plate",
  "depart", "departure", "station", "origin", "destination", "dest",
  "issuer", "author", "reason", "note", "reference", "ref",
];

function pick(row: Record<string, unknown>, ...keys: string[]): unknown {
  for (const key of keys) if (row[key] !== undefined) return row[key];
  return undefined;
}

function normalizeKind(value: unknown): NoticeKind {
  if (value === "stop" || value === "cancel" || value === "cancelled" || value === "suspend" ||
    value === "halt" || value === "stop_service" || value === "停驶" || value === "取消") return "stop";
  if (value === "withdraw" || value === "withdrawal" || value === "revoke" || value === "recall" ||
    value === "rescind" || value === "resume" || value === "restore" || value === "撤回") return "withdraw";
  throw new Error("invalid stop notice kind");
}

function readNotice(value: unknown, ctx: { source: string; order: number; archive?: string; issuer?: string }): StopNotice {
  const row = instructions(value, NOTICE_FIELDS, "stop notice");
  const kind = normalizeKind(pick(row, "kind", "type"));
  const archive = shaText(pick(row, "archive", "checksum") ?? ctx.archive, "notice archive");
  const issuer = identifier(pick(row, "issuer", "author") ?? ctx.issuer, "notice issuer");
  const minute = quantity(pick(row, "minute", "at", "time"), "notice minute");
  const notice: StopNotice = {
    id: identifier(row.id, "notice id"),
    kind, minute, archive, issuer, order: ctx.order, source: ctx.source,
  };
  const coach = pick(row, "coach", "trip", "run", "tripId", "vehicleId");
  if (coach !== undefined) notice.coach = identifier(coach, "notice trip");
  // `vehicle` is the report vocabulary for the exact trip id; when no explicit
  // trip field exists it is kept as the car pin and resolved against the archive.
  const car = pick(row, "vehicleNumber", "carNumber", "carNo", "plate") ??
    (coach === undefined ? row.vehicle : undefined);
  if (car !== undefined) notice.vehicle = identifier(car, "notice vehicle number");
  const depart = pick(row, "depart", "departure");
  if (depart !== undefined) notice.depart = quantity(depart, "notice departure", 1);
  const station = pick(row, "station", "origin");
  if (station !== undefined) notice.station = identifier(station, "notice station");
  const destination = pick(row, "destination", "dest");
  if (destination !== undefined) notice.destination = identifier(destination, "notice destination");
  const reason = pick(row, "reason", "note");
  if (reason !== undefined) notice.reason = message(reason, "notice reason");
  const reference = pick(row, "reference", "ref");
  if (reference !== undefined) notice.reference = identifier(reference, "notice reference");
  return notice;
}

export function orderNotices(notices: readonly StopNotice[]): StopNotice[] {
  return notices.slice().sort((a, b) => a.minute - b.minute || a.order - b.order ||
    sorted(a.source, b.source) || sorted(a.id, b.id));
}

/** Validate a `trip-stop/1` JSON batch document. */
export function parseStopDocument(raw: unknown, source = "notice.json"): StopNotice[] {
  const doc = instructions(raw, ["schema", "archive", "checksum", "issuer", "author",
    "notices", "stops", "records", "items"], "stop notice file");
  if (typeof doc.schema !== "string" || !NOTICE_SCHEMAS.has(doc.schema)) {
    throw new Error("unknown stop notice version");
  }
  const archive = pick(doc, "archive", "checksum");
  const issuer = pick(doc, "issuer", "author");
  if (archive !== undefined) shaText(archive, "notice archive");
  if (issuer !== undefined) identifier(issuer, "notice issuer");
  const rows = list(pick(doc, "notices", "stops", "records", "items") ?? [],
    "notices", 0, 500, item => item as Record<string, unknown>);
  const notices = rows.map((row, index) => readNotice(row, {
    source, order: index,
    ...(archive !== undefined ? { archive: archive as string } : {}),
    ...(issuer !== undefined ? { issuer: issuer as string } : {}),
  }));
  table(notices, notice => notice.id, "stop notice id");
  return orderNotices(notices);
}

function isNoticeDocument(raw: unknown): boolean {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const row = raw as Record<string, unknown>;
  return typeof row.schema === "string" ||
    Array.isArray(row.notices) || Array.isArray(row.stops) ||
    Array.isArray(row.records) || Array.isArray(row.items);
}

function collectFrames(frames: Frame[], source: string): { notices: StopNotice[]; faults: NoticeFault[] } {
  const notices: StopNotice[] = [];
  const faults: NoticeFault[] = [];
  let order = 0;
  for (const frame of frames) {
    if (!frame.ok) {
      faults.push({ start: frame.begin, end: frame.end, reason: frame.code });
      continue;
    }
    const data = frame.data as { schema?: unknown } | null;
    try {
      if (data && typeof data === "object" && typeof data.schema === "string" &&
        NOTICE_SCHEMAS.has(data.schema)) {
        notices.push(...parseStopDocument(data, source));
      } else {
        notices.push(readNotice(frame.data, { source, order: order++ }));
      }
    } catch (error) {
      faults.push({ start: frame.citation.begin, end: frame.citation.end,
        reason: error instanceof Error ? error.message : String(error) });
    }
  }
  table(notices, notice => notice.id, "stop notice id");
  return { notices: orderNotices(notices), faults };
}

/**
 * Read an independent notice incoming item. JSON `trip-stop/1` documents and the
 * same 0x1E-framed record streams are both accepted. A half (truncated) record is
 * kept as a fault interval and never adjudicated; complete records continue.
 */
export async function readNoticeFile(path: string, width = 65536):
Promise<{ file: NoticeFileInfo; notices: StopNotice[] }> {
  const chunk = quantity(width, "read width", 1, 1024 * 1024);
  return regular(path, MAX_STREAM, async (handle, size) => {
    const probe = Buffer.alloc(1);
    const probed = await handle.read(probe, 0, 1, 0);
    const framed = probed.bytesRead === 1 && probe[0] === MARK;
    const digest = createHash("sha256");
    if (framed) {
      const frames: Frame[] = [];
      const decoder = new Decoder(path, frame => frames.push(frame));
      for await (const part of handle.createReadStream({ autoClose: false, highWaterMark: chunk })) {
        const bytes = part as Buffer;
        decoder.push(bytes);
        digest.update(bytes);
      }
      decoder.finish();
      const { notices, faults } = collectFrames(frames, path);
      const file: NoticeFileInfo = { source: path, format: "framed", bytes: size,
        digest: digest.digest("hex"), notices: notices.length, faults };
      return { file, notices };
    }
    const buffer = Buffer.alloc(size);
    for (let offset = 0; offset < size;) {
      const block = await handle.read(buffer, offset, size - offset, offset);
      if (!block.bytesRead) throw new Error("notice file ended prematurely");
      offset += block.bytesRead;
    }
    digest.update(buffer);
    const raw = JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(buffer)) as unknown;
    let notices: StopNotice[];
    if (Array.isArray(raw)) {
      notices = raw.map((item, index) => readNotice(item, { source: path, order: index }));
    } else if (isNoticeDocument(raw)) {
      notices = parseStopDocument(raw, path);
    } else {
      notices = [readNotice(raw, { source: path, order: 0 })];
    }
    table(notices, notice => notice.id, "stop notice id");
    const file: NoticeFileInfo = { source: path, format: "json", bytes: size,
      digest: digest.digest("hex"), notices: notices.length, faults: [] };
    return { file, notices };
  });
}

/** Internal convenience: read one or more notice files and merge their records. */
export async function loadNoticeFiles(paths: readonly string[], width: number) {
  const loaded = await Promise.all(paths.map(path => readNoticeFile(path, width)));
  const files = loaded.map(item => item.file);
  const notices = loaded.flatMap(item => item.notices);
  return { files, notices: orderNotices(notices) };
}

type VehicleRow = Report["vehicles"][number];

function vehicleRow(report: Report, coach: string): VehicleRow | undefined {
  return report.vehicles.find(row => row.vehicle === coach);
}

function pinsMatch(notice: StopNotice, row: VehicleRow): string {
  if (notice.vehicle !== undefined && notice.vehicle !== row.vehicleNumber) {
    return `vehicle number ${notice.vehicle} does not match issued ${row.vehicleNumber}`;
  }
  if (notice.depart !== undefined && notice.depart !== row.depart) {
    return `departure ${notice.depart} does not match issued ${row.depart}`;
  }
  if (notice.station !== undefined && notice.station !== row.from) {
    return `origin ${notice.station} does not match issued ${row.from}`;
  }
  if (notice.destination !== undefined && notice.destination !== row.destination) {
    return `destination ${notice.destination} does not match issued ${row.destination}`;
  }
  return "";
}

/**
 * Resolve the exact issued trip a notice targets. A trip id is authoritative.
 * A bare physical car number is only enough when it names one issued trip; when
 * the same 车号 runs several routes that day the departure/route pins must pick
 * the exact issuance (otherwise the notice cannot be adjudicated).
 */
function resolveNoticeTarget(notice: StopNotice, report: Report,
  active: Map<string, ActiveStop>, knownIds: Map<string, StopNotice>):
  { coachId?: string; effective: StopNotice; problem?: string } {
  if (notice.coach) {
    if (vehicleRow(report, notice.coach)) return { coachId: notice.coach, effective: notice };
    if (!notice.vehicle) {
      return { effective: notice, problem: `trip ${notice.coach} is not part of the bound issuance` };
    }
  }
  const car = notice.vehicle;
  if (car) {
    const asTrip = vehicleRow(report, car);
    if (asTrip) {
      // The document used the report's `vehicle` vocabulary for the trip id.
      return { coachId: car, effective: { ...notice, coach: car, vehicle: undefined } };
    }
    const sameCar = report.vehicles.filter(row => row.vehicleNumber === car);
    if (sameCar.length === 1) return { coachId: sameCar[0].vehicle, effective: notice };
    if (sameCar.length > 1) {
      const pinned = sameCar.filter(row =>
        (notice.depart === undefined || notice.depart === row.depart) &&
        (notice.station === undefined || notice.station === row.from) &&
        (notice.destination === undefined || notice.destination === row.destination));
      if (pinned.length === 1) return { coachId: pinned[0].vehicle, effective: notice };
      return { effective: notice,
        problem: `vehicle number ${car} is shared by ${sameCar.length} issued trips; pin the exact departure` };
    }
    return { effective: notice, problem: `unknown trip or vehicle number ${car}` };
  }
  if (notice.kind === "withdraw" && notice.reference) {
    const prior = [...active.values()].find(stop => stop.id === notice.reference);
    if (prior) return { coachId: prior.coach, effective: notice };
    const batchStop = knownIds.get(notice.reference);
    if (batchStop?.coach && vehicleRow(report, batchStop.coach)) {
      return { coachId: batchStop.coach, effective: notice };
    }
  }
  return { effective: notice, problem: "notice does not name an issued trip" };
}

export interface Timeline {
  dispositions: NoticeDisposition[];
  stops: ActiveStop[];
  removed: { stop: ActiveStop; by: StopNotice }[];
}

/** Resolve stop/withdraw records in arrival order against the pinned issuance. */
export function resolveTimeline(notices: readonly StopNotice[], report: Report,
  priorStops: readonly ActiveStop[] = []): Timeline {
  const active = new Map<string, ActiveStop>();
  for (const stop of priorStops) active.set(stop.coach, { ...stop });
  const dispositions: NoticeDisposition[] = [];
  const removed: Timeline["removed"] = [];
  const knownIds = new Map<string, StopNotice>();
  for (const notice of notices) knownIds.set(notice.id, notice);

  for (const notice of orderNotices(notices)) {
    const base = { id: notice.id, kind: notice.kind, minute: notice.minute,
      coach: notice.coach ?? "", issuer: notice.issuer, source: notice.source };
    const resolved = resolveNoticeTarget(notice, report, active, knownIds);
    const effective = resolved.effective;
    const coachId = resolved.coachId;
    if (!coachId) {
      dispositions.push({ ...base, state: "rejected",
        detail: `notice ${notice.id} cannot name the exact issuance: ${resolved.problem ?? "unresolved target"}` });
      continue;
    }
    const row = vehicleRow(report, coachId)!;
    const pinProblem = pinsMatch(effective, row);
    if (pinProblem) {
      dispositions.push({ ...base, coach: coachId, state: "rejected", detail: pinProblem });
      continue;
    }
    if (notice.kind === "stop") {
      const existing = active.get(coachId);
      if (existing) {
        dispositions.push({ ...base, coach: coachId, state: "already_active",
          detail: `trip ${coachId} already stopped by notice ${existing.id}` });
        continue;
      }
      const stop: ActiveStop = {
        id: notice.id, minute: notice.minute, archive: notice.archive, coach: coachId,
        issuer: notice.issuer, source: notice.source,
        ...(effective.vehicle !== undefined ? { vehicle: effective.vehicle } : { vehicle: row.vehicleNumber }),
        depart: row.depart, station: row.from, destination: row.destination,
        ...(notice.reason !== undefined ? { reason: notice.reason } : {}),
      };
      active.set(coachId, stop);
      dispositions.push({ ...base, coach: coachId, state: "applied",
        detail: `cancelled issued ${row.vehicleNumber}/${row.vehicle} ${row.from}->${row.destination} at ${row.depart}` });
    } else {
      let stop = active.get(coachId);
      if (!stop && notice.reference) {
        stop = [...active.values()].find(item => item.id === notice.reference);
      }
      if (!stop) {
        dispositions.push({ ...base, coach: coachId, state: "unresolved",
          detail: `withdrawal ${notice.id} has no active stop ${notice.reference ? "(" + notice.reference + ")" : "for " + coachId}` });
        continue;
      }
      active.delete(stop.coach);
      removed.push({ stop, by: notice });
      dispositions.push({ ...base, coach: stop.coach, state: "applied",
        detail: `withdrew stop ${stop.id} for trip ${stop.coach}` });
    }
  }
  return { dispositions, stops: [...active.values()].sort((a, b) => sorted(a.coach, b.coach)), removed };
}

function arrivalFromFloor(parcel: Parcel, target: VehicleRow,
  floor: Map<string, Physical>): { proof?: ArrivalProof; disputed?: ArrivalProof } {
  const physical = floor.get(parcel.ticket);
  const sight = physical?.sights.find(item => item.station === target.destination);
  if (!sight) return {};
  // reconcileFloor stores the tally id in `shift`; the sight's scanned minute is
  // the time the destination station counted the box.
  const proof: ArrivalProof = { station: sight.station, tally: sight.shift, scanned: sight.scanned,
    outlet: sight.outlet, bin: sight.bin, mass: sight.mass,
    massMatches: sight.mass === parcel.mass };
  return proof.massMatches ? { proof } : { disputed: proof };
}

function eventTimesByTicket(events: readonly import("../intake/records.js").Event[]) {
  const map = new Map<string, import("../intake/records.js").Event[]>();
  for (const event of events) {
    const rows = map.get(event.ticket) ?? [];
    rows.push(event);
    map.set(event.ticket, rows);
  }
  return map;
}

export interface BuildReviewInput {
  contract: Contract;
  report: Report;
  /** Checksum of the bound trip-dispatch envelope ("那次签发"). */
  archive: string;
  at: number;
  parcels: readonly Parcel[];
  events: readonly import("../intake/records.js").Event[];
  floor: Map<string, Physical>;
  files: NoticeFileInfo[];
  notices: readonly StopNotice[];
  priorStops?: readonly ActiveStop[];
  receiptAudit?: ReceiptAudit;
}

interface LoadState {
  coach: Coach;
  seedTickets: string[];
  seedMass: number;
  added: Parcel[];
  mass: number;
  bags: number;
}

export function runPlanner(input: BuildReviewInput, targetCoaches: Set<string>, excludedCoaches: Set<string>,
  scope: ScopeTicket[], scopeParcels: Map<string, Parcel>) {
  const end = input.report.end;
  const loads = new Map<string, LoadState>();
  const corridor = (from: string, to: string) => from + "/" + to;
  const runs = [...input.contract.coaches.values()].sort((a, b) =>
    a.depart - b.depart || a.open - b.open || sorted(a.id, b.id));
  for (const coach of runs) {
    if (coach.open > end) continue;
    // A trip whose stop is still in force offers no window at all.
    if (excludedCoaches.has(coach.id)) continue;
    // Trips under stop adjudication (including a withdrawn stop) are re-planned from
    // current credentials: they carry no seed from the old issuance. Every other trip
    // keeps the exact seats its issued archive already assigned.
    const seeded = targetCoaches.has(coach.id) ? [] : input.report.decisions
      .filter(decision => decision.outcome === "load" && decision.vehicle === coach.id);
    const seedTickets = seeded.map(decision => decision.ticket);
    const seedMass = seeded.reduce((sum, decision) => sum + decision.mass, 0);
    loads.set(coach.id, { coach, seedTickets, seedMass, added: [], mass: seedMass, bags: seedTickets.length });
  }
  const byCorridor = new Map<string, LoadState[]>();
  for (const load of loads.values()) {
    const key = corridor(load.coach.from, load.coach.destination);
    const rows = byCorridor.get(key) ?? [];
    rows.push(load);
    byCorridor.set(key, rows);
  }
  const cabinetLimits = new Map<string, { limit: number; occupied: string[] }>();
  for (const [station, rule] of input.contract.stations) {
    cabinetLimits.set(station, { limit: rule.slots, occupied: [] });
  }
  const decisions: PlanDecision[] = [];
  const cabinetSummary = new Map<string, string[]>();
  const queue = scope
    .filter(row => row.classification === "eligible" || row.classification === "void" ||
      row.classification === "arrival_disputed")
    .map(row => scopeParcels.get(row.ticket))
    .filter((parcel): parcel is Parcel => !!parcel)
    .sort((a, b) => a.begun - b.begun || sorted(a.ticket, b.ticket));

  const placeCabinet = (parcel: Parcel, reason: string): PlanDecision => {
    const cabinet = cabinetLimits.get(parcel.station);
    let slot: number | undefined;
    let outcome: PlanDecision["outcome"] = "cabinet";
    let detail = reason;
    if (!cabinet) throw new Error("cannot place parcel at unknown station");
    if (cabinet.occupied.length >= cabinet.limit) {
      outcome = "overflow";
      detail = reason + " and cabinet space exhausted";
    } else {
      cabinet.occupied.push(parcel.ticket);
      slot = cabinet.occupied.length;
    }
    const occupied = cabinetSummary.get(parcel.station) ?? [];
    occupied.push(parcel.ticket);
    cabinetSummary.set(parcel.station, occupied);
    return {
      ticket: parcel.ticket, group: parcel.group, at: parcel.station, destination: parcel.destination,
      mass: parcel.mass, currentStage: parcel.stage, scopeRole: scope.find(row => row.ticket === parcel.ticket)?.role ?? "waitlist",
      outcome, reason: detail, offers: [], cabinetSlot: slot, evidence: parcel.history,
    };
  };

  for (const parcel of queue) {
    const scopeRow = scope.find(row => row.ticket === parcel.ticket)!;
    const core = {
      ticket: parcel.ticket, group: parcel.group, at: parcel.station, destination: parcel.destination,
      mass: parcel.mass, currentStage: parcel.stage, evidence: parcel.history,
      scopeRole: scopeRow.role,
    } satisfies Omit<PlanDecision, "outcome" | "reason" | "offers">;
    if (parcel.stage === "void") {
      decisions.push({ ...core, outcome: "removed", offers: [], reason: "void credential" });
      continue;
    }
    if (parcel.stage !== "ready") {
      decisions.push(placeCabinet(parcel, "awaiting safe handover"));
      continue;
    }
    const checked = input.floor.get(parcel.ticket);
    if (checked && checked.state !== "matches") {
      decisions.push(placeCabinet(parcel, "floor discrepancy: " + checked.state));
      continue;
    }
    const offers: PlanOffer[] = [];
    let chosen: LoadState | undefined;
    for (const load of byCorridor.get(corridor(parcel.station, parcel.destination)) ?? []) {
      const { coach } = load;
      let reason: PlanOffer["reason"];
      if (input.at >= coach.depart) reason = "closed";
      else if (input.at < coach.open) reason = "too_early";
      else if (load.bags >= coach.maxBags) reason = "full";
      else if (load.mass + parcel.mass > coach.limit) reason = "over_mass";
      else reason = "loaded";
      offers.push({ vehicle: coach.id, reason, currentMass: load.mass, currentBags: load.bags });
      if (reason === "loaded" && !chosen) {
        chosen = load;
        load.mass += parcel.mass;
        load.bags += 1;
        load.added.push(parcel);
      }
    }
    if (chosen) {
      decisions.push({ ...core, outcome: "load", reason: "confirmed and space available",
        offers, vehicle: chosen.coach.id, vehicleNumber: chosen.coach.vehicle });
    } else {
      const decision = placeCabinet(parcel, offers.length ? "no available vehicle" : "no eligible route");
      decisions.push({ ...decision, ...core, offers });
    }
  }

  const cabinets = [...cabinetLimits].sort(([a], [b]) => sorted(a, b)).map(([station, rule]) => ({
    station, occupied: cabinetSummary.get(station) ?? [],
    remaining: rule.limit - (cabinetSummary.get(station)?.length ?? 0),
  }));
  return { decisions, loads, cabinets };
}

export function buildStopReview(input: BuildReviewInput): StopReview {
  const timeline = resolveTimeline(input.notices, input.report, input.priorStops ?? []);
  const targetCoaches = new Set<string>([
    ...timeline.stops.map(stop => stop.coach),
    ...timeline.removed.map(item => item.stop.coach),
  ]);
  const eventsByTicket = eventTimesByTicket(input.events);
  const parcelsByTicket = table(input.parcels, parcel => parcel.ticket, "ledger ticket");

  // Scope: every box on an adjudicated issuance plus the waiting (cabinet/overflow)
  // boxes for the same origin station and destination corridor.
  const scope: ScopeTicket[] = [];
  const scopeParcels = new Map<string, Parcel>();
  for (const coachId of [...targetCoaches].sort(sorted)) {
    const row = vehicleRow(input.report, coachId);
    if (!row) continue;
    const archived = input.report.decisions
      .filter(decision => decision.outcome === "load" && decision.vehicle === coachId)
      .map(decision => decision.ticket);
    const waiting = input.report.decisions
      .filter(decision => (decision.outcome === "cabinet" || decision.outcome === "overflow") &&
        decision.at === row.from && decision.destination === row.destination)
      .map(decision => decision.ticket);
    for (const ticket of archived) {
      const parcel = parcelsByTicket.get(ticket);
      if (!parcel) {
        scope.push({ ticket, role: "archived", coach: coachId, classification: "missing",
          detail: "current material no longer identifies this ticket" });
        continue;
      }
      scopeParcels.set(ticket, parcel);
      const { proof, disputed } = arrivalFromFloor(parcel, row, input.floor);
      if (proof) {
        scope.push({ ticket, role: "archived", coach: coachId, classification: "arrived",
          detail: `proven at next station ${row.destination}; kept under actual arrival custody`, arrival: proof });
      } else if (disputed) {
        scope.push({ ticket, role: "archived", coach: coachId, classification: "arrival_disputed",
          detail: `sighted at ${row.destination} with mass mismatch`, arrival: disputed });
      } else if (parcel.stage === "void") {
        scope.push({ ticket, role: "archived", coach: coachId, classification: "void",
          detail: "void credential" });
      } else {
        const physical = input.floor.get(ticket);
        const detail = physical?.state === "matches"
          ? `still at ${parcel.station} with matching tally; re-handle under the new window`
          : physical ? `latest physical state ${physical.state}; re-handle with verification`
            : "no arrival proof; not handed over per current evidence; re-handle under the new window";
        scope.push({ ticket, role: "archived", coach: coachId, classification: "eligible",
          detail, ...(physical ? { floorState: physical.state } : {}) });
      }
    }
    for (const ticket of waiting) {
      if (scope.some(item => item.ticket === ticket)) continue;
      const parcel = parcelsByTicket.get(ticket);
      if (!parcel) continue;
      scopeParcels.set(ticket, parcel);
      const physical = input.floor.get(ticket);
      scope.push({ ticket, role: "waitlist", coach: coachId,
        classification: parcel.stage === "void" ? "void" : "eligible",
        detail: parcel.stage !== "ready" ? "waiting for a valid readiness action"
          : physical && physical.state !== "matches" ? "waiting with floor discrepancy: " + physical.state
            : "waitlisted box reconsidered against real remaining capacity",
        ...(physical ? { floorState: physical.state } : {}) });
    }
  }

  const excludedCoaches = new Set(timeline.stops.map(stop => stop.coach));
  const planned = runPlanner(input, targetCoaches, excludedCoaches, scope, scopeParcels);

  // Attach arrival outcomes and withdrawal rebooking analysis to decisions.
  const decisions: PlanDecision[] = [];
  for (const item of scope) {
    if (item.classification === "arrived") {
      const parcel = scopeParcels.get(item.ticket);
      decisions.push({
        ticket: item.ticket, group: parcel?.group ?? "", at: item.arrival?.station ?? "",
        destination: parcel?.destination ?? "", mass: parcel?.mass ?? 0,
        currentStage: parcel?.stage ?? "manual", scopeRole: item.role, outcome: "arrived",
        reason: item.detail, offers: [], evidence: parcel?.history ?? [], arrived: item.arrival,
      });
    }
  }
  for (const decision of planned.decisions) decisions.push(decision);

  const withdrawals: WithdrawalEffect[] = [];
  for (const removed of timeline.removed) {
    const row = vehicleRow(input.report, removed.stop.coach);
    if (!row) continue;
    const archived = input.report.decisions
      .filter(decision => decision.outcome === "load" && decision.vehicle === removed.stop.coach)
      .map(decision => decision.ticket);
    const arrived: string[] = [];
    const alreadyRebooked: RebookedTicket[] = [];
    const restorable: string[] = [];
    for (const ticket of archived) {
      const scopeItem = scope.find(item => item.ticket === ticket);
      if (scopeItem?.classification === "arrived") { arrived.push(ticket); continue; }
      const parcel = parcelsByTicket.get(ticket);
      const postStopRedirect = (eventsByTicket.get(ticket) ?? []).find(event =>
        event.kind === "redirect" && event.seen > removed.stop.minute);
      const otherReceipt = input.receiptAudit?.activities
        .find(activity => activity.ticket === ticket &&
          activity.receipts.some(receipt => receipt.coach !== removed.stop.coach && receipt.minute > removed.stop.minute))
        ?.receipts.find(receipt => receipt.coach !== removed.stop.coach && receipt.minute > removed.stop.minute);
      const redirectedRoute = !!parcel && parcel.destination !== row.destination;
      if (postStopRedirect || otherReceipt || redirectedRoute) {
        const via: RebookedTicket["via"] = postStopRedirect ? "redirect"
          : otherReceipt ? "driver_receipt" : "route_change";
        alreadyRebooked.push({
          ticket, fromDestination: row.destination,
          toDestination: parcel?.destination ?? row.destination,
          via, evidence: parcel?.last.hash ?? postStopRedirect?.citation.hash ?? "",
          at: postStopRedirect?.seen ?? otherReceipt?.minute ?? removed.by.minute,
        });
      } else {
        restorable.push(ticket);
      }
    }
    withdrawals.push({
      noticeId: removed.by.id, reference: removed.stop.id, coach: removed.stop.coach,
      minute: removed.by.minute, stopNoticeId: removed.stop.id, arrived, alreadyRebooked, restorable,
    });
    // Mark the planner decisions of rebooked tickets.
    for (const rebooked of alreadyRebooked) {
      const decision = decisions.find(item => item.ticket === rebooked.ticket);
      if (decision) decision.rebooked = rebooked;
    }
    for (const ticket of restorable) {
      const decision = decisions.find(item => item.ticket === ticket);
      if (decision && decision.vehicle === removed.stop.coach) decision.restored = true;
    }
  }

  // Vehicle balances: stopped trips keep their archived manifest; adjudicated and
  // untouched trips show seeded archived seats plus this review's added tickets.
  const balances: StopVehicleBalance[] = [];
  for (const coach of [...input.contract.coaches.values()].sort((a, b) =>
    a.depart - b.depart || a.open - b.open || sorted(a.id, b.id))) {
    const row = vehicleRow(input.report, coach.id);
    const archivedTickets = input.report.decisions
      .filter(decision => decision.outcome === "load" && decision.vehicle === coach.id)
      .map(decision => decision.ticket);
    const load = planned.loads.get(coach.id);
    const isStopped = timeline.stops.some(stop => stop.coach === coach.id);
    const wasAdjudicated = targetCoaches.has(coach.id);
    if (isStopped) {
      balances.push({ vehicle: coach.id, vehicleNumber: coach.vehicle, from: coach.from,
        destination: coach.destination, open: coach.open, depart: coach.depart, limit: coach.limit,
        maxBags: coach.maxBags, state: "stopped", archivedTickets, tickets: [], addedTickets: [],
        totalMass: 0, freeBags: coach.maxBags });
    } else if (load) {
      balances.push({ vehicle: coach.id, vehicleNumber: coach.vehicle, from: coach.from,
        destination: coach.destination, open: coach.open, depart: coach.depart, limit: coach.limit,
        maxBags: coach.maxBags, state: wasAdjudicated ? "restored" : "active",
        archivedTickets: load.seedTickets, tickets: [...load.seedTickets, ...load.added.map(p => p.ticket)],
        addedTickets: load.added.map(p => p.ticket), totalMass: load.mass,
        freeBags: coach.maxBags - load.bags });
    } else if (row) {
      balances.push({ vehicle: coach.id, vehicleNumber: coach.vehicle, from: coach.from,
        destination: coach.destination, open: coach.open, depart: coach.depart, limit: coach.limit,
        maxBags: coach.maxBags, state: "active", archivedTickets, tickets: archivedTickets,
        addedTickets: [], totalMass: row.totalMass, freeBags: row.freeBags });
    }
  }

  // Scoped resend list: only tickets whose vehicle document changes versus the
  // issued archive (new assignments, including waitlist promotions). The whole
  // station manifest is never re-sent.
  const archivedVehicle = new Map(input.report.decisions
    .filter(decision => decision.outcome === "load" && decision.vehicle)
    .map(decision => [decision.ticket, decision.vehicle as string]));
  const groupMap = new Map<string, ResendGroup>();
  const resendTickets: string[] = [];
  for (const decision of decisions) {
    if (decision.outcome !== "load" || !decision.vehicle) continue;
    if (archivedVehicle.get(decision.ticket) === decision.vehicle) continue;
    resendTickets.push(decision.ticket);
    const coach = input.contract.coaches.get(decision.vehicle)!;
    const group = groupMap.get(coach.id) ?? {
      vehicle: coach.id, vehicleNumber: coach.vehicle, from: coach.from, destination: coach.destination,
      open: coach.open, depart: coach.depart, tickets: [] as string[] };
    group.tickets.push(decision.ticket);
    groupMap.set(coach.id, group);
  }
  const groups = [...groupMap.values()].sort((a, b) => sorted(a.vehicle, b.vehicle));

  const targetSet = targetCoaches;
  const untouched = input.report.vehicles
    .filter(row => !targetSet.has(row.vehicle))
    .sort((a, b) => sorted(a.vehicle, b.vehicle))
    .map(row => {
      const receipts = input.receiptAudit?.vehicles.find(group => group.vehicle === row.vehicle);
      return {
        vehicle: row.vehicle, vehicleNumber: row.vehicleNumber, from: row.from, destination: row.destination,
        depart: row.depart, archivedTickets: row.tickets,
        ...(receipts ? { receipts: { accepted: receipts.accepted, unresolved: receipts.unresolved } } : {}),
      };
    });

  const faultCount = input.files.reduce((sum, file) => sum + file.faults.length, 0);
  const recordCount = input.notices.length;
  let status: StopReview["status"] = "idle";
  if (recordCount === 0 && faultCount > 0) status = "incomplete";
  else if (timeline.stops.length > 0) status = "applied";
  else if (withdrawals.length > 0) status = "withdrawn";
  else if (timeline.dispositions.some(d => d.state === "rejected" || d.state === "unresolved")) status = "idle";

  return {
    schema: STOP_REVIEW_SCHEMA,
    exercise: input.report.exercise,
    archive: input.archive,
    archiveCutoff: input.report.cutoff,
    archiveEnd: input.report.end,
    at: input.at,
    settings: input.report.settings,
    noticeFiles: input.files,
    dispositions: timeline.dispositions,
    stops: timeline.stops,
    withdrawals,
    scope: [...scope].sort((a, b) => sorted(a.ticket, b.ticket)),
    decisions: decisions.sort((a, b) => sorted(a.ticket, b.ticket)),
    vehicles: balances,
    cabinets: planned.cabinets,
    resend: { tickets: resendTickets.sort(sorted), groups },
    untouched,
    ...(input.receiptAudit ? { receiptTotals: input.receiptAudit.totals } : {}),
    status,
    summary: {
      noticeRecords: recordCount,
      noticeFaults: faultCount,
      stoppedTrips: timeline.stops.length,
      arrived: scope.filter(item => item.classification === "arrived").length,
      rehandled: scope.filter(item => item.classification === "eligible").length,
      reassigned: decisions.filter(decision => decision.outcome === "load" &&
        archivedVehicle.get(decision.ticket) !== decision.vehicle).length,
      waiting: decisions.filter(decision => decision.outcome === "cabinet" || decision.outcome === "overflow").length,
      alreadyRebooked: withdrawals.reduce((sum, item) => sum + item.alreadyRebooked.length, 0),
      restored: withdrawals.reduce((sum, item) => sum + item.restorable.length, 0),
    },
  };
}

export interface HandleStopOptions {
  rules: string;
  source: string;
  report: string;
  notice: string | readonly string[];
  width?: number;
  sweep?: string;
  receipts?: string;
  at?: number;
  prior?: string;
  output?: string;
}

export async function handleStopFiles(options: HandleStopOptions): Promise<{ checksum: string; review: StopReview }> {
  const width = options.width ?? 65536;
  const noticePaths = Array.isArray(options.notice) ? [...options.notice] : [options.notice];
  const [rulesRaw, envelope, sources, noticeLoad, sweepRaw, receiptsRaw, priorEnvelope] = await Promise.all([
    readJSON(options.rules),
    readReport(options.report),
    readIntake(options.source, width),
    loadNoticeFiles(noticePaths, width),
    options.sweep ? readJSON(options.sweep) : Promise.resolve(undefined),
    options.receipts ? readJSON(options.receipts) : Promise.resolve(undefined),
    options.prior ? readStopReview(options.prior) : Promise.resolve(undefined),
  ]);
  const contract = readContract(rulesRaw);
  if (signature(publicSettings(contract)) !== envelope.report.settings) {
    throw new Error("dispatch settings changed");
  }
  if (noticeLoad.notices.some(notice => notice.archive !== envelope.checksum)) {
    throw new Error("stop notice belongs to another dispatch");
  }
  const at = options.at === undefined ? envelope.report.cutoff : quantity(options.at, "stop processing minute");
  if (at > 1_000_000) throw new Error("stop processing minute outside bounds");
  const streams = sources.slice().sort((a, b) => sorted(a.label, b.label));
  const arrivals = material(contract, streams, at);
  const state = ledger(arrivals.events);
  const sweeps = sweepRaw === undefined ? [] : readSweeps(sweepRaw, contract);
  const { known } = reconcileFloor(sweeps, state.parcels, at);
  let receiptAudit: ReceiptAudit | undefined;
  if (receiptsRaw !== undefined) {
    receiptAudit = auditHandover(envelope.report, receiptsRaw);
    if (receiptAudit.handover.archive !== envelope.checksum) {
      throw new Error("driver receipts belong to another dispatch");
    }
  }
  if (priorEnvelope && priorEnvelope.review.archive !== envelope.checksum) {
    throw new Error("prior stop review belongs to another dispatch");
  }
  const review = buildStopReview({
    contract,
    report: envelope.report,
    archive: envelope.checksum,
    at,
    parcels: state.parcels,
    events: arrivals.events,
    floor: known,
    files: noticeLoad.files,
    notices: noticeLoad.notices,
    priorStops: priorEnvelope?.review.stops ?? [],
    ...(receiptAudit ? { receiptAudit } : {}),
  });
  const result = { checksum: signature(review), review };
  if (options.output) await writeOnce(options.output, result);
  return result;
}

const REVIEW_KEYS = ["schema", "exercise", "archive", "archiveCutoff", "archiveEnd", "at", "settings",
  "noticeFiles", "dispositions", "stops", "withdrawals", "scope", "decisions", "vehicles", "cabinets",
  "resend", "untouched", "receiptTotals", "status", "summary"];

export async function readStopReview(path: string): Promise<{ checksum: string; review: StopReview }> {
  const found = instructions(await readJSON(path, 64 * 1024 * 1024), ["checksum", "review"], "stop review envelope");
  const checksum = shaText(found.checksum, "envelope checksum");
  if (checksum !== signature(found.review)) throw new Error("stop review envelope checksum mismatch");
  const review = instructions(found.review, REVIEW_KEYS, "stop review");
  if (review.schema !== STOP_REVIEW_SCHEMA) throw new Error("unknown stop review schema");
  return { checksum, review: review as unknown as StopReview };
}

/** CLI adapter: accepts the string|string[] values produced by parseArgs. */
export async function runStopCli(values: Record<string, string | string[] | undefined>) {
  const one = (key: string): string => {
    const value = values[key];
    if (Array.isArray(value)) throw new Error("repeated option --" + key);
    if (!value) throw new Error("missing --" + key);
    return value;
  };
  const rawNotices = values.notice === undefined ? []
    : Array.isArray(values.notice) ? values.notice : [values.notice];
  const notices = rawNotices.flatMap(value => value.split(",").map(part => part.trim()).filter(Boolean));
  if (!notices.length) throw new Error("missing --notice");
  return handleStopFiles({
    rules: one("rules"),
    source: one("sources"),
    report: one("report"),
    notice: notices,
    ...(values.width !== undefined ? { width: Number(values.width) } : {}),
    ...(values.sweep !== undefined ? { sweep: one("sweep") } : {}),
    ...(values.receipts !== undefined ? { receipts: one("receipts") } : {}),
    ...(values.at !== undefined ? { at: Number(Array.isArray(values.at) ? values.at[0] : values.at) } : {}),
    ...(values.prior !== undefined ? { prior: one("prior") } : {}),
    ...(values.output !== undefined ? { output: one("output") } : {}),
  });
}

// Convenience aliases for callers that prefer the domain verb names.
export const handleStop = handleStopFiles;
export const processStop = handleStopFiles;
export const reviewStop = handleStopFiles;
export const runStop = runStopCli;
export async function stop(options: HandleStopOptions) {
  return handleStopFiles(options);
}

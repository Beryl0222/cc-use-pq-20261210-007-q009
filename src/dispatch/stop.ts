import { readJSON, readIntake, regular, writeOnce } from "../intake/files.js";
import { Decoder, MARK, type Citation, type Frame } from "../intake/frame.js";
import { ledger, type Parcel } from "../custody/ledger.js";
import { material } from "../custody/reconcile.js";
import { readContract, type Coach, type Contract } from "../custody/schedule.js";
import {
  identifier, instructions, list, quantity, shaText, signature, sorted, table,
} from "../custody/shape.js";
import { readReport, type Report } from "./archive.js";
import { auditSignoffs, readHandover, type Activity, type Finding, type Handover } from "./signoff.js";
import { readSweeps, reconcileFloor, type Physical } from "./sweep.js";
import { dispatch, type Decision, type Offer } from "./manifest.js";
import { handover, summarizeTasks, type Assistance } from "./instructions.js";

export const NOTICE_SCHEMA = "trip-stop/1";
export const REVIEW_SCHEMA = "trip-stop-review/1";

/** Synonymous incoming document versions accepted from independent channels. */
const NOTICE_SCHEMA_ALIASES = new Set([
  NOTICE_SCHEMA, "trip-cancel/1", "trip-notice/1", "trip-halt/1",
]);

function canonicalKind(value: unknown): NoticeKind {
  if (value === "cancel" || value === "stop" || value === "halt" || value === "suspend") return "cancel";
  if (value === "withdraw" || value === "revoke" || value === "restore" || value === "resume") {
    return "withdraw";
  }
  throw new Error("stop notice kind must be cancel or withdraw");
}

export type NoticeKind = "cancel" | "withdraw";

export interface StopNotice {
  id: string;
  kind: NoticeKind;
  /** Service day label; the cancellation binds to one day's issuance only. */
  day?: string;
  /** Exact coach number (vehicle id) of the stopped trip. */
  coach: string;
  /** Departure minute that pins the exact issuance when a coach runs more than once. */
  depart?: number;
  /** Checksum of the issued dispatch archive that signed this exact trip. */
  archive?: string;
  minute: number;
  outlet?: string;
  note?: string;
}

export interface NoticeIssue {
  begin: number;
  end: number;
  code: string;
}

export interface ParsedNotices {
  notices: StopNotice[];
  issues: NoticeIssue[];
  complete: boolean;
  framed: boolean;
}

export type StopClass =
  | "arrived"
  | "already_rebooked"
  | "rebooked"
  | "kept_rebooked"
  | "restored"
  | "standby"
  | "cabinet"
  | "overflow";

export interface StopCustody {
  station: string;
  state: string;
  basis: "independent_sweep" | "driver_receipt";
}

export interface StopSignoff {
  state: Finding;
  coach: string | null;
  minute: number | null;
}

export interface StopDisposition {
  ticket: string;
  group: string;
  at: string;
  destination: string;
  mass: number;
  currentStage: Parcel["stage"];
  target: string;
  class: StopClass;
  outcome: Decision["outcome"];
  reason: string;
  offers: Offer[];
  vehicle: string | null;
  cabinetSlot: number | null;
  queuePosition: number | null;
  evidence: Citation[];
  custody: StopCustody | null;
  signoff: StopSignoff | null;
  notices: string[];
}

export interface StopVehicleSummary {
  vehicle: string;
  from: string;
  destination: string;
  open: number;
  depart: number;
  limit: number;
  maxBags: number;
  status: "active" | "cancelled" | "restored";
  baselineTickets: string[];
  tickets: string[];
  addedTickets: string[];
  removedTickets: string[];
  totalMass: number;
  freeBags: number;
}

export interface StopCabinetSummary {
  station: string;
  occupied: string[];
  overflow: string[];
  remaining: number;
}

export interface StopStepCounts {
  arrived: number;
  rebooked: number;
  restored: number;
  keptRebooked: number;
  standby: number;
  cabinet: number;
  overflow: number;
}

export interface StopStep {
  seq: number;
  noticeId: string;
  kind: NoticeKind;
  target: string;
  minute: number;
  counts: StopStepCounts;
}

export interface StopTargetSummary {
  key: string;
  noticeId: string;
  kind: NoticeKind;
  day?: string;
  coach: string;
  depart: number;
  archive: string;
  status: "cancelled" | "restored";
  tickets: string[];
}

export interface StopReview {
  schema: typeof REVIEW_SCHEMA;
  exercise: string;
  cutoff: number;
  end: number;
  archive: string;
  notices: StopNotice[];
  targets: StopTargetSummary[];
  scopeTickets: string[];
  steps: StopStep[];
  dispositions: StopDisposition[];
  vehicles: StopVehicleSummary[];
  cabinets: StopCabinetSummary[];
  waitlist: string[];
  handover: { tasks: Assistance[]; desks: { station: string; count: number; top: number }[] };
  totals: StopStepCounts & { affected: number };
}

export interface StopEnvelope {
  checksum: string;
  review: StopReview;
}

export interface RearrangeInput {
  contract: Contract;
  report: Report;
  checksum: string;
  notices: readonly StopNotice[];
  cutoff: number;
  end: number;
  parcels?: readonly Parcel[];
  floor?: Map<string, Physical>;
  handover?: Handover;
  prior?: StopEnvelope | null;
}

export interface StopPaths {
  rules: string;
  report: string;
  notice: string;
  cutoff: number;
  end: number;
  sources?: string;
  width?: number;
  sweep?: string;
  receipts?: string;
  prior?: string;
  output?: string;
}

function readNotice(value: unknown): StopNotice {
  const row = instructions(value, ["id", "kind", "day", "coach", "depart", "archive", "minute", "outlet", "note"],
    "stop notice");
  const kind = canonicalKind(row.kind);
  const minute = quantity(row.minute, "stop notice minute");
  const notice: StopNotice = {
    id: identifier(row.id, "stop notice id"),
    kind,
    coach: identifier(row.coach, "stop target coach"),
    minute,
  };
  if (row.day !== undefined) notice.day = identifier(row.day, "stop service day");
  if (row.depart !== undefined) notice.depart = quantity(row.depart, "stop target departure", 1);
  if (row.archive !== undefined) notice.archive = shaText(row.archive, "stop target archive");
  if (row.outlet !== undefined) notice.outlet = identifier(row.outlet, "stop notice outlet");
  if (row.note !== undefined) {
    if (typeof row.note !== "string" || !row.note.trim() || Buffer.byteLength(row.note) > 480 ||
      row.note.includes("\0")) throw new Error("invalid stop notice note");
    notice.note = row.note.normalize("NFC");
  }
  return notice;
}

export function readStopDocument(raw: unknown): StopNotice[] {
  const row = instructions(raw, ["schema", "notices"], "stop notice file");
  if (typeof row.schema !== "string" || !NOTICE_SCHEMA_ALIASES.has(row.schema)) {
    throw new Error("unknown stop notice version");
  }
  const notices = list(row.notices, "stop notices", 1, 500, readNotice);
  table(notices, item => item.id, "stop notice id");
  return notices;
}

/**
 * The independent notice channel may be a plain `trip-stop/1` JSON document or a
 * stream of the same length-prefixed frames used by the hand books. A trailing
 * half frame (pause / truncated write) is reported as an issue and makes the
 * batch non-adjudicable: callers must not apply a partial cancellation.
 */
export function parseNoticeBytes(bytes: Buffer): ParsedNotices {
  if (bytes.length > 16 * 1024 * 1024) throw new Error("stop notice file exceeds bound");
  if (bytes.length > 0 && bytes[0] === MARK) {
    const frames: Frame[] = [];
    const decoder = new Decoder("StopNotice", frame => frames.push(frame));
    decoder.push(bytes);
    decoder.finish();
    const issues: NoticeIssue[] = [];
    const notices: StopNotice[] = [];
    for (const frame of frames) {
      if (!frame.ok) {
        issues.push({ begin: frame.begin, end: frame.end, code: frame.code });
        continue;
      }
      const data = frame.data as { schema?: unknown } | null;
      if (data && typeof data === "object" && typeof data.schema === "string" &&
        NOTICE_SCHEMA_ALIASES.has(data.schema)) {
        notices.push(...readStopDocument(data));
      } else {
        notices.push(readNotice(frame.data));
      }
    }
    table(notices, item => item.id, "stop notice id");
    return { notices, issues, complete: issues.length === 0, framed: true };
  }
  const text = new TextDecoder("utf8", { fatal: true, ignoreBOM: true }).decode(bytes);
  return { notices: readStopDocument(JSON.parse(text) as unknown), issues: [], complete: true, framed: false };
}

export async function readStopNoticeFile(path: string): Promise<ParsedNotices> {
  return regular(path, 16 * 1024 * 1024, async (handle, size) => {
    const buffer = Buffer.alloc(size);
    for (let offset = 0; offset < size;) {
      const block = await handle.read(buffer, offset, size - offset, offset);
      if (!block.bytesRead) throw new Error("stop notice ended prematurely");
      offset += block.bytesRead;
    }
    return parseNoticeBytes(buffer);
  });
}

export async function readStopResult(path: string): Promise<StopEnvelope> {
  const found = instructions(await readJSON(path, 64 * 1024 * 1024), ["checksum", "review"], "stop result envelope");
  const checksum = shaText(found.checksum, "stop result checksum");
  if (checksum !== signature(found.review)) throw new Error("stop result checksum mismatch");
  const review = instructions(found.review, [
    "schema", "exercise", "cutoff", "end", "archive", "notices", "targets", "scopeTickets",
    "steps", "dispositions", "vehicles", "cabinets", "waitlist", "handover", "totals",
  ], "stop review");
  if (review.schema !== REVIEW_SCHEMA) throw new Error("unknown stop review schema");
  return { checksum, review: review as unknown as StopReview };
}

interface LoadState {
  coach: Coach;
  mass: number;
  bags: number;
  tickets: string[];
}

interface CabinetBook {
  occupied: Map<string, string[]>;
  outside: Map<string, string[]>;
  placed: Map<string, { station: string; slot: number }>;
  slots: Map<string, number>;
}

function newCabinets(contract: Contract, seed?: readonly StopCabinetSummary[]): CabinetBook {
  const book: CabinetBook = { occupied: new Map(), outside: new Map(), placed: new Map(), slots: new Map() };
  for (const [station, rule] of contract.stations) {
    book.slots.set(station, rule.slots);
    const row = seed?.find(item => item.station === station);
    book.occupied.set(station, row ? [...row.occupied] : []);
    book.outside.set(station, row ? [...row.overflow] : []);
    for (const ticket of book.occupied.get(station)!) {
      const slot = book.occupied.get(station)!.indexOf(ticket) + 1;
      book.placed.set(ticket, { station, slot });
    }
  }
  return book;
}

function placeCabinet(book: CabinetBook, ticket: string, station: string): { outcome: "cabinet" | "overflow"; slot: number | null } {
  const slots = book.slots.get(station);
  if (slots === undefined) throw new Error("cannot place parcel at unknown station " + station);
  const occupied = book.occupied.get(station)!;
  if (occupied.length >= slots) {
    const outside = book.outside.get(station)!;
    if (!outside.includes(ticket)) outside.push(ticket);
    return { outcome: "overflow", slot: null };
  }
  occupied.push(ticket);
  const slot = occupied.length;
  book.placed.set(ticket, { station, slot });
  return { outcome: "cabinet", slot };
}

function releaseCabinet(book: CabinetBook, ticket: string) {
  const position = book.placed.get(ticket);
  if (!position) return;
  const occupied = book.occupied.get(position.station)!;
  const index = occupied.indexOf(ticket);
  if (index >= 0) occupied.splice(index, 1);
  book.placed.delete(ticket);
}

function cabinetSummary(book: CabinetBook): StopCabinetSummary[] {
  return [...book.slots.keys()].sort(sorted).map(station => ({
    station,
    occupied: [...book.occupied.get(station)!],
    overflow: [...book.outside.get(station)!],
    remaining: book.slots.get(station)! - book.occupied.get(station)!.length,
  }));
}

function runOrder(a: Coach, b: Coach) {
  return a.depart - b.depart || a.open - b.open || sorted(a.id, b.id);
}

interface WorkTicket {
  ticket: string;
  order: number;
  group: string;
  mass: number;
  station: string;
  destination: string;
  stage: Parcel["stage"];
  evidence: Citation[];
  parcel?: Parcel;
  issued?: Decision;
}

interface BoardTicket extends WorkTicket {
  targetKey: string;
  status: StopClass;
  outcome: Decision["outcome"];
  reason: string;
  offers: Offer[];
  vehicle: string | null;
  cabinetSlot: number | null;
  queuePosition: number | null;
  custody: StopCustody | null;
  signoff: StopSignoff | null;
  noticeIds: string[];
  moved: boolean;
}

interface TargetBoard {
  key: string;
  coach: Coach;
  row: Report["vehicles"][number];
  noticeIds: string[];
  lastNoticeId: string;
  status: "cancelled" | "restored";
  order: string[];
  tickets: Map<string, BoardTicket>;
}

function parcelFromDecision(decision: Decision): Parcel {
  return {
    ticket: decision.ticket, mass: decision.mass, group: decision.group,
    station: decision.at, destination: decision.destination,
    begun: 0, changed: 0, witnessed: 0, stage: decision.currentStage,
    last: decision.evidence.at(-1)!, lastOutlet: "", history: decision.evidence,
  };
}

function balanceOffer(state: LoadState, parcel: WorkTicket, cutoff: number, coach: Coach): Offer {
  let reason: Offer["reason"];
  if (cutoff >= coach.depart) reason = "closed";
  else if (cutoff < coach.open) reason = "too_early";
  else if (state.bags >= coach.maxBags) reason = "full";
  else if (state.mass + parcel.mass > coach.limit) reason = "over_mass";
  else reason = "loaded";
  return { vehicle: coach.id, reason, currentMass: state.mass, currentBags: state.bags };
}

function addLoad(state: LoadState, ticket: string, mass: number) {
  state.tickets.push(ticket);
  state.bags += 1;
  state.mass += mass;
}

function removeLoad(state: LoadState, ticket: string, mass: number) {
  const index = state.tickets.indexOf(ticket);
  if (index < 0) return;
  state.tickets.splice(index, 1);
  state.bags -= 1;
  state.mass -= mass;
}

function countFor(board: TargetBoard): StopStepCounts {
  const counts: StopStepCounts = {
    arrived: 0, rebooked: 0, restored: 0, keptRebooked: 0, standby: 0, cabinet: 0, overflow: 0,
  };
  for (const ticket of board.tickets.values()) {
    if (ticket.status === "arrived") counts.arrived++;
    else if (ticket.status === "rebooked") counts.rebooked++;
    else if (ticket.status === "restored") counts.restored++;
    else if (ticket.status === "kept_rebooked" || ticket.status === "already_rebooked") counts.keptRebooked++;
    else if (ticket.status === "standby") counts.standby++;
    else if (ticket.status === "cabinet") counts.cabinet++;
    else if (ticket.status === "overflow") counts.overflow++;
  }
  return counts;
}

export function rearrange(input: RearrangeInput): StopReview {
  const { contract, report, checksum, notices, cutoff, end } = input;
  quantity(cutoff, "stop cutoff");
  quantity(end, "stop horizon", cutoff);
  if (notices.length === 0) throw new Error("stop notice carries no records");

  const parcels = input.parcels ? table(input.parcels, item => item.ticket, "ledger ticket") : new Map<string, Parcel>();
  const decisions = table(report.decisions, row => row.ticket, "issued ticket");
  const audit = input.handover ? new Map(auditSignoffs(report, input.handover).map(row => [row.ticket, row]))
    : new Map<string, Activity>();
  const floor = input.floor ?? new Map<string, Physical>();

  // Replacement capacity starts from the exact issued plan (or from the final
  // balances of a prior stop result when a withdrawal is chained). Sibling
  // shifts keep their committed bags, so every offer reports real remaining
  // balance rather than a stale zero.
  const seedVehicles = input.prior ? input.prior.review.vehicles : report.vehicles;
  const seedRows = table(seedVehicles as readonly { vehicle: string; totalMass: number; tickets: string[] }[],
    row => row.vehicle, "seed vehicle");
  const garage = new Map<string, LoadState>();
  for (const coach of [...contract.coaches.values()].sort(runOrder)) {
    if (coach.open > end) continue;
    const row = seedRows.get(coach.id);
    garage.set(coach.id, {
      coach,
      mass: row?.totalMass ?? 0,
      bags: row ? row.tickets.length : 0,
      tickets: row ? [...row.tickets] : [],
    });
  }
  const cabinets = newCabinets(contract, input.prior?.review.cabinets ?? report.cabinets);

  const boards = new Map<string, TargetBoard>();
  const boardByNotice = new Map<string, TargetBoard>();

  for (const notice of notices) {
    if (notice.archive && notice.archive !== checksum) {
      throw new Error(`stop notice ${notice.id} is bound to another dispatch archive`);
    }
    const matches = report.vehicles.filter(row => row.vehicle === notice.coach &&
      (notice.depart === undefined || row.depart === notice.depart));
    if (!matches.length) {
      throw new Error(`stop target ${notice.coach}${notice.depart === undefined ? "" : "@" + notice.depart} is absent from the issued dispatch ${checksum.slice(0, 12)}`);
    }
    if (matches.length > 1) throw new Error("stop target matches several issuances; provide the exact departure minute");
    const row = matches[0];
    const coach = contract.coaches.get(row.vehicle);
    if (!coach) throw new Error("stop target coach " + row.vehicle + " is missing from rules");
    const key = row.vehicle + "@" + row.depart;
    let board = boards.get(key);
    if (!board) {
      const order = row.tickets.slice();
      const tickets = new Map<string, BoardTicket>();
      order.forEach((ticket, index) => {
        const issued = decisions.get(ticket);
        const parcel = parcels.get(ticket) ?? (issued ? parcelFromDecision(issued) : undefined);
        if (!issued && !parcel) throw new Error("stop target ticket " + ticket + " missing from issued report");
        const source = parcel ?? parcelFromDecision(issued!);
        tickets.set(ticket, {
          ticket, order: index + 1, group: source.group, mass: source.mass,
          station: source.station, destination: source.destination, stage: source.stage,
          evidence: source.history, parcel: parcels.get(ticket), issued,
          targetKey: key, status: "cabinet", outcome: "cabinet", reason: "not yet processed",
          offers: [], vehicle: null, cabinetSlot: null, queuePosition: null,
          custody: null, signoff: null, noticeIds: [], moved: false,
        });
      });
      board = { key, coach, row, noticeIds: [], lastNoticeId: notice.id,
        status: notice.kind === "cancel" ? "cancelled" : "restored", order, tickets };
      boards.set(key, board);
    }
    board.noticeIds.push(notice.id);
    board.lastNoticeId = notice.id;
    boardByNotice.set(notice.id, board);
  }

  if (input.prior && input.prior.review.archive !== checksum) {
    throw new Error("prior stop result belongs to another dispatch");
  }

  // Pre-existing moves recorded by an earlier stop result or by newer desk
  // credentials are fixed before replaying the new notices.
  const currentPlan = input.parcels
    ? dispatch(contract, [...parcels.values()], cutoff, end, floor)
    : null;
  for (const board of boards.values()) {
    for (const ticket of board.order) {
      const bt = board.tickets.get(ticket)!;
      const priorDisposition = input.prior?.review.dispositions.find(row => row.ticket === ticket);
      if (priorDisposition?.vehicle && priorDisposition.outcome === "load") {
        // Balances were already seeded from the prior review's vehicle rows; only
        // the per-ticket disposition has to remember that it was rebooked.
        bt.moved = true;
        bt.status = "already_rebooked";
        bt.outcome = "load";
        bt.vehicle = priorDisposition.vehicle;
        bt.cabinetSlot = null;
        bt.reason = `already rebooked before this batch (stop result ${input.prior!.checksum.slice(0, 8)})`;
        bt.evidence = priorDisposition.evidence.length ? priorDisposition.evidence : bt.evidence;
        bt.signoff = priorDisposition.signoff;
        continue;
      }
      if (priorDisposition && (priorDisposition.class === "cabinet" || priorDisposition.class === "overflow" ||
        priorDisposition.class === "standby")) {
        bt.status = priorDisposition.class === "standby" ? "standby" : priorDisposition.class;
        bt.outcome = priorDisposition.outcome;
        bt.reason = priorDisposition.reason;
        bt.offers = priorDisposition.offers;
        bt.cabinetSlot = priorDisposition.cabinetSlot;
        bt.queuePosition = priorDisposition.queuePosition;
        if (priorDisposition.cabinetSlot !== null) {
          const placed = cabinets.placed.get(ticket);
          if (!placed) placeCabinet(cabinets, ticket, bt.station);
        }
        continue;
      }
      const live = bt.parcel;
      const issuedLast = bt.issued?.evidence.at(-1)?.hash;
      const nowDecision = currentPlan?.decisions.find(row => row.ticket === ticket);
      if (live && issuedLast && live.last.hash !== issuedLast && nowDecision?.outcome === "load" &&
        nowDecision.vehicle && nowDecision.vehicle !== board.coach.id) {
        seedExternalMove(bt, board, garage, nowDecision.vehicle,
          "new desk credentials already redirected and reconfirmed this ticket", live.history, null);
      }
    }
  }

  const cancelledIds = () => new Set([...boards.values()].filter(board => board.status === "cancelled")
    .map(board => board.coach.id));

  const applyCancel = (board: TargetBoard, notice: StopNotice) => {
    board.status = "cancelled";
    const cancelled = cancelledIds();
    let queueRank = 0;
    for (const ticket of board.order) {
      const bt = board.tickets.get(ticket)!;
      bt.noticeIds.push(notice.id);
      if (bt.moved || bt.status === "arrived") continue;
      resolveCancelTicket(bt, board, { contract, cutoff, reportCutoff: report.cutoff, end, floor, audit,
        garage, cabinets, cancelled, nextQueueRank: () => ++queueRank });
    }
  };

  const applyWithdraw = (board: TargetBoard, notice: StopNotice) => {
    board.status = "restored";
    for (const ticket of board.order) {
      const bt = board.tickets.get(ticket)!;
      bt.noticeIds.push(notice.id);
      if (bt.status === "arrived") continue;
      if (bt.moved) {
        bt.status = "kept_rebooked";
        bt.outcome = "load";
        continue;
      }
      restoreTicket(bt, board, { contract, cutoff, floor, cabinets, garage });
    }
  };

  const steps: StopStep[] = [];
  notices.forEach((notice, index) => {
    const board = boardByNotice.get(notice.id)!;
    if (notice.kind === "cancel") applyCancel(board, notice);
    else applyWithdraw(board, notice);
    steps.push({ seq: index + 1, noticeId: notice.id, kind: notice.kind, target: board.key,
      minute: notice.minute, counts: countFor(board) });
  });

  // Final dispositions in deterministic target/scope order.
  const targets: StopTargetSummary[] = [];
  const dispositions: StopDisposition[] = [];
  const scopeTickets: string[] = [];
  for (const board of boards.values()) {
    const lastNotice = notices.find(item => item.id === board.lastNoticeId)!;
    targets.push({
      key: board.key, noticeId: board.lastNoticeId, kind: lastNotice.kind,
      ...(lastNotice.day ? { day: lastNotice.day } : {}),
      coach: board.coach.id, depart: board.coach.depart, archive: checksum,
      status: board.status, tickets: board.order,
    });
    for (const ticket of board.order) {
      scopeTickets.push(ticket);
      const bt = board.tickets.get(ticket)!;
      dispositions.push(toDisposition(bt, board));
    }
  }

  const vehicles: StopVehicleSummary[] = [...garage.values()].map((state): StopVehicleSummary => {
    const board = [...boards.values()].find(item => item.coach.id === state.coach.id);
    const baseline = report.vehicles.find(row => row.vehicle === state.coach.id)?.tickets ?? [];
    const baselineSet = new Set(baseline);
    return {
      vehicle: state.coach.id, from: state.coach.from, destination: state.coach.destination,
      open: state.coach.open, depart: state.coach.depart, limit: state.coach.limit, maxBags: state.coach.maxBags,
      status: board ? board.status : "active",
      baselineTickets: [...baseline],
      tickets: [...state.tickets],
      addedTickets: state.tickets.filter(ticket => !baselineSet.has(ticket)),
      removedTickets: baseline.filter(ticket => !state.tickets.includes(ticket)),
      totalMass: state.mass, freeBags: state.coach.maxBags - state.bags,
    };
  }).sort((a, b) => sorted(a.vehicle, b.vehicle));

  const cabinetRows = cabinetSummary(cabinets);
  const waitlist = dispositions.filter(row => row.class === "standby").map(row => row.ticket);

  const decisionRows: Decision[] = dispositions.map(row => ({
    ticket: row.ticket, group: row.group, at: row.at, destination: row.destination, mass: row.mass,
    currentStage: row.currentStage,
    outcome: row.class === "arrived" ? "removed" : row.outcome,
    reason: row.reason, offers: row.offers,
    ...(row.vehicle ? { vehicle: row.vehicle } : {}),
    ...(row.cabinetSlot !== null ? { cabinetSlot: row.cabinetSlot } : {}),
    evidence: row.evidence,
  }));
  const baseHandover = handover(decisionRows, floor);
  const extraTasks: Assistance[] = [];
  for (const row of dispositions) {
    const target = boards.get(row.target);
    if (row.signoff?.state === "accepted" && row.signoff.coach === target?.coach.id) {
      extraTasks.push({
        ticket: row.ticket, action: "recover_from_trip", station: row.at,
        note: `driver receipt at minute ${row.signoff.minute} signed ${row.ticket} onto the cancelled ${row.target}; recover the physical bag and reconfirm before loading the new window`,
        urgency: 25, derivedFrom: [row.target],
      });
    }
  }
  const handoverResult = summarizeTasks([...baseHandover.tasks, ...extraTasks]);

  const totals: StopStepCounts & { affected: number } = {
    affected: scopeTickets.length,
    arrived: dispositions.filter(r => r.class === "arrived").length,
    rebooked: dispositions.filter(r => r.class === "rebooked").length,
    restored: dispositions.filter(r => r.class === "restored").length,
    keptRebooked: dispositions.filter(r => r.class === "kept_rebooked" || r.class === "already_rebooked").length,
    standby: waitlist.length,
    cabinet: dispositions.filter(r => r.class === "cabinet").length,
    overflow: dispositions.filter(r => r.class === "overflow").length,
  };

  return {
    schema: REVIEW_SCHEMA, exercise: report.exercise, cutoff, end, archive: checksum,
    notices: [...notices], targets, scopeTickets, steps, dispositions, vehicles, cabinets: cabinetRows,
    waitlist, handover: handoverResult, totals,
  };
}

function seedExternalMove(bt: BoardTicket, board: TargetBoard, garage: Map<string, LoadState>,
  vehicle: string, reason: string, evidence: Citation[], signoff: StopSignoff | null) {
  const targetState = garage.get(board.coach.id);
  if (targetState) removeLoad(targetState, bt.ticket, bt.mass);
  const next = garage.get(vehicle);
  if (next) addLoad(next, bt.ticket, bt.mass);
  bt.moved = true;
  bt.status = "already_rebooked";
  bt.outcome = "load";
  bt.vehicle = vehicle;
  bt.cabinetSlot = null;
  bt.reason = reason;
  bt.evidence = evidence.length ? evidence : bt.evidence;
  bt.signoff = signoff;
}

interface CancelContext {
  contract: Contract;
  cutoff: number;
  reportCutoff: number;
  end: number;
  floor: Map<string, Physical>;
  audit: Map<string, Activity>;
  garage: Map<string, LoadState>;
  cabinets: CabinetBook;
  cancelled: Set<string>;
  nextQueueRank: () => number;
}

function resolveCancelTicket(bt: BoardTicket, board: TargetBoard, ctx: CancelContext) {
  const { contract, cutoff, reportCutoff, end, floor, audit, garage, cabinets, cancelled } = ctx;
  const targetCoach = board.coach;
  const detachFromTarget = () => removeLoad(garage.get(targetCoach.id)!, bt.ticket, bt.mass);

  // 1. Independent evidence that the box already reached the next station: keep
  //    it in the custody it actually arrived in; never rebook it.
  const physical = floor.get(bt.ticket);
  const arrival = physical?.state === "elsewhere"
    ? physical.sights.find(sight => sight.station === targetCoach.destination)
    : undefined;
  if (arrival) {
    detachFromTarget();
    bt.status = "arrived";
    bt.outcome = "removed";
    bt.reason = `proven arrival at ${targetCoach.destination} by independent tally ${arrival.shift} at minute ${arrival.scanned}`;
    bt.custody = { station: arrival.station, state: "arrived", basis: "independent_sweep" };
    bt.queuePosition = null;
    return;
  }

  // 2. An actual driver receipt signing the bag onto another valid trip is
  //    authoritative physical custody; the bag is already rebooked in fact.
  const activity = audit.get(bt.ticket);
  if (activity) {
    bt.signoff = { state: activity.state, coach: activity.receipts[0]?.coach ?? null,
      minute: activity.receipts[0]?.minute ?? null };
  }
  if (activity?.state === "wrong_vehicle" && activity.receipts.length === 1) {
    const scan = activity.receipts[0];
    const other = contract.coaches.get(scan.coach);
    const otherState = other ? garage.get(other.id) : undefined;
    const issuedLast = bt.issued?.evidence.at(-1)?.hash;
    if (other && otherState && issuedLast && scan.seal === issuedLast &&
      scan.minute >= reportCutoff && scan.minute < other.depart) {
      detachFromTarget();
      addLoad(otherState, bt.ticket, bt.mass);
      bt.moved = true;
      bt.status = "already_rebooked";
      bt.outcome = "load";
      bt.vehicle = other.id;
      bt.reason = `actual driver receipt signed ${bt.ticket} onto sibling trip ${other.id} at minute ${scan.minute}`;
      bt.custody = { station: other.destination, state: "signed_vehicle", basis: "driver_receipt" };
      return;
    }
  }

  // 3. Credential stage: only a re-confirmed ready parcel may load a new window.
  if (bt.stage !== "ready") {
    detachFromTarget();
    const placed = placeCabinet(cabinets, bt.ticket, bt.station);
    bt.status = "cabinet";
    bt.outcome = placed.outcome;
    bt.cabinetSlot = placed.slot;
    bt.reason = "awaiting safe handover; fresh acceptance and readiness are required after the stop";
    bt.offers = [];
    return;
  }

  // 4. Independent floor discrepancies block loading exactly as in dispatch.
  if (physical && physical.state !== "matches") {
    detachFromTarget();
    const placed = placeCabinet(cabinets, bt.ticket, bt.station);
    bt.status = placed.outcome === "overflow" ? "overflow" : "cabinet";
    bt.outcome = placed.outcome;
    bt.cabinetSlot = placed.slot;
    bt.reason = "floor discrepancy: " + physical.state;
    bt.offers = [];
    return;
  }

  // 5. Offer every still-valid corridor window with the live balance, then take
  //    the first compatible run in departure order. The cancelled issuance is
  //    never offered as a replacement.
  const corridor = [...contract.coaches.values()]
    .filter(coach => coach.from === bt.station && coach.destination === bt.destination &&
      coach.open <= end && !cancelled.has(coach.id))
    .sort(runOrder);
  const offers: Offer[] = [];
  let chosen: Coach | undefined;
  for (const coach of corridor) {
    const state = garage.get(coach.id)!;
    const offer = balanceOffer(state, bt, cutoff, coach);
    offers.push(offer);
    if (offer.reason === "loaded" && !chosen) chosen = coach;
  }
  bt.offers = offers;
  detachFromTarget();
  if (chosen) {
    addLoad(garage.get(chosen.id)!, bt.ticket, bt.mass);
    bt.moved = true;
    bt.status = "rebooked";
    bt.outcome = "load";
    bt.vehicle = chosen.id;
    bt.cabinetSlot = null;
    bt.reason = `eligible after ${board.key} cancellation; assigned to ${chosen.id} window ${chosen.open}-${chosen.depart}`;
    bt.queuePosition = ctx.nextQueueRank();
    return;
  }
  const placed = placeCabinet(cabinets, bt.ticket, bt.station);
  bt.outcome = placed.outcome;
  bt.cabinetSlot = placed.slot;
  bt.queuePosition = ctx.nextQueueRank();
  if (placed.outcome === "overflow") bt.status = "overflow";
  else bt.status = "standby";
  bt.reason = offers.length ? "no available vehicle in the new windows; held as waitlist" : "no eligible route for the current destination";
}

interface RestoreContext {
  contract: Contract;
  cutoff: number;
  floor: Map<string, Physical>;
  cabinets: CabinetBook;
  garage: Map<string, LoadState>;
}

function restoreTicket(bt: BoardTicket, board: TargetBoard, ctx: RestoreContext) {
  const { cutoff, floor, cabinets, garage } = ctx;
  const coach = board.coach;
  const state = garage.get(coach.id)!;
  const physical = floor.get(bt.ticket);
  const blockedByPaper = bt.stage !== "ready";
  const blockedByFloor = !!physical && physical.state !== "matches";
  if (blockedByPaper || blockedByFloor) {
    if (bt.cabinetSlot === null && !cabinets.placed.has(bt.ticket)) {
      const placed = placeCabinet(cabinets, bt.ticket, bt.station);
      bt.cabinetSlot = placed.slot;
      bt.outcome = placed.outcome;
      bt.status = placed.outcome === "overflow" ? "overflow" : "cabinet";
    }
    bt.reason = "withdrawal restores the trip, but the ticket still needs a valid readiness chain or floor clearance";
    return;
  }
  const before = { mass: state.mass, bags: state.bags };
  const offer = balanceOffer(state, bt, cutoff, coach);
  bt.offers = [offer];
  if (offer.reason !== "loaded") {
    bt.status = "standby";
    bt.outcome = "cabinet";
    if (bt.cabinetSlot === null && !cabinets.placed.has(bt.ticket)) {
      const placed = placeCabinet(cabinets, bt.ticket, bt.station);
      bt.cabinetSlot = placed.slot;
      bt.outcome = placed.outcome;
      if (placed.outcome === "overflow") bt.status = "overflow";
    }
    bt.reason = `withdrawal cannot put the ticket back on ${board.key}: ${offer.reason}`;
    return;
  }
  releaseCabinet(cabinets, bt.ticket);
  bt.cabinetSlot = null;
  addLoad(state, bt.ticket, bt.mass);
  bt.status = "restored";
  bt.outcome = "load";
  bt.vehicle = coach.id;
  bt.queuePosition = null;
  bt.reason = `notice withdrawn; the exact issuance ${board.key} is reinstated and the ticket returns to it (balance was ${before.bags} bags / ${before.mass} mass)`;
}

function toDisposition(bt: BoardTicket, board: TargetBoard): StopDisposition {
  return {
    ticket: bt.ticket, group: bt.group, at: bt.station, destination: bt.destination, mass: bt.mass,
    currentStage: bt.stage, target: board.key, class: bt.status, outcome: bt.outcome, reason: bt.reason,
    offers: bt.offers, vehicle: bt.vehicle, cabinetSlot: bt.cabinetSlot, queuePosition: bt.queuePosition,
    evidence: bt.evidence, custody: bt.custody, signoff: bt.signoff, notices: [...bt.noticeIds],
  };
}

export async function stop(paths: StopPaths): Promise<StopEnvelope> {
  const [rulesRaw, envelope, parsed] = await Promise.all([
    readJSON(paths.rules), readReport(paths.report), readStopNoticeFile(paths.notice),
  ]);
  if (!parsed.complete || parsed.issues.length) {
    const detail = parsed.issues.map(issue => `${issue.code}@${issue.begin}-${issue.end}`).join(", ");
    throw new Error(`stop notice is incomplete and cannot be adjudicated${detail ? ": " + detail : ""}`);
  }
  const contract = readContract(rulesRaw);
  let parcels: Parcel[] | undefined;
  if (paths.sources) {
    const streams = await readIntake(paths.sources, paths.width ?? 65536);
    streams.sort((a, b) => sorted(a.label, b.label));
    const arrivals = material(contract, streams, paths.cutoff);
    parcels = ledger(arrivals.events).parcels;
  }
  let floor = new Map<string, Physical>();
  if (paths.sweep) {
    const scans = await readJSON(paths.sweep);
    const sweeps = readSweeps(scans, contract);
    const base = parcels ?? envelope.report.decisions.map(parcelFromDecision);
    floor = reconcileFloor(sweeps, base, paths.cutoff).known;
  }
  let handover: Handover | undefined;
  if (paths.receipts) {
    const raw = await readJSON(paths.receipts);
    handover = readHandover(raw);
    if (handover.archive !== envelope.checksum) throw new Error("driver receipts belong to another dispatch");
  }
  let prior: StopEnvelope | null = null;
  if (paths.prior) prior = await readStopResult(paths.prior);

  const review = rearrange({
    contract, report: envelope.report, checksum: envelope.checksum, notices: parsed.notices,
    cutoff: paths.cutoff, end: paths.end, parcels, floor, handover, prior,
  });
  const result: StopEnvelope = { checksum: signature(review), review };
  if (paths.output) await writeOnce(paths.output, result);
  return result;
}

/** Aliases for workbench callers and alternative entry points. */
export const handleStop = stop;
export const processStop = stop;
export const handleStopNotice = stop;
export const processStopNotice = stop;
export const cancelTrip = stop;
export const handleNotice = stop;
export const readStopFile = readStopNoticeFile;
export const readStopNotice = readStopNoticeFile;
export const readStopNotices = readStopNoticeFile;
export const parseStopNotices = parseNoticeBytes;
export const parseStopNotice = parseNoticeBytes;
export const applyStop = rearrange;
export const applyStopNotice = rearrange;
export const rearrangeStop = rearrange;
export const reschedule = rearrange;
export const rebookParcels = rearrange;
export const reroutePlan = rearrange;
export const rebook = rearrange;

import { parseArgs } from "node:util";
import { identifier, numericText } from "./custody/shape.js";
import { collect, issue, verify, type TaskInput } from "./dispatch/archive.js";
import { compare } from "./dispatch/compare.js";
import { signoff } from "./dispatch/signoff.js";
import { stop } from "./dispatch/stop.js";
import { trace } from "./dispatch/trace.js";

const core = ["rules", "sources", "width", "sweep"];
const stopOptions = ["rules", "report", "notice", "cutoff", "end", "sources", "width",
  "sweep", "receipts", "prior", "output"];
const stopCommands = new Set(["stop", "cancel", "reroute", "rebook", "notice", "stop-notice"]);
const commands: Record<string, string[]> = {
  preview: [...core, "cutoff", "end"],
  issue: [...core, "cutoff", "end", "output"],
  verify: [...core, "report"],
  changes: ["before", "after"],
  trace: ["report", "sources", "ticket"],
  signoff: ["report", "receipts", "output"],
  stop: stopOptions,
  cancel: stopOptions,
  reroute: stopOptions,
  rebook: stopOptions,
  notice: stopOptions,
  "stop-notice": stopOptions,
};

// Tolerate the alternative flag spellings used by workbench runbooks.
const flagAliases: Record<string, string> = {
  "notice-file": "notice",
  "stop-file": "notice",
  "stop-notice": "notice",
  "stop": "notice",
  "archive": "report",
  "report-file": "report",
  "driver": "receipts",
  "driver-receipts": "receipts",
  "receipt-file": "receipts",
  "sweep-file": "sweep",
  "inventory": "sweep",
  "previous": "prior",
  "prior-result": "prior",
  "state": "prior",
  "source": "sources",
};

function normalizeStopArgs(args: string[]): string[] {
  return args.map(token => {
    if (!token.startsWith("--")) return token;
    const equals = token.indexOf("=");
    const rawName = equals < 0 ? token.slice(2) : token.slice(2, equals);
    const canonical = flagAliases[rawName] ?? rawName;
    return equals < 0 ? "--" + canonical : "--" + canonical + token.slice(equals);
  });
}

const help = [
  "desk preview --rules FILE --sources FILE --cutoff MINUTE --end MINUTE [--width BYTES] [--sweep FILE]",
  "desk issue --rules FILE --sources FILE --cutoff MINUTE --end MINUTE --output FILE [--width BYTES] [--sweep FILE]",
  "desk verify --rules FILE --sources FILE --report FILE [--width BYTES] [--sweep FILE]",
  "desk changes --before FILE --after FILE",
  "desk trace --report FILE --sources FILE --ticket ID",
  "desk signoff --report FILE --receipts FILE [--output FILE]",
  "desk stop --rules FILE --report FILE --notice FILE --cutoff MINUTE --end MINUTE [--sources FILE] [--width BYTES] [--sweep FILE] [--receipts FILE] [--prior FILE] [--output FILE]",
  "desk cancel|reroute|rebook <same options as stop>  # aliases for the stop workbench",
].join("\n");

function argumentsFor(command: string, args: string[]) {
  if (!Object.hasOwn(commands, command)) throw new Error("unknown command; see --help");
  const options = Object.fromEntries(commands[command].map(key => [key, { type: "string" as const }]));
  const result = parseArgs({ args, options, tokens: true, allowPositionals: false, strict: true });
  const once = new Set<string>();
  for (const token of result.tokens) {
    if (token.kind !== "option") continue;
    if (once.has(token.name)) throw new Error("repeated option --" + token.name);
    once.add(token.name);
  }
  return result.values;
}

function use(values: Record<string, string | undefined>, key: string) {
  const value = values[key];
  if (!value) throw new Error("missing --" + key);
  return value;
}

async function main(args: string[]) {
  if (args.length === 1 && args[0] === "--help") return help;
  const [name, ...rawRest] = args;
  const rest = stopCommands.has(name) ? normalizeStopArgs(rawRest) : rawRest;
  const values = argumentsFor(name, rest);
  if (name === "changes") return compare(use(values, "before"), use(values, "after"));
  if (name === "trace") {
    return trace(use(values, "report"), use(values, "sources"), identifier(values.ticket, "ticket"));
  }
  if (name === "signoff") return signoff(use(values, "report"), use(values, "receipts"), values.output);
  if (stopCommands.has(name)) {
    const cutoff = numericText(use(values, "cutoff"), "cutoff");
    const end = numericText(use(values, "end"), "horizon", cutoff);
    return stop({
      rules: use(values, "rules"),
      report: use(values, "report"),
      notice: use(values, "notice"),
      cutoff,
      end,
      width: numericText(values.width ?? "65536", "read width", 1, 1024 * 1024),
      ...(values.sources ? { sources: values.sources } : {}),
      ...(values.sweep ? { sweep: values.sweep } : {}),
      ...(values.receipts ? { receipts: values.receipts } : {}),
      ...(values.prior ? { prior: values.prior } : {}),
      ...(values.output ? { output: values.output } : {}),
    });
  }
  const input: TaskInput = {
    rules: use(values, "rules"), source: use(values, "sources"),
    ...(values.sweep ? { sweep: values.sweep } : {}),
    width: numericText(values.width ?? "65536", "read width", 1, 1024 * 1024),
  };
  if (name === "verify") return verify(use(values, "report"), input);
  const cutoff = numericText(use(values, "cutoff"), "cutoff");
  const end = numericText(use(values, "end"), "horizon", cutoff);
  if (name === "preview") return collect(input, cutoff, end);
  const saved = await issue(input, cutoff, end, use(values, "output"));
  return { checksum: saved.checksum, tickets: saved.report.decisions.length, cutoff };
}

main(process.argv.slice(2)).then(value => {
  console.log(typeof value === "string" ? value : JSON.stringify(value, null, 2));
}).catch(error => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});

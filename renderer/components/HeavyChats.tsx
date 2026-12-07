import type { PerfAgentRow } from '../../shared/types';
import { SEV_COLOR } from './PerfBits';
import { fmtMB, severityFor, type PerfSeverity } from '../../shared/perf-severity';

// "Which chats weigh the most right now, and why." Each chat is scored on
// three resources against a budget for what one chat normally needs; the
// resource that blows its budget the most is the reason it ranks.
const BUDGET = { cpu: 100, ramMB: 2048, procs: 20 } as const;
const TOP_N = 6;

type Driver = 'cpu' | 'ram' | 'procs';

interface Ranked {
  a: PerfAgentRow;
  score: number;
  driver: Driver;
  parts: Record<Driver, number>;
}

function rank(rows: PerfAgentRow[]): Ranked[] {
  return rows
    .map((a) => {
      const parts: Record<Driver, number> = {
        cpu: a.cpu / BUDGET.cpu,
        ram: a.rssMB / BUDGET.ramMB,
        procs: (a.procs + 1) / BUDGET.procs,
      };
      const driver = (Object.keys(parts) as Driver[]).reduce((m, k) => (parts[k] > parts[m] ? k : m), 'cpu' as Driver);
      return { a, score: parts[driver], driver, parts };
    })
    .filter((r) => r.score >= 0.05)
    .sort((x, y) => y.score - x.score)
    .slice(0, TOP_N);
}

function name(a: PerfAgentRow): string {
  if (a.title) return a.title;
  if (a.kind === 'spare') return 'background agent';
  return a.sessionId ? `session ${a.sessionId.slice(0, 8)}` : `claude (pid ${a.pid})`;
}

// Plain-language reason, naming the tool behind CPU load when there is one.
function why(r: Ranked): string {
  const { a } = r;
  if (r.driver === 'ram') return `using ${fmtMB(a.rssMB)} of memory`;
  if (r.driver === 'procs') return `running ${a.procs + 1} processes`;
  const top = [...a.tools].sort((x, y) => y.cpu - x.cpu)[0];
  if (top && top.cpu >= a.selfCpu) return `busy running ${top.name}${top.count > 1 ? ` ×${top.count}` : ''}`;
  return 'thinking and editing files';
}

function sevOf(part: number): PerfSeverity {
  return severityFor(part * 100, 50, 100);
}

function Meter({ label, value, part, lead }: { label: string; value: string; part: number; lead: boolean }) {
  const sev = sevOf(part);
  return (
    <div className="min-w-0" title={`${label}: ${value} (${Math.round(part * 100)}% of a normal chat's share)`}>
      <div className="flex items-baseline justify-between gap-2 text-[10px]">
        <span className={lead ? 'text-text' : 'text-subtle'}>{label}</span>
        <span className="font-mono tabular-nums" style={{ color: lead ? SEV_COLOR[sev] : undefined }}>
          <span className={lead ? '' : 'text-muted'}>{value}</span>
        </span>
      </div>
      <div className="mt-0.5 h-1 rounded-full overflow-hidden" style={{ backgroundColor: 'rgba(255,255,255,0.07)' }}>
        <div
          className="h-full rounded-full"
          style={{ width: `${Math.min(100, part * 100)}%`, backgroundColor: lead ? SEV_COLOR[sev] : 'rgba(255,255,255,0.28)' }}
        />
      </div>
    </div>
  );
}

export default function HeavyChats({ rows }: { rows: PerfAgentRow[] | null | undefined }) {
  const ranked = rank(rows ?? []);
  return (
    <section className="px-3 pt-3 pb-2">
      <div className="flex items-baseline justify-between gap-3 mb-2">
        <h3 className="text-[12px] font-semibold text-text">Heaviest chats right now</h3>
        <span className="text-[10px] text-subtle">bars show each chat against what one chat normally needs</span>
      </div>
      {ranked.length === 0 ? (
        <div className="py-3 text-[11px] text-muted">No chat is using a noticeable share of the machine.</div>
      ) : (
        <ol className="divide-y divide-border/50">
          {ranked.map((r, i) => (
            <li key={r.a.pid} className="py-2 grid grid-cols-[1.25rem_minmax(0,1.4fr)_minmax(0,2fr)] gap-x-3 items-center">
              <span className="text-[11px] font-mono tabular-nums text-subtle">{i + 1}</span>
              <div className="min-w-0">
                <div className="text-[12px] text-text truncate" title={`${name(r.a)} · pid ${r.a.pid}`}>
                  {r.a.peer && <span className="text-muted">{r.a.peer} · </span>}
                  {name(r.a)}
                </div>
                <div className="text-[11px] truncate" style={{ color: SEV_COLOR[sevOf(r.score)] }}>{why(r)}</div>
              </div>
              <div className="grid grid-cols-3 gap-3">
                <Meter label="CPU" value={`${Math.round(r.a.cpu)}%`} part={r.parts.cpu} lead={r.driver === 'cpu'} />
                <Meter label="Memory" value={fmtMB(r.a.rssMB)} part={r.parts.ram} lead={r.driver === 'ram'} />
                <Meter label="Processes" value={String(r.a.procs + 1)} part={r.parts.procs} lead={r.driver === 'procs'} />
              </div>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

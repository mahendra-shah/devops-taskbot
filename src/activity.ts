import { config } from './config.js';
import * as store from './store.js';
import { availabilityService } from './availability.js';
import { resolveClosure } from './issueInfo.js';
import { formatLocalDate, localParts, localToUtcMs } from './sla.js';
import { findTeamMember, isTeamMember } from './utils/workload.js';
import { PRIORITIES, PRIORITY_NAMES, type GitHubIssue, type GitHubProvider, type Priority } from './types.js';

/**
 * Team activity reports — "how many issues did the bot close this week, and for whom?".
 *
 * Every number is computed here, in code, from GitHub + the bot's audit log. The AI only phrases the answer.
 * Reports are for the DevOps team; anyone can still ask about the status of a task.
 */

export type PeriodName = 'today' | 'yesterday' | 'this_week' | 'last_week' | 'this_month' | 'last_30_days' | 'all_time' | 'custom';
export const PERIOD_NAMES: PeriodName[] = ['today', 'yesterday', 'this_week', 'last_week', 'this_month', 'last_30_days', 'all_time', 'custom'];

export interface ReportPeriod {
  name: PeriodName;
  startMs: number;
  endMs: number;
  /** e.g. "this week (Mon 30 Nov – Wed 2 Dec)" */
  label: string;
}

const DAY = 24 * 3_600_000;

function parseIsoDate(s: string | undefined): { y: number; m: number; d: number } | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec((s ?? '').trim());
  if (!m) return null;
  const [y, mo, d] = [+m[1], +m[2], +m[3]];
  const check = new Date(Date.UTC(y, mo - 1, d));
  return check.getUTCMonth() === mo - 1 && check.getUTCDate() === d ? { y, m: mo, d } : null;
}

/** Turns "this_week" etc. into a time range in BOT_TIMEZONE (weeks start on Monday). Throws on a bad custom range. */
export function resolvePeriod(name: PeriodName, opts: { from?: string; to?: string; nowMs?: number } = {}): ReportPeriod {
  const tz = config.bot.timezone;
  const now = opts.nowMs ?? Date.now();
  /** Periods that run "up to now" include now itself (the end of a range is exclusive). */
  const untilNow = now + 1;
  const p = localParts(now, tz);
  const dayStart = (offset: number) => localToUtcMs(p.y, p.m, p.d + offset, 0, tz);
  const range = (s: number, e: number) => `${formatLocalDate(s, tz)} – ${formatLocalDate(Math.max(s, e - 1), tz)}`;
  const make = (startMs: number, endMs: number, text: string): ReportPeriod => ({
    name,
    startMs,
    endMs,
    label: startMs === 0 ? text : `${text} (${range(startMs, endMs)})`,
  });

  switch (name) {
    case 'today':
      return make(dayStart(0), untilNow, 'today');
    case 'yesterday':
      return make(dayStart(-1), dayStart(0), 'yesterday');
    case 'this_week':
      return make(dayStart(-(p.weekday - 1)), untilNow, 'this week');
    case 'last_week':
      return make(dayStart(-(p.weekday - 1) - 7), dayStart(-(p.weekday - 1)), 'last week');
    case 'this_month':
      return make(localToUtcMs(p.y, p.m, 1, 0, tz), untilNow, 'this month');
    case 'last_30_days':
      return make(now - 30 * DAY, untilNow, 'the last 30 days');
    case 'all_time':
      return make(0, untilNow, 'all time');
    case 'custom': {
      const from = parseIsoDate(opts.from);
      const to = parseIsoDate(opts.to ?? opts.from);
      if (!from || !to) throw new Error('A custom period needs dates as YYYY-MM-DD (from, and optionally to).');
      const startMs = localToUtcMs(from.y, from.m, from.d, 0, tz);
      const endMs = localToUtcMs(to.y, to.m, to.d + 1, 0, tz);
      if (endMs <= startMs) throw new Error('The end date must be on or after the start date.');
      return make(startMs, Math.min(endMs, untilNow), `${opts.from} to ${opts.to ?? opts.from}`);
    }
  }
}

/** Reports are for the DevOps team. Returns a message to show, or null when allowed. */
export function reportAccessError(slackUserId: string): string | null {
  return isTeamMember(slackUserId)
    ? null
    : 'Activity reports are for the DevOps team. You can still ask me about the status of any task.';
}

type Counts = Record<string, number>;
const bump = (c: Counts, key: string) => (c[key] = (c[key] ?? 0) + 1);
const sorted = (c: Counts): Counts => Object.fromEntries(Object.entries(c).sort((a, b) => b[1] - a[1]));

function formatHours(ms: number): string {
  const h = ms / 3_600_000;
  if (h < 1) return `${Math.max(1, Math.round(h * 60))} min`;
  if (h < 48) return `${h.toFixed(1)} h`;
  return `${(h / 24).toFixed(1)} days`;
}

export interface ActivityReport {
  period: { label: string; from: string; to: string };
  totals: {
    created: number;
    closed: number;
    closedThroughBot: number;
    closedDirectlyOnGitHub: number;
    closedByUnknown: number;
    stillOpen: number;
    p0Escalations: number;
    averageTimeToClose: string | null;
  };
  /** Closed by the bot, keyed by the person who asked it to. */
  closedThroughBotOnBehalfOf: Counts;
  /** Closed by a person themselves on github.com. */
  closedDirectlyBy: Counts;
  closedByAssignee: Counts;
  closedByPriority: Counts;
  /** New requests in the period, by requester. */
  requestsBy: Counts;
  openByAssignee: Counts;
  closedIssues: { number: number; title: string; closedBy: string; onBehalfOf?: string; assignee: string }[];
  person?: {
    name: string;
    closedAsAssignee: number;
    closedThroughBotForThem: number;
    closedDirectlyByThem: number;
    requested: number;
    openAssigned: number;
  };
  note: string;
  howToPresent: string;
}

/**
 * Builds the numbers for a period (and optionally one person: GitHub username, Slack ID or first name).
 * `resolveName` turns a Slack ID into a display name (defaults to the Slack profile).
 */
export async function buildActivityReport(
  github: GitHubProvider,
  period: ReportPeriod,
  opts: { person?: string; resolveName?: (slackId: string) => Promise<string> } = {}
): Promise<ActivityReport> {
  const resolveName =
    opts.resolveName ??
    (async (id: string) => config.team.find(m => m.slackId === id)?.githubUsername ?? (await availabilityService.displayNameOf(id)) ?? id);
  const inPeriod = (iso?: string) => {
    if (!iso) return false;
    const t = new Date(iso).getTime();
    return t >= period.startMs && t < period.endMs;
  };

  const [closedSinceStart, open] = await Promise.all([
    github.getClosedSince(new Date(period.startMs).toISOString()),
    github.getAllOpenIssues(),
  ]);
  const closed = closedSinceStart.filter(i => inPeriod(i.closedAt));
  const created = [...closedSinceStart, ...open].filter(i => inPeriod(i.createdAt));

  const member = opts.person ? findTeamMember(opts.person) : null;
  const personKeys = new Set(
    [member?.githubUsername, member?.slackId, opts.person].filter(Boolean).map(s => String(s).toLowerCase())
  );
  const isPerson = (...keys: (string | null | undefined)[]) => keys.some(k => k && personKeys.has(k.toLowerCase()));

  const report: ActivityReport = {
    period: { label: period.label, from: new Date(period.startMs).toISOString(), to: new Date(period.endMs).toISOString() },
    totals: {
      created: created.length,
      closed: closed.length,
      closedThroughBot: 0,
      closedDirectlyOnGitHub: 0,
      closedByUnknown: 0,
      stillOpen: open.length,
      p0Escalations: store.listAuditSince(period.startMs, 'p0.escalated').filter(r => r.ts < period.endMs).length,
      averageTimeToClose: null,
    },
    closedThroughBotOnBehalfOf: {},
    closedDirectlyBy: {},
    closedByAssignee: {},
    closedByPriority: {},
    requestsBy: {},
    openByAssignee: {},
    closedIssues: [],
    note: 'Built from GitHub and the bot\'s audit log. Issues closed before the audit log existed may show the closer as unknown.',
    howToPresent: 'Present this as team activity, not a ranking. Lead with the totals, then the breakdown that answers the question.',
  };
  const person =
    member || opts.person
      ? { name: member?.githubUsername ?? String(opts.person), closedAsAssignee: 0, closedThroughBotForThem: 0, closedDirectlyByThem: 0, requested: 0, openAssigned: 0 }
      : undefined;

  const durations: number[] = [];
  for (const issue of closed) {
    const c = resolveClosure(issue);
    const assignee = issue.assignees[0] ?? 'unassigned';
    bump(report.closedByAssignee, assignee);
    const prio = PRIORITIES.find(p => issue.labels.includes(p)) as Priority | undefined;
    bump(report.closedByPriority, prio ? PRIORITY_NAMES[prio] : 'No priority');
    if (issue.closedAt) durations.push(new Date(issue.closedAt).getTime() - new Date(issue.createdAt).getTime());

    let closedBy = 'unknown';
    let onBehalfOf: string | undefined;
    if (c?.byThisBot) {
      report.totals.closedThroughBot++;
      onBehalfOf = c.onBehalfOfId ? await resolveName(c.onBehalfOfId) : c.onBehalfOf ?? 'someone (not recorded)';
      bump(report.closedThroughBotOnBehalfOf, onBehalfOf);
      closedBy = 'the bot';
      if (person && isPerson(c.onBehalfOfId, onBehalfOf)) person.closedThroughBotForThem++;
    } else if (c && !c.closedBy.startsWith('unknown')) {
      report.totals.closedDirectlyOnGitHub++;
      const who = c.closedBy.replace(/, directly on GitHub$/, '');
      bump(report.closedDirectlyBy, who);
      closedBy = `${who} (directly on GitHub)`;
      if (person && isPerson(who, issue.closedBy)) person.closedDirectlyByThem++;
    } else {
      report.totals.closedByUnknown++;
    }
    if (person && isPerson(assignee)) person.closedAsAssignee++;
    if (report.closedIssues.length < 25) report.closedIssues.push({ number: issue.number, title: issue.title, closedBy, onBehalfOf, assignee });
  }
  if (durations.length) report.totals.averageTimeToClose = formatHours(durations.reduce((a, b) => a + b, 0) / durations.length);

  for (const issue of created) {
    const link = store.getIssueLink(issue.number);
    if (!link) continue;
    const name = await resolveName(link.requesterId);
    bump(report.requestsBy, name);
    if (person && isPerson(link.requesterId, name)) person.requested++;
  }
  for (const issue of open) {
    const assignee = issue.assignees[0] ?? 'unassigned';
    bump(report.openByAssignee, assignee);
    if (person && isPerson(assignee)) person.openAssigned++;
  }

  for (const key of ['closedThroughBotOnBehalfOf', 'closedDirectlyBy', 'closedByAssignee', 'closedByPriority', 'requestsBy', 'openByAssignee'] as const) {
    report[key] = sorted(report[key]);
  }
  if (person) report.person = person;
  return report;
}

/** For the weekly email: how many closures went through the bot vs. were done directly on GitHub. */
export function botVsDirect(issues: GitHubIssue[]): { viaBot: number; direct: number; unknown: number } {
  let viaBot = 0;
  let direct = 0;
  let unknown = 0;
  for (const issue of issues) {
    const c = resolveClosure(issue);
    if (c?.byThisBot) viaBot++;
    else if (c && !c.closedBy.startsWith('unknown')) direct++;
    else unknown++;
  }
  return { viaBot, direct, unknown };
}

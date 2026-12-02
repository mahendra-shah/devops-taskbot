import * as store from './store.js';
import { config } from './config.js';
import { classifyGithubActor, getBotIdentity } from './botIdentity.js';
import type { GitHubIssue } from './types.js';

/**
 * Turns an issue into something the bot can reason about when asked "who closed #15, and on whose behalf?".
 *
 * GitHub only knows the account that acted ("navg-taskbot[bot]"). The WHY — which person asked the bot to do it,
 * and how (✅ in Slack, a message to @bot) — lives in the bot's own audit log. This joins the two.
 */

const iso = (ms: number) => new Date(ms).toISOString();

function nameOfSlackId(id: string | null | undefined): string | null {
  if (!id) return null;
  const member = config.team.find(m => m.slackId === id);
  return member ? member.githubUsername : id;
}

/** "done; via emoji reaction :x:; by Komal" → "Komal" */
export function parseBy(detail: string | null | undefined): string | null {
  const m = /;\s*by ([^;]+)$/.exec(detail ?? '');
  return m ? m[1].trim() : null;
}

/** "done; via emoji reaction :x:; by Komal" → "emoji reaction :x:" */
export function parseVia(detail: string | null | undefined): string | null {
  const m = /;\s*via ([^;]+?)(?:;|$)/.exec(detail ?? '');
  return m ? m[1].trim() : null;
}

function parseRequestedBy(detail: string | null | undefined): string | null {
  const m = /;\s*requested by ([^;]+)/.exec(detail ?? '');
  return m ? m[1].trim() : null;
}

export interface ClosureInfo {
  /** A phrase that can be dropped into a sentence. */
  closedBy: string;
  byThisBot: boolean;
  /** The person who asked the bot to close it (from the audit log). */
  onBehalfOf?: string;
  /** Slack ID of that person, when recorded. */
  onBehalfOfId?: string;
  via?: string;
  at?: string;
  note?: string;
}

/** An audit entry this close to the GitHub close time is treated as "the bot did it". */
const MATCH_WINDOW_MS = 5 * 60_000;

export function resolveClosure(issue: GitHubIssue): ClosureInfo | null {
  if (issue.state !== 'closed') return null;

  const rows = store
    .listAuditForIssue(issue.number)
    .filter(r => r.action === 'issue.status' && /^done\b/.test(r.detail ?? ''));
  const last = rows[rows.length - 1];
  const closedAtMs = issue.closedAt ? new Date(issue.closedAt).getTime() : undefined;
  const nearClose = last && (closedAtMs === undefined || Math.abs(last.ts - closedAtMs) <= MATCH_WINDOW_MS) ? last : undefined;

  const actor = classifyGithubActor(issue.closedBy);
  const botLogin = getBotIdentity().githubLogin;
  const botLabel = botLogin ? `this bot (${botLogin})` : 'this bot';
  const at = issue.closedAt ?? (nearClose ? iso(nearClose.ts) : undefined);

  if (actor.kind === 'self' || nearClose) {
    const row = nearClose ?? last;
    return {
      closedBy: botLabel,
      byThisBot: true,
      onBehalfOf: row ? (parseBy(row.detail) ?? nameOfSlackId(row.actor) ?? undefined) : undefined,
      onBehalfOfId: row?.actor ?? undefined,
      via: row ? (parseVia(row.detail) ?? undefined) : undefined,
      at,
      note:
        actor.kind !== 'self' && issue.closedBy
          ? `GitHub shows "${issue.closedBy}" because the bot was using that person's token at the time`
          : !row
            ? 'the bot closed it, but there is no record of who asked it to'
            : undefined,
    };
  }
  if (actor.kind === 'teammate') return { closedBy: `${actor.name}, directly on GitHub`, byThisBot: false, at };
  if (issue.closedBy) return { closedBy: `${issue.closedBy}${actor.kind === 'bot' ? ' (a different bot)' : ''}, directly on GitHub`, byThisBot: false, at };
  return { closedBy: 'unknown (GitHub did not record who closed it)', byThisBot: false, at };
}

/** The issue plus everything the bot knows about who did what to it. */
export function describeIssueForAgent(issue: GitHubIssue) {
  const rows = store.listAuditForIssue(issue.number);
  const link = store.getIssueLink(issue.number);
  const botLogin = getBotIdentity().githubLogin;
  const created = rows.find(r => r.action === 'issue.created');
  const author = classifyGithubActor(issue.author);

  const createdBy =
    author.kind === 'self'
      ? {
          by: botLogin ? `this bot (${botLogin})` : 'this bot',
          onBehalfOfRequester: parseRequestedBy(created?.detail) ?? nameOfSlackId(link?.requesterId) ?? undefined,
        }
      : issue.author
        ? { by: `${issue.author}, directly on GitHub` }
        : undefined;

  return {
    ...issue,
    createdBy,
    closure: resolveClosure(issue) ?? undefined,
    history: rows.slice(-20).map(r => ({
      at: iso(r.ts),
      what: r.action,
      by: parseBy(r.detail) ?? nameOfSlackId(r.actor) ?? 'the bot (automatic)',
      detail: r.detail ?? undefined,
    })),
  };
}

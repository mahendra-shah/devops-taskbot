import { config } from './config.js';
import { createOctokit, isAppConfigured } from './githubAuth.js';

/**
 * "Who am I?" — one identity for the Slack bot and its GitHub App.
 *
 *   Slack:  the bot user (e.g. "NavG", U0123…)
 *   GitHub: the App's bot account (e.g. "navg-taskbot[bot]")
 *
 * They are the same bot. Knowing that lets the bot recognise "closed by navg-taskbot[bot]" on GitHub as
 * "I closed it" — and look up in its audit log which person asked it to, instead of guessing.
 */

export interface BotIdentity {
  /** e.g. "navg-taskbot[bot]"; null when running on a personal token (then the bot has no GitHub identity of its own). */
  githubLogin: string | null;
  slackUserId: string | null;
  /** Friendly name used in sentences. */
  name: string;
}

const identity: BotIdentity = {
  githubLogin: config.github.botLogin || null,
  slackUserId: null,
  name: 'DevOps Taskbot',
};

export const getBotIdentity = (): Readonly<BotIdentity> => identity;

/** Test helper. */
export function setBotIdentityForTests(patch: Partial<BotIdentity>): void {
  Object.assign(identity, patch);
}

/** Looks up the App's slug on GitHub ("navg-taskbot") → login "navg-taskbot[bot]". Null if not running as an App. */
export async function fetchBotGithubLogin(): Promise<string | null> {
  if (!isAppConfigured()) return null;
  const octokit = createOctokit();
  const jwt = (await octokit.auth({ type: 'app' })) as { token: string };
  const app: any = (await octokit.request('GET /app', { headers: { authorization: `bearer ${jwt.token}` } })).data;
  return app?.slug ? `${app.slug}[bot]` : null;
}

/** Called once at start-up, after Slack's auth.test. Never throws (the bot still works without the mapping). */
export async function initBotIdentity(slackUserId: string): Promise<BotIdentity> {
  identity.slackUserId = slackUserId || null;
  if (!identity.githubLogin) {
    try {
      identity.githubLogin = await fetchBotGithubLogin();
    } catch (err) {
      console.warn(`⚠️ Could not look up the bot's GitHub login: ${(err as Error).message}`);
    }
  }
  return identity;
}

export function describeBotIdentity(): string {
  const gh = identity.githubLogin;
  const slack = identity.slackUserId;
  if (gh && slack) return `✓ Bot identity: Slack <@${slack}> = GitHub "${gh}" — "closed by ${gh}" on GitHub means this bot did it`;
  if (gh) return `✓ Bot identity: GitHub "${gh}" (Slack user not detected yet)`;
  return 'ℹ️ Bot identity: no GitHub App login known (running on a personal token) — the audit log is used to tell bot actions from human ones';
}

/** True when a GitHub login is this bot's own account. */
export function isSelfGithubLogin(login: string | undefined | null): boolean {
  return Boolean(login && identity.githubLogin && login.toLowerCase() === identity.githubLogin.toLowerCase());
}

export type GithubActor =
  | { kind: 'self' }
  | { kind: 'teammate'; login: string; name: string; slackId: string }
  | { kind: 'bot'; login: string } // some OTHER bot (dependabot[bot], github-actions[bot], …)
  | { kind: 'person'; login: string }
  | { kind: 'unknown' };

/** Who is this GitHub login? Me, a teammate, another bot, someone else, or nobody known. */
export function classifyGithubActor(login: string | undefined | null): GithubActor {
  if (!login) return { kind: 'unknown' };
  if (isSelfGithubLogin(login)) return { kind: 'self' };
  const member = config.team.find(m => m.githubUsername.toLowerCase() === login.toLowerCase());
  if (member) return { kind: 'teammate', login, name: member.githubUsername, slackId: member.slackId };
  if (login.endsWith('[bot]')) return { kind: 'bot', login };
  return { kind: 'person', login };
}

import type { GitHubText } from '../registry/vetted';

/** Counts one content-creating request against the outbox's pace, just before it is sent. */
export interface Spend {
  spend(): void;
}

/** An issue as a tracker describes it. Its title and body are a stranger's words. */
export interface ExternalIssue {
  repo: string;
  number: number;
  externalId: string;
  title: string;
  body: string | null;
  state: 'open' | 'closed';
  /** completed | not_planned | duplicate | reopened | null */
  stateReason: string | null;
  labels: string[];
  author: { login: string; association: string | null };
  plusOnes: number;
  url: string;
  updatedAt: string;
  /** Who closed it, when the tracker says (re-fetched before any proposal: security L3, M1). */
  closedBy: string | null;
  /** Upfund made it (its own App), so it is never imported as someone's request. */
  ours: boolean;
  /** The Upfund item named by Upfund's own hidden marker, when the issue carries one. */
  marker: string | null;
}

export interface TrackerPlug {
  kind: string;
  list(repo: string, q: { label: string; since?: string | null }): AsyncIterable<ExternalIssue>;
  get(repo: string, number: number): Promise<ExternalIssue | null>;
  create(repo: string, text: GitHubText, o: { itemId: string; labels: string[]; /** When this issue was first asked for: an earlier attempt can't be older. */ askedAt?: string | null }, w: Spend): Promise<{ number: number; url: string; externalId: string; reused: boolean }>;
  publish(repo: string, number: number, text: GitHubText, o: { itemId: string; commentId: string | null }, w: Spend): Promise<{ commentId: string | null; gone: boolean }>;
  /** Does this person have write access or more? (Only they can close an issue into a proposal: M1.) */
  canWrite(repo: string, login: string): Promise<{ ok: boolean; permission: string }>;
}

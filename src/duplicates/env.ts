/**
 * The Jev key in the server's environment, and its daily cap. The count of calls is kept in the
 * database: a host that stops idle machines restarts often, and a restart must not refill the day.
 */
import { db } from '../db';
import { jevBudget, jevJudge, type DuplicateJudge, type JevBudget } from './judge';

const KEY = 'jev:calls';

/** The cap (JEV_DAILY_CALLS, default 1000) with the calls already spent today. */
export function loadJevBudget(): JevBudget {
  const b = jevBudget(Number(process.env.JEV_DAILY_CALLS) || 1000);
  const row = db.prepare('SELECT value FROM cache WHERE key = ?').get(KEY) as { value: string } | undefined;
  if (row) {
    const { day, used } = JSON.parse(row.value) as { day: string; used: number };
    Object.assign(b, { day, used });
  }
  b.save = ({ day, used }) =>
    void db
      .prepare('INSERT INTO cache (key, value, fetched_at) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, fetched_at = excluded.fetched_at')
      .run(KEY, JSON.stringify({ day, used }), new Date().toISOString());
  return b;
}
let envBudget: JevBudget | undefined;
/** The environment key's budget, shared by every Jev use. */
export const envJevBudget = () => (envBudget ??= loadJevBudget());

let fromEnv: DuplicateJudge | null | undefined;
/** The developer's Jev key from the environment, or null (the keyword tier alone). */
export function judgeFromEnv(): DuplicateJudge | null {
  if (fromEnv !== undefined) return fromEnv;
  const key = process.env.JEV_API_KEY?.trim();
  return (fromEnv = key ? jevJudge({ apiKey: key, budget: envJevBudget() }) : null);
}

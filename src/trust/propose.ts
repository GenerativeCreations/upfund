/**
 * "Vouch for @x" / "Denounce @x": the exact line, the new file and a ready-made commit for the
 * maintainer's agent, which works in the repo anyway. Upfund itself never writes to the repo (its
 * App has no Contents permission). Vouch's own `manage-by-issue` Action is the comment-based
 * alternative, for repos that use it.
 */
import { CoreError } from '../core';
import { isLogin } from '../github/names';
import { cachedList, projectRepo } from './refresh';
import { trustOf } from './settings';
import { applyChange, parseVouchFile, unifiedDiff, writeVouchFile } from './vouchfile';

export const REASON_MAX = 200;

export function proposeVouch(projectId: string, i: { handle: string; action: 'vouch' | 'denounce'; reason?: string }) {
  const handle = i.handle.replace(/^@/, '');
  if (!isLogin(handle)) throw new CoreError(400, 'bad_handle', { hint: 'A GitHub username: letters, digits and single hyphens.' });
  const reason = (i.reason ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, REASON_MAX) || null;
  const p = projectRepo(projectId);
  const s = trustOf(projectId);
  const row = p.repo && !p.private ? cachedList(p.repo) : undefined;
  const found = row?.status === 'found' && row.text !== null;
  // Where the list lives: the file we read, or (for a new one) .github/VOUCHED.td.
  const path = found ? row!.path : '.github/VOUCHED.td';
  const before = found ? row!.text! : p.private && s.pasted ? s.pasted : '';
  const r = applyChange(parseVouchFile(before), { action: i.action, handle, reason });
  const after = writeVouchFile(r.file);
  const verb = i.action === 'vouch' ? 'Vouch for' : 'Denounce';
  const message = `${verb} @${handle}${reason ? `: ${reason}` : ''}`;
  return {
    handle,
    action: i.action,
    outcome: r.outcome,
    line: r.line,
    replaces: r.was,
    repo: p.repo,
    path,
    basedOn: found ? { sha: row!.sha, etag: row!.etag } : p.private && s.pasted ? 'your pasted list' : null,
    newFile: !found && !(p.private && s.pasted),
    diff: r.outcome === 'unchanged' ? '' : unifiedDiff(path, before, after, { created: !found && before === '' }),
    text: after,
    commit: { message, files: [path] },
    next:
      r.outcome === 'unchanged'
        ? `Nothing to change: ${path} already ${i.action === 'vouch' ? 'vouches for' : 'denounces'} @${handle}.`
        : `In the repo, apply the diff to ${path} (or write text to it), then commit it with the message above. Upfund never writes to your repo. If the repo uses Vouch's manage-by-issue Action, a collaborator can instead comment "${i.action} @${handle}${i.action === 'denounce' && reason ? ` ${reason}` : ''}" on an issue.`,
    ...(p.private ? { note: `${p.repo ?? 'The repo'} is private: Upfund can't read its VOUCHED.td (the App has no Contents permission). This is based on ${s.pasted ? 'the list you pasted' : 'an empty list'}; paste the file's current text in Settings → trust so it stays in step.` } : {}),
  };
}

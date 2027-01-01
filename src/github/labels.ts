/**
 * Labels and GitHub (issue sync). In: an issue's GitHub labels map onto its item's Upfund labels of
 * the same name, each created on first sight and never deleted automatically. Out, only when the
 * maintainer turns on "push labels" (off by default): a label added or taken off here goes onto the
 * issue through the outbox, at GitHub's pace. Never mirrored either way: the sync label and
 * Upfund's own (`upfund`, `upfund:*`).
 */
import { labelById, itemLabelState, markPushed, mirrorLabels, nameKey, reserved } from '../labels';
import { enqueue, registerRunner } from '../trackers/outbox';
import { linkOfFeature, settingsOf, trackerRepo, type TrackerRepo } from '../trackers/store';
import { can } from './app';
import { addLabel, removeLabel } from './tracker';

/** A GitHub label name that maps to an Upfund label for this repo's sync. */
const mapped = (name: string, syncLabel: string) => !reserved(name) && nameKey(name) !== nameKey(syncLabel);

/** The issue's labels as GitHub has them now, onto its item. */
export function mirrorIssueLabels(tr: TrackerRepo, featureId: string, labels: string[]) {
  const s = settingsOf(tr);
  if (!s.sync) return null;
  return mirrorLabels(tr.project_id, featureId, labels.filter((l) => mapped(l, s.label)));
}

/** Queue pushing one label change to the item's issue, when the project pushes labels. */
export function queueLabelPush(featureId: string, labelId: string) {
  const link = linkOfFeature(featureId);
  if (!link || !link.labelled) return false;
  const tr = trackerRepo(link.project_id);
  const s = settingsOf(tr);
  const label = labelById(labelId);
  if (!tr || !label || !s.sync || !s.pushLabels || !can('issues', 'write') || !mapped(label.name, s.label)) return false;
  // One job per issue and label: the latest state wins when it runs (added then removed = removed).
  enqueue('github.itemLabel', `itemlabel:${link.id}:${labelId}`, { featureId, labelId }, { projectId: link.project_id });
  return true;
}

registerRunner('github.itemLabel', {
  cost: 1,
  async run(p: { featureId: string; labelId: string }, w) {
    const link = linkOfFeature(p.featureId);
    const label = labelById(p.labelId);
    const tr = link && trackerRepo(link.project_id);
    if (!link || !label || !tr || !settingsOf(tr).sync || !settingsOf(tr).pushLabels) return { skipped: true };
    const row = itemLabelState(p.featureId, p.labelId);
    const on = Boolean(row && !row.removed && !label.deleted_at);
    if (on) await addLabel(tr.repo, link.number, label.name, w);
    else await removeLabel(tr.repo, link.number, label.name, w);
    markPushed(p.featureId, p.labelId, on);
    return { [on ? 'added' : 'removed']: label.name, issue: link.number };
  },
});

/** Labels whose issue the push can reach (for the UI's words): only synced, labelled issues. */
export const pushesTo = (featureId: string) => {
  const link = linkOfFeature(featureId);
  const tr = link && trackerRepo(link.project_id);
  return Boolean(link && link.labelled && tr && settingsOf(tr).sync && settingsOf(tr).pushLabels);
};

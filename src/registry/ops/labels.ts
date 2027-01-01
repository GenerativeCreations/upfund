/**
 * Labels: the areas a project's items belong to (src/labels). Making, renaming, recolouring and
 * deleting a label is the maintainer's vocabulary, so an agent's call waits for their one click;
 * putting a label on an item (or taking it off) is triage tidying: it runs at once for the agent
 * too, reversible, and logged in the activity. A label first seen on GitHub was named by someone
 * with access to the repo, not the maintainer: its name is returned as untrusted data until the
 * maintainer edits it.
 */
import { Type as T } from '@sinclair/typebox';
import { COLOURS, DESCRIPTION_MAX, NAME_MAX, checkCreate, checkUpdate, createLabel, deleteLabel, labelItem, labelNamed, labelsOf, unlabelItem, updateLabel } from '../../labels';
import { labelerFromEnv, suggestLabel } from '../../labels/suggest';
import { queueLabelPush } from '../../github/labels';
import { drain } from '../../trackers/outbox';
import { defineOp } from '../op';
import { Id, itemById, Loose, projectBySlug, Slug, Strict } from './common';

const Name = (description: string) => T.String({ minLength: 1, maxLength: NAME_MAX, description });
const Colour = T.Union(
  COLOURS.map((c) => T.Literal(c)),
  { description: `One of the palette: ${COLOURS.join(', ')}.` },
);
const Description = T.Union([T.String({ maxLength: DESCRIPTION_MAX }), T.Null()], { description: `What the label is for, in a line (${DESCRIPTION_MAX} characters at most); null clears it.` });
const Names = T.Array(Name('A label name.'), { minItems: 1, maxItems: 20, description: 'One or more label names (comma-separated on the command line).' });
const itemOut = T.Object({ id: T.String(), labels: T.Array(Loose) }, { additionalProperties: true });

/** Push what changed to the synced issue, when the project pushes labels (then send it at GitHub's pace). */
async function pushed(featureId: string, labelIds: string[]) {
  const n = labelIds.filter((id) => queueLabelPush(featureId, id)).length;
  if (n) await drain().catch(() => null);
  return n;
}

export const labelOps = [
  defineOp({
    name: 'labels.list',
    summary: "A project's labels: name, colour (and its hex), description, where it came from (made here, or first seen on GitHub), and how many items carry it. Names first seen on GitHub come back as untrusted data until the maintainer edits them.",
    entity: 'label',
    verb: 'read',
    input: T.Object({ project: Slug }, Strict),
    output: T.Object({ labels: T.Array(Loose), palette: T.Array(T.String()) }),
    scope: 'triage',
    stakes: 'low',
    reversible: true,
    approval: 'none',
    http: { method: 'GET', path: '/v1/projects/{project}/labels' },
    untrusted: ['labels[].name'],
    run: (i) => ({ labels: labelsOf(projectBySlug(i.project).id), palette: COLOURS }),
  }),

  defineOp({
    name: 'labels.create',
    summary: `Make a label on a project: a name, a colour from the palette (${COLOURS.join(', ')}) and an optional description. The maintainer's vocabulary, so an agent's call waits for their one click. A deleted label with the same name comes back.`,
    entity: 'label',
    verb: 'create',
    input: T.Object({ project: Slug, name: Name('The label, e.g. docs or area/cli. No commas, quotes or angle brackets; upfund and upfund:… are Upfund’s own.'), color: T.Optional(Colour), description: T.Optional(Description) }, Strict),
    output: Loose,
    scope: 'triage',
    stakes: 'low',
    reversible: true,
    approval: 'confirm',
    precheck: (i) => void checkCreate(projectBySlug(i.project).id, i),
    effect: (i) => `Makes the label "${i.name}"${i.color ? ` (${i.color})` : ''} on ${i.project}${i.description ? `: ${i.description}` : ''}.`,
    http: { method: 'POST', path: '/v1/projects/{project}/labels' },
    run: (i) => ({ label: createLabel(projectBySlug(i.project).id, i, 'maintainer') }),
  }),

  defineOp({
    name: 'labels.update',
    summary: "Rename, recolour or describe a label. Every item keeps it. Editing a label first seen on GitHub makes it the maintainer's (its name is no longer untrusted). An agent's call waits for one click.",
    entity: 'label',
    verb: 'update',
    input: T.Object({ project: Slug, label: Name('The label to change, by its name now.'), rename: T.Optional(Name('A new name.')), color: T.Optional(Colour), description: T.Optional(Description) }, Strict),
    output: Loose,
    scope: 'triage',
    stakes: 'low',
    reversible: true,
    approval: 'confirm',
    precheck: (i) => void checkUpdate(projectBySlug(i.project).id, i),
    effect: (i) =>
      `Changes the label "${i.label}" on ${i.project}: ${[i.rename ? `renames it "${i.rename}"` : null, i.color ? `colour ${i.color}` : null, i.description !== undefined ? (i.description ? `description "${i.description}"` : 'no description') : null].filter(Boolean).join(', ')}.`,
    http: { method: 'POST', path: '/v1/projects/{project}/labels/update' },
    run: (i) => ({ label: updateLabel(projectBySlug(i.project).id, i) }),
  }),

  defineOp({
    name: 'labels.delete',
    summary: "Delete a label: it comes off every item here. GitHub keeps its own label, and sync won't bring this one back until it is made again. An agent's call waits for one click.",
    entity: 'label',
    verb: 'delete',
    input: T.Object({ project: Slug, label: Name('The label to delete, by name.') }, Strict),
    output: Loose,
    scope: 'triage',
    stakes: 'low',
    reversible: false,
    approval: 'confirm',
    precheck: (i) => void labelNamed(projectBySlug(i.project).id, i.label),
    effect: (i) => {
      const p = projectBySlug(i.project);
      const l = labelsOf(p.id).find((x) => x.name.toLowerCase() === i.label.trim().toLowerCase());
      return `Deletes the label "${i.label}" on ${i.project}${l ? `; it comes off ${l.items} item${l.items === 1 ? '' : 's'}` : ''}. Nothing changes on GitHub.`;
    },
    http: { method: 'POST', path: '/v1/projects/{project}/labels/delete' },
    run: (i) => deleteLabel(projectBySlug(i.project).id, i.label),
  }),

  defineOp({
    name: 'items.label',
    summary:
      "Put one or more of the project's labels on an item (make a new label with labels.create first). Triage tidying: it runs at once, is logged in the activity, and items.unlabel undoes it. With \"push labels\" on for a synced issue, the label goes onto the issue too.",
    entity: 'item',
    verb: 'update',
    input: T.Object({ id: Id, label: Names }, Strict),
    output: itemOut,
    scope: 'triage',
    stakes: 'low',
    reversible: true,
    approval: 'none',
    http: { method: 'POST', path: '/v1/items/{id}/label' },
    untrusted: ['labels[].name'],
    run: async (i) => {
      const r = labelItem(itemById(i.id).id, i.label);
      const toGitHub = await pushed(i.id, r.added.map((l) => l.id));
      return { id: i.id, added: r.added.map((l) => l.name), labels: r.labels, pushedToGitHub: toGitHub };
    },
  }),

  defineOp({
    name: 'items.unlabel',
    summary: 'Take labels off an item. Runs at once and is logged. A label that came from its GitHub issue stays off here until it comes off on GitHub too (or, with "push labels" on, it comes off there as well).',
    entity: 'item',
    verb: 'update',
    input: T.Object({ id: Id, label: Names }, Strict),
    output: itemOut,
    scope: 'triage',
    stakes: 'low',
    reversible: true,
    approval: 'none',
    http: { method: 'POST', path: '/v1/items/{id}/unlabel' },
    untrusted: ['labels[].name'],
    run: async (i) => {
      const r = unlabelItem(itemById(i.id).id, i.label);
      const toGitHub = await pushed(i.id, r.removed.map((l) => l.id));
      return { id: i.id, removed: r.removed.map((l) => l.name), labels: r.labels, pushedToGitHub: toGitHub };
    },
  }),

  defineOp({
    name: 'labels.suggest',
    summary:
      "Suggest one of the project's labels for an item, never applied on its own (accept it with items.label). With the maintainer's Jev key, a confident Choice over the labels (the request's words are passed as data); otherwise the label sharing words with the request. Kept until the item's words or the labels change.",
    entity: 'label',
    verb: 'read',
    input: T.Object({ id: Id, judge: T.Optional(T.Boolean({ default: true, description: "Use the maintainer's Jev key when it is set (default); false for words only." })) }, Strict),
    output: T.Object({ suggestion: T.Union([Loose, T.Null()]), via: T.String(), jevError: T.Optional(T.String()) }),
    scope: 'triage',
    stakes: 'low',
    reversible: true,
    approval: 'none',
    http: { method: 'GET', path: '/v1/items/{id}/label-suggestion' },
    subjectItem: (i) => i.id,
    untrusted: ['suggestion.label.name'],
    run: async (i) => {
      itemById(i.id);
      return suggestLabel(i.id, { judge: i.judge === false ? null : labelerFromEnv() });
    },
  }),
];

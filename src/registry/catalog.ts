/**
 * The catalog: every operation this deployment offers, in one list. Other lanes add theirs by
 * appending a module here (Lane A: the passkey approve step as an `ownerOnly` op on its own
 * route, the funding config section; Lane C: votes and duplicate operations).
 */
import { FormatRegistry } from '@sinclair/typebox';
import { registerOps, allOps } from './invoke';
import { boardOps } from './ops/board';
import { configOps } from './ops/config';
import { inboxOps } from './ops/inbox';
import { itemOps } from './ops/items';
import { ownerOps } from './ops/owner';
import { projectOps } from './ops/projects';
import { githubOps } from './ops/github';
import { triageOps } from './ops/triage';
import { searchOps } from './ops/search';
import { labelOps } from './ops/labels';
import { trustOps } from './ops/trust';
import { agentOps } from './ops/agents';
import { companyOps } from './ops/company';
import { poolOps } from './ops/pools';
import { claimOps } from './ops/claims';
import { remixOps } from './ops/remixes';
import { paymentOps } from './ops/payments';

if (!FormatRegistry.Has('date-time')) FormatRegistry.Set('date-time', (v) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(v) && !Number.isNaN(Date.parse(v)));

if (!allOps().length) registerOps([...projectOps, ...boardOps, ...itemOps, ...searchOps, ...triageOps, ...configOps, ...inboxOps, ...ownerOps, ...githubOps, ...labelOps, ...trustOps, ...agentOps, ...companyOps, ...poolOps, ...claimOps, ...remixOps, ...paymentOps]);

export { allOps, opByName } from './invoke';

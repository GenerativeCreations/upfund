/**
 * The four lifecycle rules, as the defaults for each project's funding settings. A project may set
 * its own; either way the values are frozen onto a request when it is accepted (model.ts Terms).
 * test/core-policy.test.ts pins today's defaults.
 */

/** 1. FUNDER CANCELS. 'before_charge': one click, any time before the charge, nothing charged. */
export const FUNDER_CANCEL: 'before_charge' | 'never' = 'before_charge';

/**
 * 2. DEADLINE EXTENSION. 'keep_and_notify': every current funder is told, with a one-click cancel
 * link, and a pledge moves to the new date only once its funder was told. 'release_all': extending
 * releases every pledge. 'forbid': no extensions.
 */
export const DEADLINE_EXTENSION: 'keep_and_notify' | 'release_all' | 'forbid' = 'keep_and_notify';

/**
 * 3. SHIPPED AFTER THE DEADLINE. false: a pledge is charged only if the request ships on or before
 * that pledge's deadline; a late ship charges nobody. true: a late ship also charges pledges not
 * yet released (and would need new consent wording in terms.ts).
 */
export const LATE_SHIP_CHARGES: boolean = false;

/**
 * 4. GOAL NOT REACHED. false: the goal is a price signal. true: shipping below it releases all. Card
 * pledges and the company promises the maintainer accepted count toward it (Terms.goalCountsPromises).
 */
export const GOAL_ALL_OR_NOTHING: boolean = false;

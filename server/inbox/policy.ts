/**
 * The R1 transition table as data. O = owner, P = planner token, W = write token,
 * R = read token. A rule other than 'yes'/'no' is a condition checked by the action.
 * complete / reopen / reparent / delete / seen are never granted to any token scope.
 */
export type Scope = 'read' | 'write' | 'planner';
export type ActorKind = 'owner' | Scope;

export type Actor =
  | { kind: 'owner'; name: string }
  | { kind: 'agent'; name: string; scope: Scope };

export const actorKind = (a: Actor): ActorKind => (a.kind === 'owner' ? 'owner' : a.scope);

export type Action =
  | 'create_macro' | 'create_micro' | 'complete' | 'reopen' | 'flag_ready' | 'unflag_ready'
  | 'claim' | 'release' | 'assign' | 'set_priority' | 'set_due' | 'edit'
  | 'add_note' | 'add_link' | 'reparent' | 'delete' | 'seen';

export type Rule =
  | 'yes' | 'no'
  | 'if_assignee'      // only if the actor is the item's assignee
  | 'any_wip'          // any wip item
  | 'own_flag'         // only a flag the actor set
  | 'own_claim'        // only the actor's own claim
  | 'own_items'        // only items the actor created
  | 'at_creation';     // only as part of create_macro, never afterwards

export const TRANSITIONS: Readonly<Record<Action, Readonly<Record<ActorKind, Rule>>>> = {
  create_macro: { owner: 'yes', planner: 'yes', write: 'yes', read: 'no' },
  create_micro: { owner: 'yes', planner: 'yes', write: 'no', read: 'no' },
  complete:     { owner: 'yes', planner: 'no', write: 'no', read: 'no' },
  reopen:       { owner: 'yes', planner: 'no', write: 'no', read: 'no' },
  flag_ready:   { owner: 'yes', planner: 'if_assignee', write: 'if_assignee', read: 'no' },
  unflag_ready: { owner: 'yes', planner: 'any_wip', write: 'own_flag', read: 'no' },
  claim:        { owner: 'no', planner: 'yes', write: 'yes', read: 'no' },
  release:      { owner: 'yes', planner: 'any_wip', write: 'own_claim', read: 'no' },
  assign:       { owner: 'yes', planner: 'yes', write: 'no', read: 'no' },
  set_priority: { owner: 'yes', planner: 'yes', write: 'no', read: 'no' },
  set_due:      { owner: 'yes', planner: 'yes', write: 'at_creation', read: 'no' },
  edit:         { owner: 'yes', planner: 'own_items', write: 'own_items', read: 'no' },
  add_note:     { owner: 'yes', planner: 'yes', write: 'yes', read: 'no' },
  add_link:     { owner: 'yes', planner: 'yes', write: 'yes', read: 'no' },
  reparent:     { owner: 'no', planner: 'no', write: 'no', read: 'no' },
  delete:       { owner: 'no', planner: 'no', write: 'no', read: 'no' },
  seen:         { owner: 'yes', planner: 'no', write: 'no', read: 'no' },
};

export const ruleFor = (action: Action, actor: Actor): Rule => TRANSITIONS[action][actorKind(actor)];

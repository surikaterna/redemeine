import { checkedJoinMembershipKey, JoinTurnBudget, joinMembershipKey, ProjectionJoinCapacityError,
  type ProjectionJoinSource } from '@redemeine/projection-runtime-core';

type Links = readonly ProjectionJoinSource[];
type Scope = { name: string; generation: string };

function mergeLinks(current: Links, additions: Links, setMode: boolean): Links {
  const key = ({ aggregateType, aggregateId }: ProjectionJoinSource) => setMode
    ? joinMembershipKey(aggregateType, aggregateId) : `${aggregateType}\u0000${aggregateId}`;
  const links = new Map(current.map((link) => [key(link), link]));
  for (const link of additions) links.set(key(link), link);
  return [...links.values()];
}

export function checkLinkBudget(links: Links, { name, generation }: Scope): void {
  const budget = new JoinTurnBudget();
  for (const link of links) budget.add(checkedJoinMembershipKey(name, generation, link.aggregateType, link.aggregateId));
}

export class ProjectionSnapshotDiscovery {
  links: Links;
  private required: Links;

  constructor(private readonly initial: Links, private readonly scope: Scope, private readonly setMode: boolean, public enabled: boolean) {
    this.links = this.required = initial;
  }

  get hasSiblingLinks(): boolean { return this.links.length > this.required.length; }

  withoutSiblings(): void {
    this.links = this.required;
    this.enabled = false;
  }

  reset(): void { this.links = this.required = this.initial; }

  expand(required: Links, siblings: Links = []): void {
    const next = mergeLinks(this.required, required, this.setMode);
    if (this.setMode) checkLinkBudget(next, this.scope);
    this.links = this.enabled ? this.includeSiblings(next, siblings) : next;
    this.required = next;
  }

  private includeSiblings(required: Links, siblings: Links): Links {
    if (!this.hasSiblingLinks && siblings.length === 0) return required;
    const links = mergeLinks(mergeLinks(this.links, required, true), siblings, true);
    if (links.length === required.length) return required;
    try {
      checkLinkBudget(links, this.scope);
      return links;
    } catch (error) {
      if (!(error instanceof ProjectionJoinCapacityError)) throw error;
      return required;
    }
  }
}

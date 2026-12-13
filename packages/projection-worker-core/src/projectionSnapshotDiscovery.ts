import { checkedJoinMembershipKey, JoinTurnBudget, joinMembershipKey, ProjectionJoinCapacityError,
  type ProjectionJoinSource } from '@redemeine/projection-runtime-core';

type Links = readonly ProjectionJoinSource[];
type Scope = { name: string; generation: string };

// Only charge extra growth passes beyond the original retry allowance.
const EXTRA_DISCOVERY_MS = 5_000;

export class ExtraDiscoveryTime {
  private elapsed = 0;

  charge(startedAt: number | undefined): boolean {
    if (startedAt !== undefined) this.elapsed += performance.now() - startedAt;
    return this.elapsed < EXTRA_DISCOVERY_MS;
  }
}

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

  expand(required: Links, siblings: Links = []): boolean {
    const next = mergeLinks(this.required, required, this.setMode);
    if (this.setMode) checkLinkBudget(next, this.scope);
    const grew = this.setMode && next.length > this.required.length;
    this.links = this.enabled ? this.includeSiblings(next, siblings) : next;
    this.required = next;
    return grew;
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

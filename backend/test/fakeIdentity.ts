/**
 * A stub identity provider. The registry's values live here so a test can make
 * them disagree with what the user typed, which is the B-6.4 case that matters.
 */
import type {
  IdentityKind, IdentityProvider, IdentityRecord,
} from "../src/providers/identity.ts";

export class FakeIdentityProvider implements IdentityProvider {
  readonly name = "fake-identity";

  /** What the registry holds. */
  record: IdentityRecord = {
    found: true,
    firstName: "Adaeze",
    lastName: "Okonkwo",
    middleName: "Ngozi",
    dateOfBirth: "1994-03-17",
    providerRef: "idv-0001",
  };

  /** Set to make the lookup throw, like a provider outage. */
  failing = false;

  readonly lookups: Array<{ kind: IdentityKind; identifier: string }> = [];

  async lookup(kind: IdentityKind, identifier: string): Promise<IdentityRecord> {
    this.lookups.push({ kind, identifier });
    if (this.failing) throw new Error("identity provider timed out");
    return this.record;
  }
}

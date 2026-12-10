/**
 * The identity provider port. Spec: B-3.1, B-6.3, B-12.1 (Dojah or Smile ID,
 * still an open decision); handoff 6.1, 3.1.
 *
 * The shape of `IdentityRecord` is the security-relevant part. What comes back
 * is the registry's own name and date of birth, and B-6.4 forbids any of it
 * reaching the client. Keeping it in a type that never leaves the comparison
 * function is what makes that rule easy to keep.
 */
export type IdentityKind = "bvn" | "nin";

export interface IdentityRecord {
  readonly found: boolean;
  readonly firstName?: string | undefined;
  readonly lastName?: string | undefined;
  readonly middleName?: string | undefined;
  /** ISO date, as the registry holds it. */
  readonly dateOfBirth?: string | undefined;
  readonly providerRef?: string | undefined;
  readonly reason?: string | undefined;
}

export interface IdentityProvider {
  readonly name: string;
  /** handoff 6.1: BVN or NIN plus date of birth, checked against the registry. */
  lookup(kind: IdentityKind, identifier: string): Promise<IdentityRecord>;
}

/**
 * Tier 1 verification. Spec: M-2.6, M-4.4.
 *
 * The rule that matters here is about the **reply**, not the request: on a
 * mismatch the server blocks the account and the app must show "we could not
 * verify these details" and a route to support — never a name, a date of
 * birth, or a hint about which field disagreed. Anything echoed back from an
 * identity record is a confirmation oracle for someone holding a stolen BVN.
 */
import { api } from "./client";

export type IdentityKind = "bvn" | "nin";

export interface Verified {
  readonly verified: true;
  readonly tier: number;
}

export const submitIdentity = (args: {
  kind: IdentityKind;
  identifier: string;
  firstName: string;
  lastName: string;
  /** `YYYY-MM-DD`. */
  dateOfBirth: string;
  idempotencyKey: string;
}): Promise<Verified> => api.post<Verified>("/kyc/bvn", {
  idempotencyKey: args.idempotencyKey,
  body: {
    kind: args.kind,
    identifier: args.identifier,
    firstName: args.firstName,
    lastName: args.lastName,
    dateOfBirth: args.dateOfBirth,
  },
});

/** `22212345678` -> `221****5678`, the moment it is shown back (M-7.2). */
export const maskIdentifier = (value: string): string =>
  value.length < 8 ? "*".repeat(value.length)
    : `${value.slice(0, 3)}${"*".repeat(value.length - 7)}${value.slice(-4)}`;

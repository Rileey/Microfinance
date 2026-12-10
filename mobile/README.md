# Wallet — mobile client

React Native on Expo. Android first, iOS after: most of the people this is for
are on a cheap Android phone on a slow network, and that is the device every
decision here is made against.

Spec: `DevDocs/MOBILE_DEV_SPEC.md`. Every file's header names the items it
implements; §1.4 of that document says what is built and what is deliberately
not.

## Running it

The app talks to the backend in `../backend`, which must be running.

```bash
# 1. the API, with sandbox providers standing in for the partners
cd ../backend
AUTH_TOKEN_SECRET=at-least-32-characters-of-local-secret \
WEBHOOK_SECRET=local-webhook-secret PRIVACY_POLICY_VERSION=2026-01-01 \
DATABASE_URL=postgres://localhost:5432/wallet_dev npm run start:sandbox

# 2. the app
cd ../mobile
npm install
npx expo start
```

Then open the project in Expo Go — scan the QR code on a phone, or press `a`
for an Android emulator and `i` for an iOS simulator.

**Signing up against the sandbox.** The OTP is printed to the API's own output
as `[sandbox sms]`; there is no SMS. The sandbox identity provider knows
exactly one person, so a BVN or NIN verifies only with these details:

| Field | Value |
|---|---|
| BVN or NIN | any 11 digits — but **not** ending `9` or `0` |
| First name | `Sandbox` |
| Last name | `Tester` |
| Date of birth | `1990-01-01` |

An identifier ending in `9` answers as somebody else, so the mismatch path can
be walked deliberately; one ending in `0` is not found at all.

**The API URL is not written down anywhere.** In development it is Metro's own
host on port 3000: if the phone can load the JS bundle it can reach the laptop,
so the address Metro served from is by definition the right one. A phone on the
office Wi-Fi works with no edit to any file. To point somewhere else — a
tunnel, a colleague's machine — set `EXPO_PUBLIC_API_URL`:

```bash
EXPO_PUBLIC_API_URL=http://10.0.0.7:3000 npx expo start
```

Home's **Development** card and the Connection screen behind the activity icon
both show the resolved URL and whether the server answered. If it says it
cannot connect: the API is not running, or the phone and the laptop are on
different networks (a guest VLAN will do it).

## Checks

```bash
npm run typecheck   # tsc --noEmit
npm test            # node --test, no simulator needed
npm run lint        # includes the M-3.3 hard-coded colour rule
npm run verify      # typecheck + test
```

The tests are Node's own runner over the TypeScript source: no simulator, no
Jest, no transform. They cover the parts where a mistake is silent — money
formatting, phone normalisation, the PIN and password rules, the lint rule that
guards the theme, and the session manager's "six 401s cause one refresh"
(`M-9.5`), which is the kind of thing that works on a desk and fails on a
train. Component and flow tests arrive with the screens that need them
(`M-9.2` onward).

`npx expo export --platform android` is the only check that compiles every
screen. Dev bundling is lazy, so a running Metro proves nothing about a route
nobody has opened yet.

Node resolves the app's extensionless imports through `scripts/ts-resolver.mjs`,
a ~20-line hook. Metro requires `./foo` and Node requires `./foo.ts`; writing
one style in the files tests touch and another in the rest is the sort of split
that quietly decides which code gets tested.

## Layout

| Path | What lives there |
|---|---|
| `src/theme/theme.ts` | **Every** colour, space, size and radius. Nothing else may name one. |
| `src/money/naira.ts` | The only place kobo becomes text, or text becomes kobo. |
| `src/api/config.ts` | Which server this build calls. |
| `src/api/client.ts` | The only code that makes a network call. |
| `src/api/errors.ts` | Server error code → the sentence the user reads. |
| `src/api/device.ts` | This installation's fingerprint, in the Keychain / Keystore. |
| `src/auth/phone.ts` | One canonical form for a Nigerian number. |
| `src/auth/sessionManager.ts` | The session rules: one refresh per 401, never a loop. |
| `src/auth/session.ts` | That manager, given the Keychain and the real endpoint. |
| `src/hooks/useRequest.ts` | Loading, error and retry, once, for every screen. |
| `src/payments/intent.ts` | One payment, and its idempotency key. |
| `src/payments/submit.ts` | What a PIN submission means. The money rules live here. |
| `src/components/` | The shared pieces screens are assembled from. |
| `src/app/` | Routes. Every file here is a screen; `_layout.tsx` files are navigators. |

Nothing outside `src/app/` imports from `expo-router`, and nothing outside
`src/api/` calls `fetch`.

## Rules that are enforced, not documented

- **No hard-coded colour.** `npm run lint` fails on a hex or `rgba()` anywhere
  but `src/theme/`. A designer must be able to restyle this app by editing one
  file; that only stays true if going round it breaks the build (`M-3.3`).
- **No money in a float.** `formatNaira` throws on a fractional kobo rather
  than rounding it away (`M-0.4`).
- **No raw server text on a screen.** Error copy is looked up by code; a
  message, status or provider string from the server never reaches a user
  (`M-2.23`).
- **A timeout is not a failure.** It raises `UnknownOutcomeError`, separately
  from `OfflineError`, because a write that timed out may have moved money
  (`M-2.21`). Nothing retries it automatically.
- **No secrets.** Anything shipped in the bundle is public, `EXPO_PUBLIC_`
  values included. The app holds no provider key and talks to no provider
  (`M-0.2`, `M-0.3`).
- **One refresh per 401.** Concurrent 401s share a single rotation. Six
  rotations of the same family would look like a stolen refresh token to the
  server (`TOKEN_REUSED`), so racing refreshes do not waste a call — they sign
  the user out (`M-2.25`, `M-9.5`).
- **A credential is never stored.** The app keeps the session the server
  returned, not the password or the PIN that earned it (`M-4.3`).

## The money flows

All four — airtime and data, electricity, cable TV, transfer — end at the same
confirm-and-PIN screen (`/confirm`) and the same result screen (`/result`).
That screen is built once; the flows differ only in what they put into a
`PaymentIntent`.

Three rules are enforced in `src/payments/` rather than in the screen, because
a rule that can only be checked by tapping a phone is a rule the next refactor
breaks:

- **A timeout is pending, not failed.** It may have gone through. The copy says
  so, promises no refund, and nothing resubmits on its own.
- **A double tap is one request**, guarded by a closure rather than React state
  — the second tap lands before a state update has rendered.
- **One idempotency key per intent**, made when the user commits and reused for
  every retry of *that* payment. "Try again" on a failure goes back to the form
  and makes a new one.

Electricity and cable TV cannot reach the amount field until the biller
confirms who the meter or smartcard belongs to, and a transfer cannot be sent
without the `enquiryId` from name enquiry. Both are the user's one chance to
notice a transposed digit.

## What is not here yet

Each for a stated reason in `DevDocs/MOBILE_DEV_SPEC.md` §1.4: KYC tiers 2 and
3, shareable receipts, saved beneficiaries, push, biometrics, certificate
pinning, Sentry, a live support channel, and a fee shown before the payment —
that last one waits on a backend quote endpoint (`B-6.69`), and until it exists
the confirm screen says the fee is confirmed on the receipt rather than
inventing a number.

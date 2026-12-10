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

The tests are Node's own runner over the TypeScript source. They cover the
pure parts — money formatting, and the lint rule that guards the theme — which
is everything that can be tested without a device. Component and flow tests
arrive with the screens that need them (`M-9.2` onward).

## Layout

| Path | What lives there |
|---|---|
| `src/theme/theme.ts` | **Every** colour, space, size and radius. Nothing else may name one. |
| `src/money/naira.ts` | The only place kobo becomes text, or text becomes kobo. |
| `src/api/config.ts` | Which server this build calls. |
| `src/api/client.ts` | The only code that makes a network call. |
| `src/api/errors.ts` | Server error code → the sentence the user reads. |
| `src/api/device.ts` | This installation's fingerprint, in the Keychain / Keystore. |
| `src/hooks/useRequest.ts` | Loading, error and retry, once, for every screen. |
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

## What is not here yet

Sign-up, sign-in and every money screen. They arrive together, because all four
purchase flows end at the one confirm-and-PIN screen (`M-4.10`) and none of them
work without a session. The quick actions on Home are visibly disabled rather
than hidden, so the app never opens a screen that cannot do anything.

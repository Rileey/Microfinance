/**
 * The endpoint table. Spec: B-6.41 to B-6.58; handoff 6.6.
 *
 * Each handler reads the request, calls one action, and shapes the reply.
 * Nothing here decides anything about money: the rules live in the modules
 * these call, which is what `skills-main/code-structure` asks for and what
 * makes the HTTP layer replaceable.
 */
import type { PoolClient } from "pg";
import { requestVirtualAccount, provisioningStatus } from "../accounts/provisioning.ts";
import { changePassword, changePin, confirmDevice, login, register, startSignup, verifySignupOtp } from "../auth/signup.ts";
import { verifyPin } from "../auth/credentials.ts";
import { listDevices } from "../auth/devices.ts";
import { rotateSession } from "../auth/tokens.ts";
import type { OtpSender } from "../auth/otp.ts";
import { buyBill, requiresVerification } from "../bills/purchase.ts";
import { readCatalog } from "../bills/catalog.ts";
import { verifyBillCustomer } from "../bills/verify.ts";
import { submitIdentity } from "../kyc/identity.ts";
import { kobo, type Kobo } from "../money/kobo.ts";
import { getProfile, getWallet } from "../profile/me.ts";
import type { BillService, BillsProvider } from "../providers/bills.ts";
import type { IdentityKind, IdentityProvider } from "../providers/identity.ts";
import type { TransfersProvider } from "../providers/transfers.ts";
import { getReceipt, listTransactions } from "../transactions/history.ts";
import { saveBeneficiaryFromTransfer, listBeneficiaries } from "../transfers/beneficiaries.ts";
import { resolveAccountName } from "../transfers/nameEnquiry.ts";
import { cancelHeldTransfer, sendTransfer } from "../transfers/send.ts";
import { receiveWebhook } from "../webhooks/receiver.ts";
import type { AccountsProvider } from "../providers/types.ts";
import { BadRequest } from "./envelope.ts";
import { Router, type RequestContext, type Route } from "./router.ts";

export interface Dependencies {
  readonly accounts: AccountsProvider;
  readonly bills: BillsProvider;
  readonly transfers: TransfersProvider;
  readonly identity: IdentityProvider;
  readonly sms: OtpSender;
  /** B-2.6: recorded with every consent event. */
  readonly privacyPolicyVersion: string;
}

/** --------------------------------------------------------- input reading */

function str(context: RequestContext, field: string, max = 200): string {
  const value = context.body[field];
  if (typeof value !== "string" || value.trim() === "") {
    throw new BadRequest("FIELD_REQUIRED", `${field} is required`);
  }
  if (value.length > max) {
    throw new BadRequest("FIELD_TOO_LONG", `${field} is too long`);
  }
  return value.trim();
}

function optionalStr(context: RequestContext, field: string): string | undefined {
  const value = context.body[field];
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

/**
 * Money arrives as an integer number of kobo and is read as one. A string or a
 * float is refused rather than coerced: B-0.4 keeps money integral everywhere,
 * and silently accepting `1000.5` is how a half-kobo enters a ledger.
 */
function amount(context: RequestContext, field = "amountKobo"): Kobo {
  const value = context.body[field];
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new BadRequest("INVALID_AMOUNT",
      `${field} must be a positive whole number of kobo`);
  }
  return kobo(value);
}

/**
 * A date from the query string. `new Date("garbage")` is an Invalid Date, and
 * handing one to Postgres is a 500 for what is plainly a bad request: the
 * client asked for something malformed and deserves to be told so.
 */
function queryDate(context: RequestContext, field: string): Date | undefined {
  const raw = context.query.get(field);
  if (raw === null || raw === "") return undefined;
  const value = new Date(raw);
  if (Number.isNaN(value.getTime())) {
    throw new BadRequest("INVALID_DATE", `${field} is not a date`);
  }
  return value;
}

const service = (value: string): BillService => {
  if (!["airtime", "data", "electricity", "tv"].includes(value)) {
    throw new BadRequest("INVALID_SERVICE", "unknown bill service");
  }
  return value as BillService;
};

/** The session a route declared `auth: true` is guaranteed to have. */
function session(context: RequestContext) {
  if (!context.session) throw new Error("route is not authenticated");
  return context.session;
}

/** --------------------------------------------------------------- the table */

export function buildRouter(deps: Dependencies): Router {
  const routes: Route[] = [
    /**
     * Liveness, for a client that wants to prove it can reach this process
     * before it asks a user for anything (MOBILE M-1.9). It runs the same
     * `select 1` every other route's transaction would, so a reply means the
     * database answered too -- a health check that only proves the HTTP
     * listener is up is the kind that stays green through an outage.
     *
     * It returns nothing about the deployment: no version, no provider mode,
     * no hostname. This endpoint is unauthenticated, so it is a free read for
     * anyone who finds the port.
     */
    {
      method: "GET", path: "/health", auth: false,
      async handle(_context, client) {
        await client.query("select 1");
        return { body: { status: "ok" } };
      },
    },

    // ---- B-6.41 to B-6.45: getting in -----------------------------------
    {
      method: "POST", path: "/auth/otp/send", auth: false,
      async handle(context, client) {
        const issued = await startSignup(
          client, deps.sms, str(context, "phone", 20), context.ip);
        return {
          status: 202,
          body: { expiresAt: issued.expiresAt, resendsLeft: issued.resendsLeft },
        };
      },
    },
    {
      method: "POST", path: "/auth/otp/verify", auth: false,
      async handle(context, client) {
        const verified = await verifySignupOtp(
          client, str(context, "phone", 20), str(context, "code", 10));
        return { body: verified };
      },
    },
    {
      method: "POST", path: "/auth/register", auth: false, idempotent: true,
      async handle(context, client) {
        const registered = await register(client, {
          signupToken: str(context, "signupToken", 100),
          password: str(context, "password", 200),
          pin: str(context, "pin", 10),
          deviceKey: str(context, "deviceKey", 200),
          deviceName: optionalStr(context, "deviceName"),
        });
        return {
          status: 201,
          body: { userId: registered.userId, ...registered.tokens },
        };
      },
    },
    {
      method: "POST", path: "/auth/login", auth: false,
      async handle(context, client) {
        const result = await login(client, deps.sms, {
          phone: str(context, "phone", 20),
          password: str(context, "password", 200),
          deviceKey: str(context, "deviceKey", 200),
          deviceName: optionalStr(context, "deviceName"),
          requestIp: context.ip,
        });

        if (result.outcome === "device_otp_required") {
          // 200, not an error: nothing is wrong. The client shows an OTP screen.
          return {
            body: {
              outcome: "device_otp_required",
              expiresAt: result.otp.expiresAt,
              resendsLeft: result.otp.resendsLeft,
            },
          };
        }
        return { body: { outcome: "session", userId: result.userId, ...result.tokens } };
      },
    },
    {
      method: "POST", path: "/auth/device/confirm", auth: false,
      async handle(context, client) {
        const confirmed = await confirmDevice(
          client, str(context, "phone", 20), str(context, "code", 10),
          str(context, "deviceKey", 200));
        return { body: confirmed };
      },
    },
    {
      method: "POST", path: "/auth/refresh", auth: false,
      async handle(context) {
        const tokens = await rotateSession(str(context, "refreshToken", 200));
        return { body: tokens };
      },
    },

    // ---- B-6.46 to B-6.49: who the user is -------------------------------
    {
      method: "POST", path: "/kyc/bvn", auth: true, idempotent: true,
      async handle(context) {
        const me = session(context);
        const kind = str(context, "kind", 10) as IdentityKind;
        if (kind !== "bvn" && kind !== "nin") {
          throw new BadRequest("INVALID_KIND", "kind must be bvn or nin");
        }
        // Not the request's transaction: submitIdentity owns its own, so the
        // consent record and the mismatch evidence survive a rejection.
        const result = await submitIdentity(deps.identity, {
          userId: me.userId,
          kind,
          identifier: str(context, "identifier", 20),
          firstName: str(context, "firstName", 100),
          lastName: str(context, "lastName", 100),
          dateOfBirth: str(context, "dateOfBirth", 30),
          originRequestId: context.requestId,
        }, {
          purpose: "identity verification for a tier 1 wallet",
          lawfulBasis: "legal obligation (CBN KYC) and contract performance",
          policyVersion: deps.privacyPolicyVersion,
          requestIp: context.ip,
        });
        return { body: result };
      },
    },
    {
      method: "GET", path: "/me", auth: true,
      async handle(context, client) {
        const profile = await getProfile(client, session(context).userId);
        if (!profile) throw new BadRequest("NOT_FOUND", "no such account");
        return { body: profile };
      },
    },
    {
      method: "GET", path: "/wallet", auth: true,
      async handle(context, client) {
        return { body: await getWallet(client, session(context).userId) };
      },
    },
    {
      method: "POST", path: "/wallet/account", auth: true, idempotent: true,
      async handle(context, client) {
        // B-6.8: lets a user whose provisioning failed ask again, without
        // anything about their tier changing.
        const me = session(context);
        await requestVirtualAccount(client, me.userId, context.requestId);
        return { status: 202, body: await provisioningStatus(client, me.userId) ?? {} };
      },
    },
    {
      method: "GET", path: "/devices", auth: true,
      async handle(context, client) {
        return { body: { devices: await listDevices(client, session(context).userId) } };
      },
    },
    {
      method: "POST", path: "/me/pin", auth: true, idempotent: true,
      async handle(context, client) {
        const me = session(context);
        // The current PIN authorises the change. Without this, a stolen access
        // token is enough to lock the owner out of their own money.
        await verifyPin(me.userId, str(context, "currentPin", 10), me.deviceId);
        await changePin(client, me.userId, str(context, "newPin", 10));
        return { status: 204, body: {} };
      },
    },
    {
      method: "POST", path: "/me/password", auth: true, idempotent: true,
      async handle(context, client) {
        const me = session(context);
        await verifyPin(me.userId, str(context, "pin", 10), me.deviceId);
        await changePassword(client, me.userId, str(context, "newPassword", 200));
        return { status: 204, body: {} };
      },
    },

    // ---- B-6.50 to B-6.54: spending and history --------------------------
    {
      method: "GET", path: "/transactions", auth: true,
      async handle(context, client) {
        const page = await listTransactions(client, session(context).userId, {
          limit: context.query.has("limit")
            ? Number(context.query.get("limit")) : undefined,
          cursor: context.query.get("cursor") ?? undefined,
          type: context.query.get("type") ?? undefined,
          from: queryDate(context, "from"),
          to: queryDate(context, "to"),
        });
        return { body: page };
      },
    },
    {
      method: "GET", path: "/transactions/:id", auth: true,
      async handle(context, client) {
        const receipt = await getReceipt(
          client, session(context).userId, context.params.id!);
        // Indistinguishable from "does not exist", on purpose.
        if (!receipt) throw new BadRequest("NOT_FOUND", "no such transaction");
        return { body: receipt };
      },
    },
    {
      method: "GET", path: "/bills/catalog", auth: true,
      async handle(context, client) {
        const catalog = await readCatalog(
          client, deps.bills,
          service(context.query.get("service") ?? "airtime"),
          context.query.get("biller") ?? undefined);
        return { body: catalog };
      },
    },
    {
      method: "POST", path: "/bills/verify", auth: true,
      async handle(context, client) {
        const chosen = service(str(context, "service", 20));
        if (!requiresVerification(chosen)) {
          throw new BadRequest("NO_VERIFY_STEP",
            `${chosen} has no verify step`);
        }
        return {
          body: await verifyBillCustomer(client, deps.bills, chosen,
            str(context, "biller", 50), str(context, "customerRef", 50)),
        };
      },
    },
    {
      method: "POST", path: "/bills/purchase", auth: true, idempotent: true,
      async handle(context) {
        const me = session(context);
        // Not inside the request transaction: buyBill owns its own, because the
        // aggregator call must not happen while a wallet row is locked.
        return {
          body: await buyBill(deps.bills, {
            userId: me.userId,
            service: service(str(context, "service", 20)),
            biller: str(context, "biller", 50),
            customerRef: str(context, "customerRef", 50),
            amountKobo: amount(context),
            planCode: optionalStr(context, "planCode"),
            idempotencyKey: context.idempotencyKey!,
            pin: str(context, "pin", 10),
            // From the session, never the body: a client that could name its
            // own device could name a trusted one (B-7.5).
            deviceId: me.deviceId,
            // B-8.17: the requery worker that finishes this purchase logs the
            // request that started it.
            originRequestId: context.requestId,
          }),
        };
      },
    },

    // ---- B-6.55 to B-6.57: transfers -------------------------------------
    {
      method: "GET", path: "/banks", auth: true,
      async handle() {
        return { body: { banks: await deps.transfers.banks() } };
      },
    },
    {
      method: "POST", path: "/transfers/name-enquiry", auth: true,
      async handle(context, client) {
        const resolved = await resolveAccountName(
          client, deps.transfers, session(context).userId,
          str(context, "bankCode", 10), str(context, "accountNumber", 20));
        return { body: resolved };
      },
    },
    {
      method: "POST", path: "/transfers", auth: true, idempotent: true,
      async handle(context) {
        const me = session(context);
        return {
          body: await sendTransfer(deps.transfers, {
            userId: me.userId,
            bankCode: str(context, "bankCode", 10),
            accountNumber: str(context, "accountNumber", 20),
            amountKobo: amount(context),
            enquiryId: str(context, "enquiryId", 100),
            idempotencyKey: context.idempotencyKey!,
            narration: optionalStr(context, "narration"),
            pin: str(context, "pin", 10),
            deviceId: me.deviceId,
            originRequestId: context.requestId,
          }),
        };
      },
    },
    {
      method: "POST", path: "/transfers/:id/cancel", auth: true, idempotent: true,
      async handle(context, client) {
        const cancelled = await cancelHeldTransfer(
          client, session(context).userId, context.params.id!);
        if (!cancelled) {
          throw new BadRequest("NOT_CANCELLABLE",
            "that transfer is not waiting to be sent");
        }
        return { body: cancelled };
      },
    },
    {
      method: "GET", path: "/beneficiaries", auth: true,
      async handle(context, client) {
        return {
          body: {
            beneficiaries: await listBeneficiaries(client, session(context).userId),
          },
        };
      },
    },
    {
      method: "POST", path: "/beneficiaries", auth: true, idempotent: true,
      async handle(context, client) {
        const saved = await saveBeneficiaryFromTransfer(
          client, session(context).userId, str(context, "transferId", 100));
        if (!saved) {
          throw new BadRequest("NOT_SAVEABLE",
            "that transfer is not yours or has not completed");
        }
        return { status: 201, body: saved };
      },
    },

    // ---- B-6.58: the partner's webhook -----------------------------------
    {
      method: "POST", path: "/webhooks/:provider", auth: false,
      async handle(context, client) {
        const signature = context.headers["x-provider-signature"];
        const outcome = await receiveWebhook(client, deps.accounts, {
          // The bytes as sent: see RequestContext.rawBody (B-5.1).
          rawBody: context.rawBody,
          signature: Array.isArray(signature) ? signature[0]! : signature ?? "",
          requestId: context.requestId,
        });
        // A duplicate acknowledges 200: anything else only makes the provider
        // retry something already stored (B-5.2).
        return {
          status: outcome.outcome === "rejected" ? 401 : 202,
          body: { outcome: outcome.outcome },
        };
      },
    },
  ];

  return new Router().add(...routes);
}

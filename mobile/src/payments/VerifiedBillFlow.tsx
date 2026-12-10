/**
 * Electricity and cable TV. Spec: M-4.7, M-4.8.
 *
 * The two screens are the same screen: pick a biller, type a meter or
 * smartcard number, **verify**, read back the customer's name, then pay. They
 * share this component because the rule that matters is shared and must not be
 * implemented twice:
 *
 *   **The amount cannot be entered until verification succeeds.** §6.3.2 makes
 *   verification mandatory for these two, and the name the biller returns is
 *   the user's only chance to notice they typed someone else's meter number.
 *   A flow that lets the amount through first invites paying a stranger's bill.
 *
 * A failed verification is a stop, not a warning: no silent pass-through to
 * confirm.
 */
import { router } from "expo-router";
import { useCallback, useState } from "react";
import { View } from "react-native";
import {
  getCatalog, purchase, verifyCustomer,
  type BillService, type Catalog, type VerifiedCustomer,
} from "../api/bills";
import { messageFor } from "../api/errors";
import { AmountField } from "../components/AmountField";
import { Button } from "../components/Button";
import { Card } from "../components/Card";
import { OptionGroup } from "../components/OptionGroup";
import { Screen } from "../components/Screen";
import { ErrorState, LoadingState } from "../components/states";
import { Text } from "../components/Text";
import { TextField } from "../components/TextField";
import { useRequest } from "../hooks/useRequest";
import { formatNaira } from "../money/naira";
import { payment } from "./intent";
import { space } from "../theme/theme";

export interface VerifiedBillCopy {
  readonly service: BillService;
  /** "Electricity", "Cable TV". */
  readonly heading: string;
  /** "DisCo", "Provider". */
  readonly billerLabel: string;
  /** "Meter number", "Smartcard number". */
  readonly referenceLabel: string;
  /** Extra choice above the reference, e.g. prepaid / postpaid. */
  readonly variants?: readonly { code: string; name: string }[];
  readonly variantLabel?: string;
  /** TV bouquets are fixed-price; electricity is a free amount. */
  readonly amountFromCatalogue: boolean;
}

export function VerifiedBillFlow({ copy }: { readonly copy: VerifiedBillCopy }) {
  const [biller, setBiller] = useState<string | null>(null);
  const [variant, setVariant] = useState<string | null>(copy.variants?.[0]?.code ?? null);
  const [reference, setReference] = useState("");
  const [verified, setVerified] = useState<VerifiedCustomer | null>(null);
  const [amountKobo, setAmountKobo] = useState<number | null>(null);
  const [planCode, setPlanCode] = useState<string | null>(null);
  const [error, setError] = useState<string>();
  const [checking, setChecking] = useState(false);

  const billers = useRequest<Catalog>(useCallback(
    (signal: AbortSignal) => getCatalog(copy.service, undefined, signal), [copy.service]));

  const bouquets = useRequest<Catalog | null>(useCallback(
    (signal: AbortSignal) => copy.amountFromCatalogue && biller
      ? getCatalog(copy.service, biller, signal)
      : Promise.resolve(null),
    [copy.service, copy.amountFromCatalogue, biller]));

  const chosenBouquet = bouquets.state.status === "success"
    ? bouquets.state.data?.entries.find((entry) => entry.code === planCode) ?? null
    : null;
  const payable = copy.amountFromCatalogue ? chosenBouquet?.amountKobo ?? null : amountKobo;

  const verify = async (): Promise<void> => {
    if (!biller) { setError(`Choose a ${copy.billerLabel.toLowerCase()}.`); return; }
    if (reference.trim().length < 5) {
      setError(`Enter the ${copy.referenceLabel.toLowerCase()}.`);
      return;
    }
    setChecking(true);
    setError(undefined);
    try {
      setVerified(await verifyCustomer({
        service: copy.service, biller, customerRef: reference.trim(),
      }));
    } catch (failure) {
      // A stop, not a warning. Nothing proceeds on an unverified reference.
      setVerified(null);
      setError(messageFor(failure));
    } finally {
      setChecking(false);
    }
  };

  const next = (): void => {
    if (!verified || !biller) return;
    if (!payable || payable <= 0) { setError("Enter an amount."); return; }

    const billerName = billers.state.status === "success"
      ? billers.state.data.entries.find((entry) => entry.code === biller)?.name ?? biller
      : biller;

    payment.begin({
      title: chosenBouquet ? `${billerName} · ${chosenBouquet.name}` : billerName,
      target: verified.customerName,
      targetDetail: `${copy.referenceLabel} ${verified.customerRef}`,
      amountKobo: payable,
      feeKobo: null,
      submit: async (pin) => {
        const result = await purchase({
          service: copy.service,
          biller,
          customerRef: verified.customerRef,
          amountKobo: payable,
          planCode: chosenBouquet?.code,
          pin,
          idempotencyKey: payment.current!.idempotencyKey,
        });
        return { status: result.status, transactionId: result.transactionId };
      },
    });
    router.push("/confirm");
  };

  if (billers.state.status === "loading") {
    return <Screen><LoadingState label={`Loading ${copy.heading.toLowerCase()}…`} /></Screen>;
  }
  if (billers.state.status === "error") {
    return <Screen><ErrorState error={billers.state.error} onRetry={billers.reload} /></Screen>;
  }

  return (
    <Screen>
      <View style={{ gap: space.lg, paddingTop: space.lg }}>
        <OptionGroup
          label={copy.billerLabel}
          options={billers.state.data.entries}
          selected={biller}
          onSelect={(code) => {
            setBiller(code); setVerified(null); setPlanCode(null); setError(undefined);
          }}
        />

        {copy.variants && copy.variantLabel ? (
          <OptionGroup
            label={copy.variantLabel}
            options={copy.variants}
            selected={variant}
            onSelect={(code) => { setVariant(code); setVerified(null); }}
          />
        ) : null}

        <TextField
          label={copy.referenceLabel}
          value={reference}
          onChangeText={(text) => {
            setReference(text.replace(/\s/g, ""));
            setVerified(null);
            setError(undefined);
          }}
          keyboardType="number-pad"
        />

        {verified ? (
          <Card style={{ gap: space.xs }}>
            <Text variant="label" tone="secondary">Account name</Text>
            <Text variant="heading">{verified.customerName}</Text>
            <Text variant="caption" tone="secondary">
              Check this is who you meant to pay before you continue.
            </Text>
          </Card>
        ) : (
          <Button
            label={checking ? "Checking…" : "Check this number"}
            variant="secondary"
            busy={checking}
            onPress={() => { void verify(); }}
          />
        )}

        {/* Locked until the biller confirms who this is (§6.3.2). */}
        {verified ? (
          copy.amountFromCatalogue ? (
            <Bouquets
              request={bouquets}
              selected={planCode}
              onSelect={(code) => { setPlanCode(code); setError(undefined); }}
            />
          ) : (
            <AmountField
              valueKobo={amountKobo}
              onChange={(kobo) => { setAmountKobo(kobo); setError(undefined); }}
              autoFocus
            />
          )
        ) : null}

        {error ? <Text variant="caption">{error}</Text> : null}

        {verified ? <Button label="Continue" onPress={next} /> : null}
      </View>
    </Screen>
  );
}

function Bouquets({ request, selected, onSelect }: {
  readonly request: ReturnType<typeof useRequest<Catalog | null>>;
  readonly selected: string | null;
  readonly onSelect: (code: string) => void;
}) {
  if (request.state.status === "loading") return <LoadingState label="Loading bouquets…" />;
  if (request.state.status === "error") {
    return <ErrorState error={request.state.error} onRetry={request.reload} />;
  }
  const catalog = request.state.data;
  if (!catalog || catalog.entries.length === 0) {
    return (
      <Card>
        <Text variant="caption" tone="secondary">No bouquets available right now.</Text>
      </Card>
    );
  }
  return (
    <OptionGroup
      label="Bouquet"
      selected={selected}
      onSelect={onSelect}
      options={catalog.entries.map((entry) => ({
        code: entry.code,
        name: entry.name,
        detail: entry.amountKobo === undefined ? undefined : formatNaira(entry.amountKobo),
      }))}
    />
  );
}

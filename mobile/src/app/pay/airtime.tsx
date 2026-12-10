/**
 * M-4.6 — airtime and data.
 *
 * One screen for both, because the only difference is where the amount comes
 * from: typed for airtime, chosen from the catalogue for data. Neither has a
 * verify step — §6.3.2 limits that to electricity and TV — so this goes
 * straight to confirm.
 *
 * The catalogue is the server's, including its `stale` flag: when the
 * aggregator did not answer, the server serves what it had and says so, and
 * the user is told rather than shown a dead screen.
 */
import { router } from "expo-router";
import { useCallback, useState } from "react";
import { View } from "react-native";
import { getCatalog, purchase, type Catalog } from "../../api/bills";
import { AmountField } from "../../components/AmountField";
import { Button } from "../../components/Button";
import { Card } from "../../components/Card";
import { OptionGroup } from "../../components/OptionGroup";
import { Screen } from "../../components/Screen";
import { ErrorState, LoadingState } from "../../components/states";
import { Text } from "../../components/Text";
import { TextField } from "../../components/TextField";
import { normalisePhone, formatPhone } from "../../auth/phone";
import { useRequest } from "../../hooks/useRequest";
import { receiptMoment } from "../../transactions/describe";
import { formatNaira } from "../../money/naira";
import { payment } from "../../payments/intent";
import { space } from "../../theme/theme";

type Mode = "airtime" | "data";

export default function Airtime() {
  const [mode, setMode] = useState<Mode>("airtime");
  const [biller, setBiller] = useState<string | null>(null);
  const [phone, setPhone] = useState("");
  const [amountKobo, setAmountKobo] = useState<number | null>(null);
  const [planCode, setPlanCode] = useState<string | null>(null);
  const [error, setError] = useState<string>();

  const networks = useRequest<Catalog>(
    useCallback((signal: AbortSignal) => getCatalog("airtime", undefined, signal), []));

  const plans = useRequest<Catalog | null>(useCallback(
    (signal: AbortSignal) => mode === "data" && biller
      ? getCatalog("data", biller, signal)
      : Promise.resolve(null),
    [mode, biller]));

  const chosenPlan = plans.state.status === "success"
    ? plans.state.data?.entries.find((entry) => entry.code === planCode) ?? null
    : null;
  const payable = mode === "data" ? chosenPlan?.amountKobo ?? null : amountKobo;

  const next = (): void => {
    const normalised = normalisePhone(phone);
    if (!biller) { setError("Choose a network."); return; }
    if (!normalised) { setError("Enter the number to top up, like 0803 123 4567."); return; }
    if (mode === "data" && !chosenPlan) { setError("Choose a plan."); return; }
    if (!payable || payable <= 0) { setError("Enter an amount."); return; }

    const networkName = networks.state.status === "success"
      ? networks.state.data.entries.find((entry) => entry.code === biller)?.name ?? biller
      : biller;

    payment.begin({
      title: mode === "data" ? `${networkName} data` : `${networkName} airtime`,
      target: formatPhone(normalised),
      targetDetail: chosenPlan?.name,
      amountKobo: payable,
      feeKobo: null,
      submit: async (pin) => {
        const result = await purchase({
          service: mode,
          biller,
          // The provider wants the number, not our display form.
          customerRef: normalised.replace("+234", "0"),
          amountKobo: payable,
          planCode: chosenPlan?.code,
          pin,
          idempotencyKey: payment.current!.idempotencyKey,
        });
        return { status: result.status, transactionId: result.transactionId };
      },
    });
    router.push("/confirm");
  };

  if (networks.state.status === "loading") {
    return <Screen><LoadingState label="Loading networks…" /></Screen>;
  }
  if (networks.state.status === "error") {
    return (
      <Screen>
        <ErrorState error={networks.state.error} onRetry={networks.reload} />
      </Screen>
    );
  }

  return (
    <Screen>
      <View style={{ gap: space.lg, paddingTop: space.lg }}>
        <View style={{ flexDirection: "row", gap: space.sm }}>
          <Button
            label="Airtime" style={{ flex: 1 }}
            variant={mode === "airtime" ? "primary" : "secondary"}
            onPress={() => { setMode("airtime"); setError(undefined); }}
          />
          <Button
            label="Data" style={{ flex: 1 }}
            variant={mode === "data" ? "primary" : "secondary"}
            onPress={() => { setMode("data"); setError(undefined); }}
          />
        </View>

        <OptionGroup
          label="Network"
          options={networks.state.data.entries}
          selected={biller}
          onSelect={(code) => { setBiller(code); setPlanCode(null); setError(undefined); }}
        />
        {networks.state.data.stale ? (
          <Text variant="caption" tone="secondary">
            This list was last updated {receiptMoment(networks.state.data.fetchedAt)}.
          </Text>
        ) : null}

        <TextField
          label="Phone number"
          value={phone}
          onChangeText={(text) => { setPhone(text); setError(undefined); }}
          placeholder="0803 123 4567"
          keyboardType="phone-pad"
        />

        {mode === "data" ? (
          <DataPlans
            biller={biller}
            request={plans}
            selected={planCode}
            onSelect={(code) => { setPlanCode(code); setError(undefined); }}
          />
        ) : (
          <AmountField
            valueKobo={amountKobo}
            onChange={(kobo) => { setAmountKobo(kobo); setError(undefined); }}
            hint="Your daily limit applies."
          />
        )}

        {error ? <Text variant="caption">{error}</Text> : null}
        <Button label="Continue" onPress={next} />
      </View>
    </Screen>
  );
}

function DataPlans({ biller, request, selected, onSelect }: {
  readonly biller: string | null;
  readonly request: ReturnType<typeof useRequest<Catalog | null>>;
  readonly selected: string | null;
  readonly onSelect: (code: string) => void;
}) {
  if (!biller) {
    return <Text variant="caption" tone="secondary">Choose a network to see its plans.</Text>;
  }
  if (request.state.status === "loading") return <LoadingState label="Loading plans…" />;
  if (request.state.status === "error") {
    return <ErrorState error={request.state.error} onRetry={request.reload} />;
  }
  const catalog = request.state.data;
  if (!catalog || catalog.entries.length === 0) {
    return (
      <Card>
        <Text variant="caption" tone="secondary">
          No plans available for this network right now.
        </Text>
      </Card>
    );
  }

  return (
    <OptionGroup
      label="Plan"
      selected={selected}
      onSelect={onSelect}
      options={catalog.entries.map((entry) => ({
        code: entry.code,
        name: entry.name,
        // Through the one money formatter, like every other amount (M-3.7).
        detail: entry.amountKobo === undefined
          ? undefined
          : formatNaira(entry.amountKobo),
      }))}
    />
  );
}

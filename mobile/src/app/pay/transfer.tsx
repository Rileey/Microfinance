/**
 * M-4.9 — send money to a bank account.
 *
 * **Name enquiry is not optional and not a convenience.** The server will not
 * accept a transfer without the `enquiryId` it returns, which is the server
 * making sure the user saw the account name before the money left. It is the
 * single most effective control against a transposed digit sending ten
 * thousand naira to a stranger, so the amount field stays locked until the
 * name comes back and the enquiry is re-run whenever the number changes.
 *
 * `BENEFICIARY_COOLING_OFF` is expected on a first large transfer to a new
 * recipient (§7.4) and is answered with a clear message about the delay — not
 * a generic error, and not a failure.
 */
import { router } from "expo-router";
import { useCallback, useState } from "react";
import { View } from "react-native";
import { messageFor } from "../../api/errors";
import {
  getBanks, nameEnquiry, sendTransfer,
  type Bank, type NameEnquiry,
} from "../../api/transfers";
import { AmountField } from "../../components/AmountField";
import { Button } from "../../components/Button";
import { Card } from "../../components/Card";
import { OptionGroup } from "../../components/OptionGroup";
import { Screen } from "../../components/Screen";
import { ErrorState, LoadingState } from "../../components/states";
import { Text } from "../../components/Text";
import { TextField } from "../../components/TextField";
import { useRequest } from "../../hooks/useRequest";
import { payment } from "../../payments/intent";
import { space } from "../../theme/theme";

export default function Transfer() {
  const [bankCode, setBankCode] = useState<string | null>(null);
  const [accountNumber, setAccountNumber] = useState("");
  const [resolved, setResolved] = useState<NameEnquiry | null>(null);
  const [amountKobo, setAmountKobo] = useState<number | null>(null);
  const [narration, setNarration] = useState("");
  const [error, setError] = useState<string>();
  const [checking, setChecking] = useState(false);

  const banks = useRequest<{ banks: readonly Bank[] }>(
    useCallback((signal: AbortSignal) => getBanks(signal), []));

  const resolve = async (): Promise<void> => {
    if (!bankCode) { setError("Choose a bank."); return; }
    if (!/^\d{10}$/.test(accountNumber)) {
      setError("A Nigerian account number is 10 digits.");
      return;
    }
    setChecking(true);
    setError(undefined);
    try {
      setResolved(await nameEnquiry(bankCode, accountNumber));
    } catch (failure) {
      setResolved(null);
      setError(messageFor(failure));
    } finally {
      setChecking(false);
    }
  };

  const next = (): void => {
    if (!resolved || !bankCode) return;
    if (!amountKobo || amountKobo <= 0) { setError("Enter an amount."); return; }

    const bankName = banks.state.status === "success"
      ? banks.state.data.banks.find((bank) => bank.code === bankCode)?.name ?? bankCode
      : bankCode;

    payment.begin({
      title: `Transfer to ${bankName}`,
      target: resolved.accountName,
      targetDetail: `${bankName} · ${resolved.accountNumber}`,
      amountKobo,
      feeKobo: null,
      submit: async (pin) => {
        const result = await sendTransfer({
          bankCode,
          accountNumber: resolved.accountNumber,
          amountKobo,
          enquiryId: resolved.enquiryId,
          narration: narration.trim() || undefined,
          pin,
          idempotencyKey: payment.current!.idempotencyKey,
        });
        return {
          // `held` is the cooling-off: accepted, not yet sent, not a failure.
          status: result.state === "confirmed" ? "successful"
            : result.state === "failed" ? "failed" : "pending",
          transactionId: result.transactionId,
          ...(result.state === "held" ? {
            note: "This is your first transfer to this account, so we're holding "
              + "it briefly as a safety check. It will go out shortly and you can "
              + "cancel it from your history until then.",
          } : {}),
        };
      },
    });
    router.push("/confirm");
  };

  if (banks.state.status === "loading") {
    return <Screen><LoadingState label="Loading banks…" /></Screen>;
  }
  if (banks.state.status === "error") {
    return <Screen><ErrorState error={banks.state.error} onRetry={banks.reload} /></Screen>;
  }

  return (
    <Screen>
      <View style={{ gap: space.lg, paddingTop: space.lg }}>
        <OptionGroup
          label="Bank"
          options={banks.state.data.banks}
          selected={bankCode}
          onSelect={(code) => { setBankCode(code); setResolved(null); setError(undefined); }}
        />

        <TextField
          label="Account number"
          value={accountNumber}
          onChangeText={(text) => {
            setAccountNumber(text.replace(/\D/g, "").slice(0, 10));
            // Any edit invalidates the name: the enquiry belongs to the number
            // that was checked, not to whatever is in the field now.
            setResolved(null);
            setError(undefined);
          }}
          keyboardType="number-pad"
          maxLength={10}
        />

        {resolved ? (
          <Card style={{ gap: space.xs }}>
            <Text variant="label" tone="secondary">Account name</Text>
            <Text variant="heading">{resolved.accountName}</Text>
            <Text variant="caption" tone="secondary">
              Check this is who you meant to pay. We cannot reverse a transfer.
            </Text>
          </Card>
        ) : (
          <Button
            label={checking ? "Checking…" : "Check account"}
            variant="secondary"
            busy={checking}
            onPress={() => { void resolve(); }}
          />
        )}

        {resolved ? (
          <>
            <AmountField
              valueKobo={amountKobo}
              onChange={(kobo) => { setAmountKobo(kobo); setError(undefined); }}
              autoFocus
            />
            <TextField
              label="Note (optional)"
              value={narration}
              onChangeText={setNarration}
              placeholder="Rent"
              maxLength={60}
            />
          </>
        ) : null}

        {error ? <Text variant="caption">{error}</Text> : null}
        {resolved ? <Button label="Continue" onPress={next} /> : null}
      </View>
    </Screen>
  );
}

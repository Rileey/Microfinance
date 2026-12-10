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
  getBanks, getBeneficiaries, nameEnquiry, sendTransfer,
  type Bank, type Beneficiary, type NameEnquiry,
} from "../../api/transfers";
import { AmountField } from "../../components/AmountField";
import { Button } from "../../components/Button";
import { Card } from "../../components/Card";
import { ListRow } from "../../components/ListRow";
import { OptionGroup } from "../../components/OptionGroup";
import { Screen } from "../../components/Screen";
import { ErrorState, LoadingState } from "../../components/states";
import { Text } from "../../components/Text";
import { TextField } from "../../components/TextField";
import { useRequest } from "../../hooks/useRequest";
import { payment } from "../../payments/intent";
import { space } from "../../theme/theme";
import { transferOutcome } from "../../transfers/outcome";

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

  // A convenience, so its failure is not allowed to stand between the user
  // and a transfer: the list simply does not appear.
  const payees = useRequest<{ beneficiaries: readonly Beneficiary[] }>(
    useCallback((signal: AbortSignal) => getBeneficiaries(signal), []));
  const saved = payees.state.status === "success"
    ? payees.state.data.beneficiaries
    : [];

  /** The bank's name where the list has loaded, its code where it has not. */
  const bankNameFor = (code: string): string => (banks.state.status === "success"
    ? banks.state.data.banks.find((bank) => bank.code === code)?.name ?? code
    : code);

  /**
   * Takes the bank and number rather than reading them from state: a tapped
   * payee sets both and checks in the same breath, and the state it just set
   * is not visible to this closure yet.
   */
  const check = async (code: string, number: string): Promise<void> => {
    setChecking(true);
    setError(undefined);
    try {
      setResolved(await nameEnquiry(code, number));
    } catch (failure) {
      setResolved(null);
      setError(messageFor(failure));
    } finally {
      setChecking(false);
    }
  };

  const resolve = async (): Promise<void> => {
    if (!bankCode) { setError("Choose a bank."); return; }
    if (!/^\d{10}$/.test(accountNumber)) {
      setError("A Nigerian account number is 10 digits.");
      return;
    }
    await check(bankCode, accountNumber);
  };

  /**
   * A saved payee fills the form and is then checked exactly like a number
   * typed by hand. The saved name is never trusted as the name to pay: an
   * account can change hands, and B-6.26 means the server would refuse the
   * transfer without a fresh `enquiryId` anyway.
   */
  const pick = async (payee: Beneficiary): Promise<void> => {
    setBankCode(payee.bankCode);
    setAccountNumber(payee.accountNumber);
    setResolved(null);
    await check(payee.bankCode, payee.accountNumber);
  };

  const next = (): void => {
    if (!resolved || !bankCode) return;
    const alreadySaved = saved.some((payee) => payee.bankCode === bankCode
      && payee.accountNumber === resolved.accountNumber);
    if (!amountKobo || amountKobo <= 0) { setError("Enter an amount."); return; }

    const bankName = bankNameFor(bankCode);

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
        const outcome = transferOutcome(result);
        return {
          status: outcome.status,
          transactionId: result.transactionId,
          ...(outcome.note === undefined ? {} : { note: outcome.note }),
          // Only a confirmed transfer: the server refuses to save a payee
          // from one that has not completed, and offering a button that is
          // going to be refused is worse than not offering it.
          ...(result.state === "confirmed" && !alreadySaved
            ? { saveable: { orderId: result.orderId, accountName: result.accountName } }
            : {}),
          ...(result.state === "cooling_off"
            ? { cancellable: { orderId: result.orderId } }
            : {}),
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
        {saved.length > 0 ? (
          <View style={{ gap: space.xs }}>
            <Text variant="label" tone="secondary">Saved people</Text>
            {saved.map((payee) => (
              <ListRow
                key={payee.id}
                title={payee.accountName}
                subtitle={`${bankNameFor(payee.bankCode)} · ${payee.accountNumber}`}
                onPress={() => { void pick(payee); }}
                accessibilityLabel={`Pay ${payee.accountName}, `
                  + `${bankNameFor(payee.bankCode)}, ${payee.accountNumber}`}
              />
            ))}
          </View>
        ) : null}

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

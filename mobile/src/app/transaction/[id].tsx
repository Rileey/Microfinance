/**
 * M-4.12 (detail) and M-4.13 — one transaction, and its receipt.
 *
 * Refetches on focus as well as on pull, because a pending purchase settles in
 * the background: the user who is anxious enough to be on this screen is
 * exactly the one who must see the status change without restarting the app.
 *
 * An electricity token is the point of the whole purchase, so where there is
 * one it is shown first, large and copyable, and it stays retrievable here for
 * ever (§6.3.6).
 */
import { useLocalSearchParams } from "expo-router";
import { useCallback } from "react";
import { View } from "react-native";
import { getReceipt, type Receipt } from "../../api/transactions";
import { Card } from "../../components/Card";
import { CopyRow } from "../../components/CopyRow";
import { Screen } from "../../components/Screen";
import { SectionHeader } from "../../components/SectionHeader";
import { StatusBadge } from "../../components/StatusBadge";
import { ErrorState, LoadingState } from "../../components/states";
import { Text } from "../../components/Text";
import { useRefreshOnReturn } from "../../hooks/useRefreshOnReturn";
import { receiptMoment, transactionLabel } from "../../transactions/describe";
import { useRequest } from "../../hooks/useRequest";
import { formatNaira } from "../../money/naira";
import { space } from "../../theme/theme";

export default function TransactionDetail() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const run = useCallback((signal: AbortSignal) => getReceipt(id, signal), [id]);
  const { state, reload, refreshing } = useRequest<Receipt>(run);

  // Only a pending transaction is worth refetching: a successful or failed
  // one has reached its end and will not change again.
  useRefreshOnReturn(() => {
    if (state.status === "success" && state.data.status === "pending") reload();
  });

  return (
    <Screen onRefresh={reload} refreshing={refreshing}>
      {state.status === "loading" ? <LoadingState /> : null}
      {state.status === "error" ? <ErrorState error={state.error} onRetry={reload} /> : null}
      {state.status === "success" ? <Body receipt={state.data} /> : null}
    </Screen>
  );
}

function Body({ receipt }: { readonly receipt: Receipt }) {
  const sign = receipt.direction === "in" ? "" : "-";

  return (
    <View style={{ gap: space.md, paddingTop: space.lg }}>
      <View style={{ alignItems: "center", gap: space.sm }}>
        <Text variant="display">{sign}{formatNaira(receipt.amountKobo)}</Text>
        <Text variant="body" tone="secondary">{transactionLabel(receipt.type)}</Text>
        <StatusBadge status={receipt.status} />
      </View>

      {receipt.token ? (
        <Card style={{ gap: space.xs }}>
          <Text variant="label" tone="secondary">Your token</Text>
          <CopyRow value={receipt.token} label="token" />
          <Text variant="caption" tone="secondary">
            Type this into your meter. It stays here if you need it again.
          </Text>
        </Card>
      ) : null}

      {receipt.status === "pending" ? (
        <Card>
          <Text variant="caption" tone="secondary">
            We&apos;re still confirming this with the provider. Pull down to
            check again — there is nothing you need to do.
          </Text>
        </Card>
      ) : null}

      <SectionHeader title="Details" />
      <Card style={{ gap: space.sm }}>
        <Row label="Reference" value={receipt.reference} />
        <Row label="Amount" value={formatNaira(receipt.amountKobo)} />
        <Row label="Fee" value={formatNaira(receipt.feeKobo)} />
        <Row label="Total" value={formatNaira(receipt.totalKobo)} />
        <Row label="When" value={receiptMoment(receipt.createdAt)} />
        {receipt.completedAt
          ? <Row label="Completed" value={receiptMoment(receipt.completedAt)} />
          : null}
        {receipt.counterparty ? <Row label="To" value={receipt.counterparty} /> : null}
        {receipt.customerRef ? <Row label="Number" value={receipt.customerRef} /> : null}
        {receipt.accountNumber
          ? <Row label="Account" value={receipt.accountNumber} />
          : null}
        {receipt.narration ? <Row label="Note" value={receipt.narration} /> : null}
      </Card>

      {/* M-4.13a: a downloadable, shareable receipt is still to build. Saying
          so beats a button that does nothing. */}
      <Text variant="caption" tone="secondary">
        Sharing a receipt arrives with the next release.
      </Text>
    </View>
  );
}

function Row({ label, value }: { readonly label: string; readonly value: string }) {
  return (
    <View style={{ flexDirection: "row", justifyContent: "space-between", gap: space.md }}>
      <Text variant="body" tone="secondary">{label}</Text>
      <Text variant="body" style={{ flexShrink: 1, textAlign: "right" }}>{value}</Text>
    </View>
  );
}

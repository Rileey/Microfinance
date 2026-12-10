/**
 * M-4.12 — transaction history.
 *
 * A `FlatList` rather than a scrolling `Screen`, so a thousand rows cost what
 * ten do on the low-end Android this is built for (M-9.12).
 *
 * Pending rows are the reason this screen refetches on focus: a purchase that
 * settles in the background must change here without the user reinstalling or
 * signing in again.
 */
import { router, useFocusEffect } from "expo-router";
import { useCallback, useState } from "react";
import { FlatList, RefreshControl, View } from "react-native";
import { getTransactions, type TransactionSummary } from "../../api/transactions";
import { messageFor } from "../../api/errors";
import { Button } from "../../components/Button";
import { EmptyState, ErrorState, LoadingState } from "../../components/states";
import { ListRow } from "../../components/ListRow";
import { StatusBadge } from "../../components/StatusBadge";
import { Text } from "../../components/Text";
import { formatNaira } from "../../money/naira";
import { color, space } from "../../theme/theme";

const label: Record<string, string> = {
  "bills.airtime": "Airtime",
  "bills.data": "Data",
  "bills.electricity": "Electricity",
  "bills.tv": "Cable TV",
  "transfer.out": "Transfer",
  "wallet.credit": "Money in",
};

export default function History() {
  const [entries, setEntries] = useState<TransactionSummary[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [error, setError] = useState<unknown>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(async (mode: "first" | "refresh" | "more") => {
    if (mode === "refresh") setRefreshing(true);
    if (mode === "more") setLoadingMore(true);
    try {
      const page = await getTransactions(
        mode === "more" && cursor ? { cursor } : {});
      setEntries((current) => mode === "more" ? [...current, ...page.entries] : [...page.entries]);
      setCursor(page.nextCursor);
      setStatus("ready");
    } catch (failure) {
      if (mode === "first") { setError(failure); setStatus("error"); }
      // A failed "more" or "refresh" leaves what is on screen alone: the rows
      // already there are still true.
    } finally {
      setRefreshing(false);
      setLoadingMore(false);
    }
  }, [cursor]);

  useFocusEffect(useCallback(() => {
    void load("first");
    // Deliberately once per focus, not on every `load` identity change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []));

  if (status === "loading") return <LoadingState label="Loading your history…" />;
  if (status === "error") {
    return (
      <View style={{ flex: 1, backgroundColor: color.surface, padding: space.md }}>
        <ErrorState error={error} onRetry={() => { void load("first"); }} />
        <Text variant="caption" tone="secondary" style={{ textAlign: "center" }}>
          {messageFor(error)}
        </Text>
      </View>
    );
  }

  return (
    <FlatList
      style={{ flex: 1, backgroundColor: color.surface }}
      contentContainerStyle={{ paddingHorizontal: space.md, paddingBottom: space.xxl }}
      data={entries}
      keyExtractor={(item) => item.id}
      ListHeaderComponent={
        <Text variant="title" style={{ paddingTop: space.lg, paddingBottom: space.sm }}>
          History
        </Text>
      }
      ListEmptyComponent={
        <EmptyState
          title="No transactions yet"
          action="Fund your wallet using the account number on Home."
        />
      }
      refreshControl={
        <RefreshControl
          refreshing={refreshing}
          onRefresh={() => { void load("refresh"); }}
          tintColor={color.text}
        />
      }
      renderItem={({ item }) => (
        <ListRow
          title={label[item.type] ?? item.type}
          subtitle={item.counterparty ?? new Date(item.createdAt).toLocaleDateString()}
          amount={`${item.direction === "in" ? "+" : "-"}${formatNaira(item.amountKobo)}`}
          right={<View style={{ marginLeft: space.sm }}><StatusBadge status={item.status} /></View>}
          onPress={() => { router.push(`/transaction/${item.id}`); }}
          accessibilityLabel={`${label[item.type] ?? item.type}, ${formatNaira(item.amountKobo)}, ${item.status}`}
        />
      )}
      {...(cursor ? {
        ListFooterComponent: (
          <Button
            label={loadingMore ? "Loading…" : "Show more"}
            variant="secondary"
            busy={loadingMore}
            style={{ marginTop: space.md }}
            onPress={() => { void load("more"); }}
          />
        ),
      } : {})}
    />
  );
}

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
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { getTransactions, type TransactionSummary } from "../../api/transactions";
import { messageFor } from "../../api/errors";
import { Button } from "../../components/Button";
import { EmptyState, ErrorState, LoadingState } from "../../components/states";
import { ListRow } from "../../components/ListRow";
import { OptionGroup } from "../../components/OptionGroup";
import { transactionLabel, transactionMoment } from "../../transactions/describe";
import { emptyFor, kinds, periods, queryFor } from "../../transactions/filters";
import { StatusBadge } from "../../components/StatusBadge";
import { Text } from "../../components/Text";
import { formatNaira } from "../../money/naira";
import { color, space } from "../../theme/theme";

export default function History() {
  // No navigation header on a tab screen, so nothing else holds the list out
  // from under the clock.
  const insets = useSafeAreaInsets();
  const [entries, setEntries] = useState<TransactionSummary[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [error, setError] = useState<unknown>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [kind, setKind] = useState("");
  const [period, setPeriod] = useState("all");

  const load = useCallback(async (
    mode: "first" | "refresh" | "more",
    // The filters are passed in rather than read from state: changing one
    // starts a load in the same tick, before the new state is visible here.
    narrowing: { kind: string; period: string },
  ) => {
    if (mode === "refresh") setRefreshing(true);
    if (mode === "more") setLoadingMore(true);
    try {
      const query = queryFor(narrowing.kind, narrowing.period);
      const page = await getTransactions({
        ...query,
        // A cursor belongs to the filter it was issued under, so changing a
        // filter always starts again from the top.
        ...(mode === "more" && cursor ? { cursor } : {}),
      });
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
    void load("first", { kind: "", period: "all" });
    // Deliberately once per focus, not on every `load` identity change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []));

  /** Changing a filter clears the list and the cursor, then reloads. */
  const narrow = (next: { kind?: string; period?: string }): void => {
    const chosen = { kind: next.kind ?? kind, period: next.period ?? period };
    setKind(chosen.kind);
    setPeriod(chosen.period);
    setEntries([]);
    setCursor(null);
    setStatus("loading");
    void load("first", chosen);
  };

  if (status === "loading") return <LoadingState label="Loading your history…" />;
  if (status === "error") {
    return (
      <View style={{ flex: 1, backgroundColor: color.surface, padding: space.md }}>
        <ErrorState error={error} onRetry={() => { void load("first", { kind, period }); }} />
        <Text variant="caption" tone="secondary" style={{ textAlign: "center" }}>
          {messageFor(error)}
        </Text>
      </View>
    );
  }

  return (
    <FlatList
      style={{ flex: 1, backgroundColor: color.surface }}
      contentContainerStyle={{
        paddingHorizontal: space.md,
        paddingTop: insets.top,
        paddingBottom: space.xxl,
      }}
      data={entries}
      keyExtractor={(item) => item.id}
      ListHeaderComponent={
        <View style={{ paddingTop: space.lg, paddingBottom: space.sm, gap: space.sm }}>
          <Text variant="title">History</Text>
          <OptionGroup layout="row" options={kinds} selected={kind}
            onSelect={(code) => { narrow({ kind: code }); }} />
          <OptionGroup layout="row" options={periods} selected={period}
            onSelect={(code) => { narrow({ period: code }); }} />
        </View>
      }
      ListEmptyComponent={
        kind === "" && period === "all" ? (
          <EmptyState
            title="No transactions yet"
            action="Fund your wallet using the account number on Home."
          />
        ) : (
          <EmptyState
            title={emptyFor(kind, period)}
            action="Try a different filter."
          />
        )
      }
      refreshControl={
        <RefreshControl
          refreshing={refreshing}
          onRefresh={() => { void load("refresh", { kind, period }); }}
          tintColor={color.text}
        />
      }
      renderItem={({ item }) => (
        <ListRow
          title={transactionLabel(item.type)}
          subtitle={item.counterparty
            ? `${item.counterparty} · ${transactionMoment(item.createdAt)}`
            : transactionMoment(item.createdAt)}
          amount={`${item.direction === "in" ? "+" : "-"}${formatNaira(item.amountKobo)}`}
          right={<View style={{ marginLeft: space.sm }}><StatusBadge status={item.status} /></View>}
          onPress={() => { router.push(`/transaction/${item.id}`); }}
          accessibilityLabel={`${transactionLabel(item.type)}, ${formatNaira(item.amountKobo)}, ${item.status}, ${transactionMoment(item.createdAt)}`}
        />
      )}
      {...(cursor ? {
        ListFooterComponent: (
          <Button
            label={loadingMore ? "Loading…" : "Show more"}
            variant="secondary"
            busy={loadingMore}
            style={{ marginTop: space.md }}
            onPress={() => { void load("more", { kind, period }); }}
          />
        ),
      } : {})}
    />
  );
}

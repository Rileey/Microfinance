/**
 * Home. Spec: M-4.5, M-4.17, M-3.10, M-3.11, M-0.5.
 *
 * **The balance is whatever the server just said.** It is never computed here,
 * never cached to disk, and never left on screen without a way to tell that it
 * is being re-fetched (M-0.5, M-4.5). Pull down to refresh; it also refetches
 * when the screen regains focus, because a credit can arrive from a webhook or
 * from the backend's ten-minute requery while the app is in the background and
 * push is not built yet (M-4.17).
 *
 * The quick actions are visibly disabled rather than hidden while their
 * screens do not exist. An app that opens a dead screen teaches the user that
 * taps do nothing, which is the last thing a payment app can afford.
 */
import { router } from "expo-router";
import Feather from "@expo/vector-icons/Feather";
import { useCallback } from "react";
import { View } from "react-native";
import { getProfile, getWallet, type Profile, type Wallet } from "../../api/wallet";
import { IconButton } from "../../components/Button";
import { Card } from "../../components/Card";
import { ConnectionCard } from "../../components/ConnectionCard";
import { CopyRow } from "../../components/CopyRow";
import { EmptyState, ErrorState, LoadingState } from "../../components/states";
import { QuickAction } from "../../components/QuickAction";
import { Screen } from "../../components/Screen";
import { SectionHeader } from "../../components/SectionHeader";
import { Text } from "../../components/Text";
import { useRefreshOnReturn } from "../../hooks/useRefreshOnReturn";
import { useRequest } from "../../hooks/useRequest";
import { formatNaira } from "../../money/naira";
import { color, radius, space } from "../../theme/theme";

interface HomeData {
  readonly wallet: Wallet;
  readonly profile: Profile;
}

export default function Home() {
  const run = useCallback(async (signal: AbortSignal): Promise<HomeData> => {
    // Together: a balance without the tier beside it cannot be rendered
    // honestly, because what the user may do with it depends on the tier.
    const [wallet, profile] = await Promise.all([
      getWallet(signal), getProfile(signal),
    ]);
    return { wallet, profile };
  }, []);

  const { state, reload, refreshing } = useRequest<HomeData>(run);

  // A credit may land while the user is elsewhere (M-4.17). Only over an
  // answer already on screen: a reload on top of a failed first fetch would
  // replace the retry button the user is reaching for.
  useRefreshOnReturn(() => { if (state.status === "success") reload(); });

  return (
    <Screen safeTop onRefresh={reload} refreshing={refreshing}>
      <View style={{
        flexDirection: "row", alignItems: "center", justifyContent: "space-between",
        paddingTop: space.lg, paddingBottom: space.md,
      }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
          <View style={{
            width: 44, height: 44, borderRadius: radius.pill,
            backgroundColor: color.border,
            alignItems: "center", justifyContent: "center",
          }}>
            <Feather name="user" size={20} color={color.text} />
          </View>
          <View>
            <Text variant="caption" tone="secondary">Welcome</Text>
            <Text variant="bodyStrong">
              {state.status === "success"
                ? state.data.profile.firstName ?? "there"
                : "…"}
            </Text>
          </View>
        </View>

        <View style={{ flexDirection: "row", gap: space.sm }}>
          <IconButton accessibilityLabel="Notifications" onPress={() => undefined}>
            <Feather name="bell" size={18} color={color.text} />
          </IconButton>
          {__DEV__ ? (
            <IconButton
              accessibilityLabel="Server connection"
              onPress={() => { router.push("/connection"); }}
            >
              <Feather name="activity" size={18} color={color.text} />
            </IconButton>
          ) : null}
        </View>
      </View>

      {state.status === "loading" ? <LoadingState label="Loading your wallet…" /> : null}
      {state.status === "error" ? <ErrorState error={state.error} onRetry={reload} /> : null}

      {state.status === "success" ? (
        <HomeBody data={state.data} refreshing={refreshing} />
      ) : null}

      {__DEV__ ? (
        <>
          <SectionHeader title="Development" />
          <ConnectionCard />
        </>
      ) : null}
    </Screen>
  );
}

function HomeBody({ data, refreshing }: {
  readonly data: HomeData; readonly refreshing: boolean;
}) {
  const { wallet, profile } = data;
  const verified = profile.kycTier >= 1;

  return (
    <>
      {/* The balance card. Filled, because it is the one thing on the screen
          the user came to see -- and with no colour, inverting it is the only
          way to say so. */}
      <Card filled style={{ gap: space.md, padding: space.lg }}>
        <View style={{ flexDirection: "row", justifyContent: "space-between" }}>
          <Text variant="label" tone="inverted" style={{ opacity: 0.7 }}>
            Total balance
          </Text>
          {refreshing ? (
            <Text variant="caption" tone="inverted" style={{ opacity: 0.7 }}>
              updating…
            </Text>
          ) : null}
        </View>
        <Text variant="display" tone="inverted">
          {formatNaira(wallet.balanceKobo)}
        </Text>
        {profile.limits ? (
          <Text variant="caption" tone="inverted" style={{ opacity: 0.7 }}>
            {formatNaira(profile.limits.dailyRemainingKobo)} left to spend today
          </Text>
        ) : null}
      </Card>

      {/* M-4.17: funding is a behaviour, not a screen. The account number and
          the one line explaining it belong here, prominent. */}
      <AccountCard wallet={wallet} />

      {!verified ? (
        <Card style={{ marginTop: space.md, gap: space.sm }}>
          <Text variant="bodyStrong">Verify your identity</Text>
          <Text variant="caption" tone="secondary">
            {profile.nextTierAction
              ?? "Add your BVN or NIN to get your account number and start paying."}
          </Text>
          <QuickAction
            icon="shield"
            label="Verify now"
            hint="Takes about a minute"
            onPress={() => { router.push("/verify"); }}
          />
        </Card>
      ) : null}

      <SectionHeader title="Pay" />
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
        <QuickAction
          icon="smartphone" label="Airtime & data" hint="Top up any number"
          disabled={!verified}
          onPress={() => { router.push("/pay/airtime"); }}
        />
        <QuickAction
          icon="zap" label="Electricity" hint="Prepaid or postpaid"
          disabled={!verified}
          onPress={() => { router.push("/pay/electricity"); }}
        />
        <QuickAction
          icon="tv" label="Cable TV" hint="DStv, GOtv, StarTimes"
          disabled={!verified}
          onPress={() => { router.push("/pay/tv"); }}
        />
        <QuickAction
          icon="send" label="Send money" hint="To any Nigerian bank"
          disabled={!verified}
          onPress={() => { router.push("/pay/transfer"); }}
        />
      </View>

      <SectionHeader
        title="Recent"
        actionLabel="See all"
        onAction={() => { router.push("/history"); }}
      />
      <Card>
        <EmptyState
          title="Your recent payments appear here"
          action={wallet.accountNumber
            ? "Fund your wallet using the account number above."
            : "Verify your identity to get your account number."}
        />
      </Card>
    </>
  );
}

/** M-4.5: the account number, copyable, with its four states spelled out. */
function AccountCard({ wallet }: { readonly wallet: Wallet }) {
  if (wallet.accountNumber && wallet.bankName) {
    return (
      <Card style={{ marginTop: space.md, gap: space.xs }}>
        <Text variant="label" tone="secondary">Your account number</Text>
        <CopyRow value={wallet.accountNumber} label="account number" />
        <Text variant="caption" tone="secondary">
          {wallet.bankName} · a transfer to this number from any bank app tops
          up your wallet.
        </Text>
      </Card>
    );
  }

  const explanation = wallet.accountState === "pending"
    ? "Your account number is on its way. It usually takes a few seconds."
    : wallet.accountState === "failed"
      ? "We could not create your account number. Pull down to try again."
      : "Verify your identity and we'll create your account number.";

  return (
    <Card style={{ marginTop: space.md, gap: space.xs }}>
      <Text variant="label" tone="secondary">Your account number</Text>
      <Text variant="title">—</Text>
      <Text variant="caption" tone="secondary">{explanation}</Text>
    </Card>
  );
}

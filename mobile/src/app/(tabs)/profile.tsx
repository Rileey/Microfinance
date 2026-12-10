/**
 * M-4.14 — profile, tier and limits.
 *
 * **[BLOCKER] The tier table is not in this file, now or later.** M-4.14 is
 * explicit: limits are read from `GET /me` and rendered as data, because the
 * partner bank may apply stricter figures than the published CBN ones and a
 * number hard-coded here would be a lie the user acts on. A tier with no
 * balance cap renders "Unlimited" rather than ₦0.00 — the one case a naive
 * renderer gets exactly backwards.
 */
import { router } from "expo-router";
import { useCallback } from "react";
import { View } from "react-native";
import { getProfile, type Profile } from "../../api/wallet";
import { apiBaseUrl, environment } from "../../api/config";
import { useSession } from "../../auth/SessionProvider";
import { Button } from "../../components/Button";
import { Card } from "../../components/Card";
import { ListRow } from "../../components/ListRow";
import { Screen } from "../../components/Screen";
import { SectionHeader } from "../../components/SectionHeader";
import { ErrorState, LoadingState } from "../../components/states";
import { Text } from "../../components/Text";
import { useRequest } from "../../hooks/useRequest";
import { formatNaira } from "../../money/naira";
import { formatPhone } from "../../auth/phone";
import { space } from "../../theme/theme";

export default function ProfileScreen() {
  const { signOut } = useSession();
  const run = useCallback((signal: AbortSignal) => getProfile(signal), []);
  const { state, reload, refreshing } = useRequest<Profile>(run);

  return (
    <Screen safeTop onRefresh={reload} refreshing={refreshing}>
      <Text variant="title" style={{ paddingTop: space.lg, paddingBottom: space.md }}>
        Profile
      </Text>

      {state.status === "loading" ? <LoadingState /> : null}
      {state.status === "error" ? <ErrorState error={state.error} onRetry={reload} /> : null}
      {state.status === "success" ? <Details profile={state.data} /> : null}

      <SectionHeader title="Security" />
      <View style={{ gap: space.xs }}>
        <ListRow title="Your devices" subtitle="Who is signed in" icon="smartphone"
          onPress={() => { router.push("/devices"); }} />
        <ListRow title="Change PIN" subtitle="The PIN that approves payments"
          icon="lock"
          onPress={() => { router.push("/change-pin"); }} />
        <ListRow title="Change password" subtitle="The password you sign in with"
          icon="key"
          onPress={() => { router.push("/change-password"); }} />
      </View>

      <SectionHeader title="Account" />
      <Card>
        <ListRow title="Get help" subtitle="Support" icon="help-circle"
          onPress={() => { router.push("/support"); }} />
      </Card>

      <Button
        label="Sign out"
        variant="secondary"
        style={{ marginTop: space.lg }}
        onPress={() => { void signOut(); }}
      />

      {__DEV__ ? (
        <>
          <SectionHeader title="Development" />
          <Card>
            <ListRow title="Build" subtitle={environment} icon="package" />
            <ListRow title="API" subtitle={apiBaseUrl ?? "not configured"} icon="server" />
          </Card>
        </>
      ) : null}
    </Screen>
  );
}

function Details({ profile }: { readonly profile: Profile }) {
  const name = [profile.firstName, profile.lastName].filter(Boolean).join(" ");

  return (
    <View style={{ gap: space.md }}>
      <Card style={{ gap: space.xs }}>
        <Text variant="heading">{name || "Your account"}</Text>
        <Text variant="caption" tone="secondary">{formatPhone(profile.phone)}</Text>
        {profile.bvnMasked ? (
          <Text variant="caption" tone="secondary">BVN {profile.bvnMasked}</Text>
        ) : null}
      </Card>

      <Card>
        <ListRow
          title={`Level ${profile.kycTier}`}
          subtitle={profile.nextTierAction ?? "Your account is fully verified"}
          icon="shield"
          {...(profile.kycTier === 0
            ? { onPress: () => { router.push("/verify"); } }
            : {})}
        />
      </Card>

      {profile.limits ? (
        <Card>
          <ListRow
            title="Single payment limit"
            amount={formatNaira(profile.limits.singleLimitKobo)}
          />
          <ListRow
            title="Daily limit"
            amount={formatNaira(profile.limits.dailyLimitKobo)}
            subtitle={`${formatNaira(profile.limits.dailyRemainingKobo)} left today`}
          />
          <ListRow
            title="Maximum balance"
            // `null` is no cap at all. Formatting it as money would read as
            // zero, which is the opposite of what it means.
            amount={profile.limits.balanceCapKobo === null
              ? "Unlimited"
              : formatNaira(profile.limits.balanceCapKobo)}
          />
        </Card>
      ) : (
        <Card>
          <Text variant="caption" tone="secondary">
            Your limits appear here once your identity is verified.
          </Text>
        </Card>
      )}
    </View>
  );
}

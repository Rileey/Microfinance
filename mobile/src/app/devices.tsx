/**
 * The devices signed in to this account.
 *
 * Read-only, because the server offers no way to remove one. Rather than
 * leave a user who spots a device they do not recognise with nothing to do,
 * the screen says what actually works: changing the PIN ends every session,
 * which is the one action available and the right one.
 *
 * No row is marked "this device". The server never tells the client its own
 * device id, and guessing from the most recent `lastSeenAt` would be a claim
 * about which phone someone is holding — exactly the claim this screen exists
 * to let them check for themselves.
 */
import { router } from "expo-router";
import { useCallback } from "react";
import { View } from "react-native";
import { getDevices, type Device } from "../api/account";
import { Button } from "../components/Button";
import { Card } from "../components/Card";
import { ListRow } from "../components/ListRow";
import { Screen } from "../components/Screen";
import { ErrorState, LoadingState } from "../components/states";
import { Text } from "../components/Text";
import { useRequest } from "../hooks/useRequest";
import { transactionMoment } from "../transactions/describe";
import { space } from "../theme/theme";

export default function Devices() {
  const request = useRequest<{ devices: readonly Device[] }>(
    useCallback((signal: AbortSignal) => getDevices(signal), []));

  return (
    <Screen onRefresh={request.reload} refreshing={request.refreshing}>
      {request.state.status === "loading" ? <LoadingState label="Loading devices…" /> : null}
      {request.state.status === "error"
        ? <ErrorState error={request.state.error} onRetry={request.reload} />
        : null}
      {request.state.status === "success" ? (
        <View style={{ gap: space.lg, paddingTop: space.lg }}>
          <Text variant="body" tone="secondary">
            These devices have signed in to your account.
          </Text>

          <View style={{ gap: space.xs }}>
            {request.state.data.devices.map((device) => (
              <ListRow
                key={device.deviceId}
                title={device.name ?? "Unnamed device"}
                subtitle={`${device.trusted ? "Confirmed" : "Not confirmed"}`
                  + ` · last used ${transactionMoment(device.lastSeenAt)}`}
                icon="smartphone"
                accessibilityLabel={`${device.name ?? "Unnamed device"}, `
                  + `${device.trusted ? "confirmed" : "not confirmed"}, `
                  + `last used ${transactionMoment(device.lastSeenAt)}`}
              />
            ))}
          </View>

          <Card style={{ gap: space.sm }}>
            <Text variant="bodyStrong">Don&apos;t recognise one?</Text>
            <Text variant="caption" tone="secondary">
              Changing your PIN signs out every device, including this one.
              It is the fastest way to shut someone out.
            </Text>
            <Button
              label="Change my PIN"
              variant="secondary"
              onPress={() => { router.push("/change-pin"); }}
            />
          </Card>
        </View>
      ) : null}
    </Screen>
  );
}

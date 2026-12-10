/**
 * The connection screen. Spec: M-1.9, M-3.10.
 *
 * The same health check as the home card, with room for the detail a developer
 * wants when it is failing: which build, which URL, and what the client made
 * of the failure. Nothing here is shown to a user in production -- it is
 * reachable only from the development card.
 */
import { useCallback } from "react";
import { View } from "react-native";
import { getHealth, type Health } from "../api/client";
import { apiBaseUrl, environment, timeoutMs } from "../api/config";
import { Button } from "../components/Button";
import { Card } from "../components/Card";
import { ListRow } from "../components/ListRow";
import { Screen } from "../components/Screen";
import { SectionHeader } from "../components/SectionHeader";
import { ErrorState, LoadingState } from "../components/states";
import { Text } from "../components/Text";
import { useRequest } from "../hooks/useRequest";
import { space } from "../theme/theme";

export default function Connection() {
  const run = useCallback((signal: AbortSignal) => getHealth(signal), []);
  const { state, reload, refreshing } = useRequest<Health>(run);

  return (
    <Screen onRefresh={reload} refreshing={refreshing}>
      <SectionHeader title="This build" />
      <Card>
        <ListRow title="Environment" subtitle={environment} icon="package" />
        <ListRow title="API base URL" subtitle={apiBaseUrl ?? "not configured"} icon="server" />
        <ListRow
          title="Timeouts"
          subtitle={`${timeoutMs.read / 1000}s read · ${timeoutMs.write / 1000}s write`}
          icon="clock"
        />
      </Card>

      <SectionHeader title="GET /health" />
      <Card>
        {state.status === "loading" ? <LoadingState label="Calling the server…" /> : null}
        {state.status === "error"
          ? <ErrorState error={state.error} onRetry={reload} />
          : null}
        {state.status === "success" ? (
          <View style={{ gap: space.sm }}>
            <Text variant="bodyStrong">The server answered.</Text>
            <Text variant="caption" tone="secondary" selectable>
              {JSON.stringify(state.data)}
            </Text>
            <Text variant="caption" tone="secondary">
              The reply comes from inside a database transaction, so Postgres
              answered too.
            </Text>
            <Button label="Check again" variant="secondary" onPress={reload} />
          </View>
        ) : null}
      </Card>

      <SectionHeader title="If it cannot connect" />
      <Card>
        <Text variant="caption" tone="secondary">
          The URL above is Metro&apos;s own host on port 3000. Start the API with
          {" "}
          <Text variant="caption">npm run start:sandbox</Text>
          {" "}
          in backend/, and keep the phone and the laptop on the same network.
        </Text>
      </Card>
    </Screen>
  );
}

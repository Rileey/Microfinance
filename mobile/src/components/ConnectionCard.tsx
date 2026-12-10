/**
 * Whether this build can reach its API. Spec: M-1.9, M-3.10.
 *
 * M-1.9 asks for the API client to be proved against a server with one plain
 * call before any screen depends on it. `GET /health` is that call: it needs
 * no session, and because the backend answers it from inside the same database
 * transaction every other route uses, a reply means the whole stack answered,
 * not just the listener.
 *
 * It is on the home screen while the app is in development because the thing
 * it tells you -- which laptop, which port, is it up -- is the question asked
 * most often in the first weeks, and answering it in the app beats a curl in
 * another window.
 */
import { View } from "react-native";
import Feather from "@expo/vector-icons/Feather";
import { useCallback } from "react";
import { getHealth } from "../api/client";
import { apiBaseUrl, environment } from "../api/config";
import { messageFor } from "../api/errors";
import { useRequest } from "../hooks/useRequest";
import { color, space } from "../theme/theme";
import { Button } from "./Button";
import { Card } from "./Card";
import { Text } from "./Text";

export function ConnectionCard() {
  const run = useCallback((signal: AbortSignal) => getHealth(signal), []);
  const { state, reload } = useRequest(run);

  return (
    <Card style={{ gap: space.sm }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
        <Feather
          name={state.status === "success" ? "check-circle"
            : state.status === "error" ? "alert-circle" : "loader"}
          size={16}
          color={color.textSecondary}
        />
        <Text variant="bodyStrong">
          {state.status === "success" ? "Connected"
            : state.status === "error" ? "Cannot reach the server"
              : "Connecting…"}
        </Text>
      </View>

      <Text variant="caption" tone="secondary" selectable>
        {environment} · {apiBaseUrl ?? "not configured"}
      </Text>

      {state.status === "error" ? (
        <>
          <Text variant="caption" tone="secondary">{messageFor(state.error)}</Text>
          <Button label="Try again" variant="secondary" onPress={reload} />
        </>
      ) : null}
    </Card>
  );
}

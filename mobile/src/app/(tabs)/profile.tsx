/**
 * Profile. Spec: M-4.14.
 *
 * The tier table is **not** written into this file, now or later: M-4.14 is a
 * blocker on limits being read from `GET /me` and rendered as data, because
 * the partner bank may apply stricter figures than the published CBN ones and
 * a hard-coded number here would be a lie the user acts on.
 */
import { Card } from "../../components/Card";
import { ListRow } from "../../components/ListRow";
import { EmptyState } from "../../components/states";
import { Screen } from "../../components/Screen";
import { Text } from "../../components/Text";
import { space } from "../../theme/theme";
import { apiBaseUrl, environment } from "../../api/config";

export default function Profile() {
  return (
    <Screen>
      <Text variant="title" style={{ paddingTop: space.lg, paddingBottom: space.md }}>
        Profile
      </Text>

      <Card>
        <EmptyState
          title="Not signed in"
          action="Sign in to see your account level, limits and settings."
        />
      </Card>

      {__DEV__ ? (
        <Card style={{ marginTop: space.md }}>
          <ListRow title="Build" subtitle={environment} icon="package" />
          <ListRow title="API" subtitle={apiBaseUrl ?? "not configured"} icon="server" />
        </Card>
      ) : null}
    </Screen>
  );
}

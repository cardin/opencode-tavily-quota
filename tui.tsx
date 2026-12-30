/** @jsxImportSource @opentui/solid */

/**
 * Tavily quota sidebar — an OpenCode 2 TUI plugin.
 *
 * Renders the remaining Tavily API credits in the session sidebar
 * (`sidebar.content`) and exposes a `/tavily-quota` slash command /
 * "Refresh Tavily quota" palette command that re-fetches on demand.
 *
 * The server owns the quota cache and the rate-limit cooldown; this half only
 * decides when to ask for a snapshot. A local one-minute clock keeps the reset
 * countdown current without polling Tavily.
 *
 * Authenticate with `TAVILY_API_KEY`, the `apiKey` plugin option in `cli.json`,
 * or OpenCode's active Tavily integration. A saved key is used server-side.
 */

import type { RGBA } from "@opentui/core";
import { Plugin } from "@opencode/plugin/tui";
import type { ResolvedTheme } from "@opencode/theme/tui";
import { createSignal } from "solid-js";
import {
  DEFAULT_DISPLAY_SETTINGS,
  SIDEBAR_WIDTH,
  colorRoleFor,
  formatQuotaLineSegments,
  resolveDisplaySettings,
  textLine,
  type DisplayLine,
  type DisplaySettings,
} from "./display";
import { formatQuotaSummary } from "./usage";
import type { QuotaResponse } from "./quota-cache";
import { createQuotaRefresher, type ViewState } from "./refresh";
import { TavilyQuotaRpc } from "./rpc";

type Context = Plugin.Context;

export const PLUGIN_ID = "opencode-tavily-quota";

type ThemeColors = {
  text: RGBA;
  muted: RGBA;
  good: RGBA;
  warning: RGBA;
  low: RGBA;
};

function readThemeColors(theme: ResolvedTheme): ThemeColors {
  const { text } = theme;
  return {
    text: text.base,
    muted: text.muted,
    good: text.feedback.success.base,
    warning: text.feedback.warning.base,
    low: text.feedback.error.base,
  };
}

export function buildLines(
  state: ViewState,
  now: number = Date.now(),
  settings: DisplaySettings = DEFAULT_DISPLAY_SETTINGS,
  width: number = SIDEBAR_WIDTH,
): DisplayLine[] {
  if (state.status === "loading") {
    return [textLine("loading…")];
  }
  if (state.status === "error") {
    return [textLine(`⚠ ${state.message}`)];
  }

  // The quota line fills the available width; a transient failure is an extra
  // warning line so the last good snapshot stays visible.
  const lines = [formatQuotaLineSegments(state.snapshot, now, settings, width)];
  if (state.warning) lines.push(textLine(`⚠ ${state.warning}`));
  return lines;
}

function TavilyQuotaSidebar(props: {
  context: Context;
  state: () => ViewState;
  clock: () => number;
}) {
  const colors = () => readThemeColors(props.context.theme);
  const settings = () => resolveDisplaySettings(props.context.options);
  const [width, setWidth] = createSignal(SIDEBAR_WIDTH);

  return (
    <box
      gap={0}
      flexDirection="column"
      onSizeChange={function () {
        const measured = this.width;
        if (measured > 0 && measured !== width()) {
          queueMicrotask(() => setWidth(measured));
        }
      }}
    >
      <text fg={colors().text}>
        <b>Tavily</b>
      </text>
      {buildLines(props.state(), props.clock(), settings(), width()).map((line) => {
        const palette = colors();
        const current = settings();
        return (
          <text wrapMode={line.wrapMode} fg={palette.muted}>
            {line.segments.map((segment) => (
              <span style={{ fg: palette[colorRoleFor(segment, current, line.level)] }}>
                {segment.text}
              </span>
            ))}
          </text>
        );
      })}
    </box>
  );
}

export const TavilyQuotaTuiPlugin = Plugin.define({
  id: PLUGIN_ID,
  async setup(context) {
    const [state, setState] = createSignal<ViewState>({ status: "loading" });
    // A local minute clock drives the reset countdown independently of quota
    // fetches, so it keeps ticking while the server is in a cooldown.
    const [clock, setClock] = createSignal(Date.now());

    const location = () => context.location ?? context.data.location.default();
    // Resolve the RPC client on every call: the server can restart or
    // reconnect while this TUI stays open.
    const rpc = () => context.client.rpc(TavilyQuotaRpc);

    const refresher = createQuotaRefresher({
      refreshMs: context.options.refreshMs,
      onState: (next) => setState(next),
      onClock: (now) => setClock(now),
      remote: async ({ force }) =>
        (await rpc().usage({ force }, { location: location() })) as QuotaResponse,
      invalidateRemote: async () => {
        await rpc().invalidate({}, { location: location() });
      },
    });

    const stopSidebar = context.ui.slot({
      append: "sidebar.content",
      render: () => <TavilyQuotaSidebar context={context} state={state} clock={clock} />,
    });

    // A keymap layer created during setup lives until the plugin deactivates.
    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: `${PLUGIN_ID}.refresh`,
          title: "Refresh Tavily quota",
          description: "Re-fetch remaining Tavily API credits and show a summary",
          group: "Tavily",
          palette: true,
          run: async () => {
            const next = await refresher.refresh(true);
            const message =
              next.status === "ready"
                ? formatQuotaSummary(next.snapshot, next.warning)
                : next.status === "error"
                  ? next.message
                  : "still loading…";
            const variant =
              next.status === "error" ? "error" : next.status === "ready" && next.warning ? "warning" : "info";
            // Tie the toast to the open session so the host can title it and offer
            // to open it if the session's family is not on screen.
            const route = context.ui.router.current();
            const sessionID = route.type === "session" ? route.sessionID : undefined;
            context.ui.toast.show({
              title: "Tavily quota",
              message,
              variant,
              sessionID,
            });
          },
        },
      ],
    }));

    // Credential/integration changes can point at another Tavily account (or a
    // rotated key), so invalidate freshness and refetch without clearing the
    // credential's rate-limit budget.
    const unsubscribes = [
      context.data.on("credential.switched", (event) => {
        if (event.data.integrationID !== "tavily") return;
        void refresher.invalidate();
      }),
      context.data.on("credential.updated", () => void refresher.invalidate()),
      context.data.on("integration.updated", () => void refresher.invalidate()),
    ];

    refresher.start();

    return () => {
      refresher.dispose();
      for (const unsubscribe of unsubscribes) unsubscribe();
      stopSidebar();
    };
  },
});

export default TavilyQuotaTuiPlugin;

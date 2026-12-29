import type { Channel } from "@t3-projects/contracts";

import { api } from "./api.ts";
import { t } from "./i18n/index.ts";
import { Icon } from "./icons.tsx";
import type { MenuItem } from "./Menu.tsx";
import { store } from "./store.ts";

export const togglePause = (channel: Channel) =>
  store.run(channel.id, channel.pausedAt ? api.resume(channel.id) : api.pause(channel.id));

export const restartCoordinator = (channel: Channel) =>
  store.run(channel.id, api.restartCoordinator(channel.id));

export const archiveChannel = (channel: Channel) => store.run(channel.id, api.archive(channel.id));

export const unarchiveChannel = (channel: Channel) =>
  store.run(channel.id, api.unarchive(channel.id));

export function channelMenu(channel: Channel): readonly MenuItem[] {
  return [
    {
      label: t("channel.settings"),
      lead: <Icon name="settings" />,
      run: () => store.openDialog({ type: "settings", channelId: channel.id, focus: null }),
    },
    {
      label: t(channel.pausedAt ? "channel.resume" : "channel.pause"),
      lead: <Icon name={channel.pausedAt ? "play" : "pause"} />,
      run: () => void togglePause(channel),
    },
    {
      label: t("channel.restartCoordinator"),
      lead: <Icon name="refresh-cw" />,
      run: () => void restartCoordinator(channel),
    },
    { separator: true },
    {
      label: t("channel.archive"),
      lead: <Icon name="archive" />,
      run: () => void archiveChannel(channel),
    },
  ];
}

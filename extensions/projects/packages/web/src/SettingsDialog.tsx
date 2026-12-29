import {
  type Channel,
  MAX_CHANNEL_INSTRUCTIONS_LENGTH,
  type ModelSelectionRef,
} from "@t3-projects/contracts";
import { type ReactNode, useEffect, useRef, useState } from "react";

import { api } from "./api.ts";
import { Dialog } from "./Dialog.tsx";
import { archiveChannel, restartCoordinator, togglePause } from "./governance.tsx";
import { useI18n } from "./i18n/index.ts";
import { Icon } from "./icons.tsx";
import { ModelPicker } from "./ModelPicker.tsx";
import { PermissionPicker } from "./PermissionPicker.tsx";
import { runtimeModesFor } from "./runtimeModes.ts";
import { type SettingsFocus, store, useProjects } from "./store.ts";
import { Tabs } from "./Tabs.tsx";
import { UsageTab } from "./UsageTab.tsx";
import { formatCount } from "./view.ts";

function SettingRow({
  id,
  label,
  hint,
  children,
}: {
  readonly id: string;
  readonly label: string;
  readonly hint?: string;
  readonly children: ReactNode;
}) {
  return (
    <div>
      <span className="fl" id={id}>
        {label}
        {hint && <small>{hint}</small>}
      </span>
      {children}
    </div>
  );
}

/** Runs `save` when the field unmounts too, because closing a dialog does not always blur it. */
function useSaveOnLeave(save: () => void): void {
  const latest = useRef(save);
  useEffect(() => {
    latest.current = save;
  });
  useEffect(() => () => latest.current(), []);
}

function TitleField({ channel }: { readonly channel: Channel }) {
  const { t } = useI18n();
  const [title, setTitle] = useState(channel.title);
  const saved = useRef(channel.title);
  const save = () => {
    const next = title.trim();
    if (!next) {
      setTitle(saved.current);
      return;
    }
    if (next === saved.current) return;
    const previous = saved.current;
    saved.current = next;
    void store.run(channel.id, api.updateChannel(channel.id, { title: next })).then((ok) => {
      if (!ok) saved.current = previous;
    });
  };
  useSaveOnLeave(save);
  return (
    <div>
      <label htmlFor="settings-title">{t("dialog.settings.name")}</label>
      <input
        id="settings-title"
        className="field"
        autoComplete="off"
        value={title}
        onChange={(event) => setTitle(event.target.value)}
        onBlur={save}
        onKeyDown={(event) => {
          const composing = event.nativeEvent.isComposing || event.keyCode === 229;
          if (event.key === "Enter" && !composing) save();
        }}
      />
    </div>
  );
}

function InstructionsField({
  channel,
  focus,
}: {
  readonly channel: Channel;
  readonly focus: boolean;
}) {
  const { t } = useI18n();
  // Text that failed to save outlives the dialog.
  const unsavedKey = `t3-projects:instructions:${channel.id}`;
  const [text, setText] = useState(
    () => sessionStorage.getItem(unsavedKey) ?? channel.instructions,
  );
  const saved = useRef(channel.instructions);
  const save = () => {
    if (text === saved.current) return;
    const previous = saved.current;
    saved.current = text;
    sessionStorage.setItem(unsavedKey, text);
    void store.run(channel.id, api.updateChannel(channel.id, { instructions: text })).then((ok) => {
      if (ok && sessionStorage.getItem(unsavedKey) === text) sessionStorage.removeItem(unsavedKey);
      if (!ok) saved.current = previous;
    });
  };
  useSaveOnLeave(save);
  return (
    <div>
      <label htmlFor="settings-instructions">
        {t("context.instructions")}
        <small className="n">
          {formatCount(text.length)} / {formatCount(MAX_CHANNEL_INSTRUCTIONS_LENGTH)}
        </small>
      </label>
      <textarea
        id="settings-instructions"
        className="field area"
        rows={4}
        maxLength={MAX_CHANNEL_INSTRUCTIONS_LENGTH}
        data-autofocus={focus ? "" : undefined}
        value={text}
        onChange={(event) => setText(event.target.value)}
        onBlur={save}
      />
    </div>
  );
}

function GeneralTab({
  channel,
  focus,
}: {
  readonly channel: Channel;
  readonly focus: SettingsFocus;
}) {
  const { t } = useI18n();
  const { meta, link, health } = useProjects();
  const offline = link !== "online";
  const update = (patch: Parameters<typeof api.updateChannel>[1]) =>
    void store.run(channel.id, api.updateChannel(channel.id, patch));
  const modes = runtimeModesFor(meta, channel.defaultModelSelection);

  const pickWorkerModel = (selection: ModelSelectionRef) => {
    const supported = runtimeModesFor(meta, selection);
    const [fallback] = supported;
    // The new provider may not offer the current mode.
    const mode = supported.includes(channel.defaultRuntimeMode) ? undefined : fallback;
    update({ defaultModelSelection: selection, ...(mode ? { defaultRuntimeMode: mode } : {}) });
  };

  return (
    <div className="form">
      <TitleField channel={channel} />
      <InstructionsField channel={channel} focus={focus === "instructions"} />
      <SettingRow id="settings-coordinator" label={t("dialog.settings.coordinatorModel")}>
        <ModelPicker
          labelledBy="settings-coordinator"
          meta={meta}
          value={channel.coordinatorModelSelection}
          onChange={(selection) => update({ coordinatorModelSelection: selection })}
          // This one changes a running T3 thread, not only a default.
          disabled={offline || health?.t3Connected !== true}
        />
      </SettingRow>
      <div className="two">
        <SettingRow
          id="settings-worker"
          label={t("dialog.settings.workerModel")}
          hint={t("dialog.settings.newThreads")}
        >
          <ModelPicker
            labelledBy="settings-worker"
            meta={meta}
            value={channel.defaultModelSelection}
            onChange={pickWorkerModel}
            disabled={offline}
          />
        </SettingRow>
        <SettingRow
          id="settings-mode"
          label={t("permissions.title")}
          hint={t("dialog.settings.newThreads")}
        >
          <PermissionPicker
            labelledBy="settings-mode"
            modes={modes}
            value={channel.defaultRuntimeMode}
            onChange={(mode) => update({ defaultRuntimeMode: mode })}
            disabled={offline}
          />
        </SettingRow>
      </div>
      <div className="govern">
        <button
          type="button"
          className="btn line"
          disabled={offline}
          onClick={() => void togglePause(channel)}
        >
          <Icon name={channel.pausedAt ? "play" : "pause"} />
          {t(channel.pausedAt ? "channel.resume" : "channel.pause")}
        </button>
        <button
          type="button"
          className="btn line"
          disabled={offline || health?.t3Connected !== true}
          onClick={() => {
            store.closeDialog();
            void restartCoordinator(channel);
          }}
        >
          <Icon name="refresh-cw" />
          {t("channel.restartCoordinator")}
        </button>
        <button
          type="button"
          className="btn line"
          disabled={offline}
          onClick={() => {
            store.closeDialog();
            void archiveChannel(channel);
          }}
        >
          <Icon name="archive" />
          {t("channel.archive")}
        </button>
      </div>
    </div>
  );
}

export function SettingsDialog({
  channel,
  focus,
}: {
  readonly channel: Channel;
  readonly focus: SettingsFocus;
}) {
  const { t } = useI18n();
  const [tab, setTab] = useState<"general" | "usage">("general");
  return (
    <Dialog className="modal set" label={t("channel.settings")}>
      <header className="set-head">
        <h2>{t("channel.settings")}</h2>
        <Tabs
          tabs={[
            { id: "general", label: t("dialog.settings.general") },
            { id: "usage", label: t("dialog.settings.usage") },
          ]}
          selected={tab}
          onSelect={setTab}
        />
      </header>
      <div className="set-body" role="tabpanel">
        {tab === "general" ? (
          <GeneralTab channel={channel} focus={focus} />
        ) : (
          <UsageTab channelId={channel.id} />
        )}
      </div>
    </Dialog>
  );
}

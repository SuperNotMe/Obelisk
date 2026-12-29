import type { ModelSelectionRef, RuntimeMode, T3MetaSnapshot } from "@t3-projects/contracts";
import { useEffect, useState } from "react";

import { api, errorText } from "./api.ts";
import { Dialog } from "./Dialog.tsx";
import { restoreDraft } from "./drafts.ts";
import { type MessageKey, useI18n } from "./i18n/index.ts";
import { ModelPicker } from "./ModelPicker.tsx";
import { findModel, selectModel, usableProviders } from "./modelOptions.ts";
import { PermissionPicker } from "./PermissionPicker.tsx";
import { Picker } from "./Picker.tsx";
import { runtimeModesFor } from "./runtimeModes.ts";
import { focusSoon, store, useProjects } from "./store.ts";
import { liveChannels } from "./view.ts";

function problemOf(meta: T3MetaSnapshot | null, online: boolean): MessageKey | null {
  if (!online) return "common.serviceOffline";
  if (!meta) return null;
  if (!meta.connected) return "common.t3Offline";
  if (meta.projects.length === 0) return "dialog.createChannel.noProjects";
  return usableProviders(meta).length === 0 ? "dialog.createChannel.noModels" : null;
}

export function CreateChannelDialog() {
  const { t } = useI18n();
  const { meta, link, channels, activeId } = useProjects();
  const current = liveChannels(channels).find((channel) => channel.id === activeId);
  const [title, setTitle] = useState("");
  const [goal, setGoal] = useState("");
  const [pickedProject, setPickedProject] = useState<string | null>(null);
  const [pickedModel, setPickedModel] = useState<ModelSelectionRef | null>(null);
  const [pickedMode, setPickedMode] = useState<RuntimeMode | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  // Projects and models change in T3 Code while this page stays open.
  useEffect(() => void store.loadMeta(), []);

  const providers = usableProviders(meta);
  const projectId = pickedProject ?? current?.targetT3ProjectId;
  const project = meta?.projects.find((entry) => entry.id === projectId) ?? meta?.projects[0];
  const offered = (selection: ModelSelectionRef | null | undefined) => {
    if (!selection) return undefined;
    const { provider, model } = findModel(meta, selection);
    return provider?.available && model
      ? selectModel(provider.instanceId, model, selection.options)
      : undefined;
  };
  const [firstProvider] = providers;
  const firstModel =
    firstProvider?.models.find((entry) => entry.isDefault) ?? firstProvider?.models[0];
  const model =
    offered(pickedModel) ??
    offered(current?.defaultModelSelection) ??
    (firstProvider && firstModel && selectModel(firstProvider.instanceId, firstModel, undefined));
  const modes = model ? runtimeModesFor(meta, model) : [];
  const mode = pickedMode && modes.includes(pickedMode) ? pickedMode : modes[0];
  const problem = problemOf(meta, link === "online");
  const ready = !problem && project && model && mode && title.trim() && !busy;

  const create = async () => {
    if (!ready) return;
    setBusy(true);
    setError(null);
    try {
      const { state } = await api.createChannel({
        title: title.trim(),
        targetT3ProjectId: project.id,
        defaultModelSelection: model,
        defaultRuntimeMode: mode,
      });
      const { id } = state.channel;
      // Added before the goal goes out, so this snapshot cannot replace what the goal sets off.
      store.addChannel(state);
      store.closeDialog();
      focusSoon("#channel-composer");
      const text = goal.trim();
      if (text && !(await store.run(id, api.sendToChannel(id, text)))) restoreDraft(id, text);
    } catch (cause) {
      setError(cause);
      setBusy(false);
    }
  };

  return (
    <Dialog className="modal" label={t("channel.new")}>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void create();
        }}
      >
        <h2>{t("channel.new")}</h2>
        <div className="form">
          <div>
            <label htmlFor="create-title">{t("dialog.createChannel.name")}</label>
            <input
              id="create-title"
              className="field"
              data-autofocus
              autoComplete="off"
              value={title}
              onChange={(event) => setTitle(event.target.value)}
            />
          </div>
          <div>
            <label htmlFor="create-goal">{t("dialog.createChannel.goal")}</label>
            <textarea
              id="create-goal"
              className="field area"
              rows={3}
              value={goal}
              onChange={(event) => setGoal(event.target.value)}
            />
          </div>
          <div className="trio">
            <Picker
              label={t("dialog.createChannel.repository")}
              value={project?.title ?? t("dialog.createChannel.repository")}
              items={
                meta?.projects.map((entry) => ({
                  label: entry.title,
                  checked: entry.id === project?.id,
                  run: () => setPickedProject(entry.id),
                })) ?? []
              }
            />
            <ModelPicker
              label={t("dialog.createChannel.defaultModel")}
              meta={meta}
              value={model ?? null}
              onChange={setPickedModel}
            />
            <PermissionPicker modes={modes} value={mode ?? null} onChange={setPickedMode} />
          </div>
          {(problem !== null || error !== null) && (
            <p className="fail" role="alert">
              {problem ? t(problem) : errorText(error)}
              {problem && (
                <button
                  type="button"
                  className="btn soft tiny"
                  onClick={() => {
                    store.reconnect();
                    void store.loadMeta();
                  }}
                >
                  {t("common.retry")}
                </button>
              )}
            </p>
          )}
        </div>
        <footer>
          <button type="button" className="btn line md" onClick={store.closeDialog}>
            {t("common.cancel")}
          </button>
          <button type="submit" className="btn main md" disabled={!ready}>
            {t("common.create")}
          </button>
        </footer>
      </form>
    </Dialog>
  );
}

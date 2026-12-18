import { useEffect, useMemo, useState, type FormEvent } from "react";
import {
  DEFAULT_MODEL_BY_PROVIDER,
  type EnvironmentId,
  type ProjectId,
  type ProviderInstanceId,
  type ThreadId,
} from "@t3tools/contracts";
import { FolderPlusIcon, MessageSquarePlusIcon, XIcon } from "lucide-react";

import { saveBrief } from "./SessionOverview";
import { cn, newProjectId, newThreadId } from "~/lib/utils";
import { useProjects } from "~/state/entities";
import { useEnvironmentProviders, usePrimaryEnvironmentId } from "~/state/environments";
import { projectEnvironment } from "~/state/projects";
import { threadEnvironment } from "~/state/threads";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useAtomCommand } from "~/state/use-atom-command";

const LAST_NEW_SESSION_PREFS_KEY = "foreman-new-graph-session-v1";

type ContextMode = "personal" | "lean";

interface SavedNewSessionPrefs {
  readonly projectId?: string;
  readonly providerInstanceId?: string;
  readonly model?: string;
  readonly openInChat?: boolean;
  readonly contextModeByProvider?: Readonly<Record<string, ContextMode>>;
}

function readSavedPrefs(): SavedNewSessionPrefs {
  try {
    const raw = window.localStorage.getItem(LAST_NEW_SESSION_PREFS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as SavedNewSessionPrefs;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function writeSavedPrefs(prefs: SavedNewSessionPrefs) {
  try {
    window.localStorage.setItem(LAST_NEW_SESSION_PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // Storage unavailable.
  }
}

function updateSavedPrefs(patch: Partial<SavedNewSessionPrefs>) {
  writeSavedPrefs({ ...readSavedPrefs(), ...patch });
}

function readSavedContextModes(): Record<string, ContextMode> {
  const raw = readSavedPrefs().contextModeByProvider;
  const modes: Record<string, ContextMode> = {};
  if (raw && typeof raw === "object") {
    for (const [providerId, value] of Object.entries(raw)) {
      if (value === "personal" || value === "lean") modes[providerId] = value;
    }
  }
  return modes;
}

function defaultContextMode(
  provider: { readonly instanceId?: string; readonly driver?: string } | null,
): ContextMode {
  return provider?.instanceId === "opencode" || provider?.driver === "opencode"
    ? "lean"
    : "personal";
}

function providerShortLabel(driver: string, displayName?: string): string {
  if (displayName?.trim()) return displayName.trim();
  switch (driver) {
    case "antigravity":
      return "Antigravity";
    case "claudeAgent":
      return "Claude";
    case "codex":
      return "Codex";
    case "opencode":
      return "OpenCode";
    case "cursor":
      return "Cursor";
    default:
      return driver;
  }
}

export interface NewGraphSessionModalProps {
  readonly defaultEnvironmentId: EnvironmentId | null;
  readonly defaultProjectId?: ProjectId | null;
  readonly defaultProviderInstanceId?: ProviderInstanceId | null;
  readonly defaultModel?: string | null;
  readonly onClose: () => void;
  readonly onCreated: (result: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly openInChat: boolean;
  }) => void;
}

export function NewGraphSessionModal({
  defaultEnvironmentId,
  defaultProjectId = null,
  defaultProviderInstanceId = null,
  defaultModel = null,
  onClose,
  onCreated,
}: NewGraphSessionModalProps) {
  const projects = useProjects();
  const providersByEnvironment = useEnvironmentProviders();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const createThreadCmd = useAtomCommand(threadEnvironment.create, { reportFailure: false });
  const createProjectCmd = useAtomCommand(projectEnvironment.create, { reportFailure: false });

  const saved = useMemo(() => readSavedPrefs(), []);

  const initialProjectId = useMemo(() => {
    if (saved.projectId && projects.some((p) => p.id === saved.projectId)) {
      return saved.projectId;
    }
    if (defaultProjectId && projects.some((p) => p.id === defaultProjectId)) {
      return defaultProjectId;
    }
    return projects[0]?.id ?? "__custom__";
  }, [defaultProjectId, projects, saved.projectId]);

  const [title, setTitle] = useState("");
  const [selectedProjectId, setSelectedProjectId] = useState<string>(initialProjectId);
  const [customPath, setCustomPath] = useState("");
  const [openInChat, setOpenInChat] = useState<boolean>(saved.openInChat ?? true);
  const [contextModeByProvider, setContextModeByProvider] = useState<
    Record<string, ContextMode>
  >(readSavedContextModes);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // If projects arrive shortly after mount while we fell back to "__custom__", switch to initial project.
  useEffect(() => {
    if (selectedProjectId === "__custom__" && customPath.length === 0 && initialProjectId !== "__custom__") {
      setSelectedProjectId(initialProjectId);
    }
  }, [customPath.length, initialProjectId, selectedProjectId]);

  const selectedProject = useMemo(
    () => projects.find((p) => p.id === selectedProjectId) ?? null,
    [projects, selectedProjectId],
  );

  const targetEnvironmentId =
    selectedProject?.environmentId ??
    defaultEnvironmentId ??
    projects[0]?.environmentId ??
    primaryEnvironmentId ??
    null;

  const availableProviders = useMemo(() => {
    const all = (targetEnvironmentId ? providersByEnvironment.get(targetEnvironmentId) : undefined) ?? [];
    const enabled = all.filter((p) => p.enabled);
    const withModels = enabled.filter((p) => p.models.length > 0);
    return withModels.length > 0 ? withModels : enabled;
  }, [providersByEnvironment, targetEnvironmentId]);

  const initialProviderId = useMemo(() => {
    if (
      saved.providerInstanceId &&
      availableProviders.some((p) => p.instanceId === saved.providerInstanceId)
    ) {
      return saved.providerInstanceId;
    }
    if (
      defaultProviderInstanceId &&
      availableProviders.some((p) => p.instanceId === defaultProviderInstanceId)
    ) {
      return defaultProviderInstanceId;
    }
    return availableProviders[0]?.instanceId ?? "";
  }, [availableProviders, defaultProviderInstanceId, saved.providerInstanceId]);

  const [providerInstanceId, setProviderInstanceId] = useState<string>(initialProviderId);

  // Sync provider if config finishes loading or environment changes.
  useEffect(() => {
    if (
      availableProviders.length > 0 &&
      !availableProviders.some((p) => p.instanceId === providerInstanceId)
    ) {
      setProviderInstanceId(initialProviderId);
    }
  }, [availableProviders, initialProviderId, providerInstanceId]);

  const activeProvider = useMemo(
    () => availableProviders.find((p) => p.instanceId === providerInstanceId) ?? availableProviders[0] ?? null,
    [availableProviders, providerInstanceId],
  );

  const activeProviderModels = useMemo(() => {
    if (!activeProvider) return [];
    if (activeProvider.models.length > 0) return activeProvider.models;
    const fallbackSlug = DEFAULT_MODEL_BY_PROVIDER[activeProvider.driver];
    return fallbackSlug ? [{ slug: fallbackSlug, name: fallbackSlug, isDefault: true }] : [];
  }, [activeProvider]);

  const [modelSlug, setModelSlug] = useState<string>(() => {
    if (saved.model && activeProviderModels.some((m) => m.slug === saved.model)) return saved.model;
    if (defaultModel && activeProviderModels.some((m) => m.slug === defaultModel)) return defaultModel;
    return activeProviderModels.find((m) => m.isDefault)?.slug ?? activeProviderModels[0]?.slug ?? "";
  });

  useEffect(() => {
    if (activeProviderModels.length === 0) return;
    if (activeProviderModels.some((m) => m.slug === modelSlug)) return;
    if (
      saved.providerInstanceId === activeProvider?.instanceId &&
      saved.model &&
      activeProviderModels.some((m) => m.slug === saved.model)
    ) {
      setModelSlug(saved.model);
      return;
    }
    setModelSlug(
      activeProviderModels.find((m) => m.isDefault)?.slug ?? activeProviderModels[0]?.slug ?? "",
    );
  }, [activeProvider, activeProviderModels, modelSlug, saved.model, saved.providerInstanceId]);

  const contextMode: ContextMode = activeProvider
    ? (contextModeByProvider[activeProvider.instanceId] ?? defaultContextMode(activeProvider))
    : "personal";

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [onClose]);

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    if (!targetEnvironmentId) {
      setError("No connected environment available.");
      return;
    }
    if (!activeProvider || !modelSlug) {
      setError("Select an available provider and model.");
      return;
    }

    setBusy(true);
    setError(null);
    try {
      let projectId: ProjectId;
      let fallbackTitle = "New session";

      if (selectedProjectId === "__custom__") {
        const trimmedPath = customPath.trim();
        if (!trimmedPath) {
          setError("Enter a folder path or choose an existing project.");
          setBusy(false);
          return;
        }
        const normalized = trimmedPath.replace(/\/+$/, "") || "/";
        const existingByPath = projects.find(
          (p) =>
            p.environmentId === targetEnvironmentId &&
            (p.workspaceRoot.replace(/\/+$/, "") || "/") === normalized,
        );
        if (existingByPath) {
          projectId = existingByPath.id;
          fallbackTitle = existingByPath.title;
        } else {
          const baseName = normalized.split("/").filter(Boolean).pop() ?? "Workspace";
          projectId = newProjectId();
          const projRes = await createProjectCmd({
            environmentId: targetEnvironmentId,
            input: {
              projectId,
              title: baseName,
              workspaceRoot: normalized,
              createWorkspaceRootIfMissing: false,
            },
          });
          if (projRes._tag === "Failure") {
            if (!isAtomCommandInterrupted(projRes)) {
              const cause = squashAtomCommandFailure(projRes);
              setError(
                cause instanceof Error ? cause.message : String(cause ?? "Failed to add folder."),
              );
            }
            setBusy(false);
            return;
          }
          fallbackTitle = baseName;
        }
      } else if (selectedProject) {
        projectId = selectedProject.id;
        fallbackTitle = selectedProject.title;
      } else {
        setError("Choose a project folder.");
        setBusy(false);
        return;
      }

      const threadId = newThreadId();
      const finalTitle = title.trim() || `${fallbackTitle} session`;
      const res = await createThreadCmd({
        environmentId: targetEnvironmentId,
        input: {
          threadId,
          projectId,
          title: finalTitle,
          modelSelection: {
            instanceId: activeProvider.instanceId,
            model: modelSlug,
          },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        },
      });
      if (res._tag === "Failure") {
        if (!isAtomCommandInterrupted(res)) {
          const cause = squashAtomCommandFailure(res);
          setError(
            cause instanceof Error ? cause.message : String(cause ?? "Failed to create session."),
          );
        }
        setBusy(false);
        return;
      }

      if (activeProvider.instanceId !== "qwen-bare" && targetEnvironmentId === primaryEnvironmentId) {
        try {
          await saveBrief(threadId, { mode: contextMode });
        } catch {
          window.alert("Session created. The context choice could not be saved. Check its brief before messaging.");
          onCreated({ environmentId: targetEnvironmentId, threadId, openInChat: false });
          return;
        }
      }
      const contextModeByProvider = {
        ...readSavedContextModes(),
        [activeProvider.instanceId]: contextMode,
      };
      setContextModeByProvider(contextModeByProvider);
      writeSavedPrefs({
        ...saved,
        projectId,
        providerInstanceId: activeProvider.instanceId,
        model: modelSlug,
        openInChat,
        contextModeByProvider,
      });

      onCreated({
        environmentId: targetEnvironmentId,
        threadId,
        openInChat,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  };

  return (
    <div
      data-graph-ui
      onClick={onClose}
      className="absolute inset-0 z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-xs"
    >
      <form
        onClick={(e) => e.stopPropagation()}
        onSubmit={(e) => void handleSubmit(e)}
        className="max-h-full w-full max-w-md space-y-3.5 overflow-y-auto overscroll-contain rounded-xl border border-border bg-popover p-4 text-xs text-popover-foreground shadow-2xl"
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <MessageSquarePlusIcon className="size-4 text-primary" />
            <h3 className="text-sm font-semibold">New Session</h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close new session dialog"
            className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <XIcon className="size-4" />
          </button>
        </div>

        {/* Title */}
        <label className="block space-y-1">
          <span className="text-[11px] font-medium text-muted-foreground">Session name</span>
          <input
            autoFocus
            type="text"
            maxLength={120}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="e.g. fumaris lighting fix (optional)"
            className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-xs text-foreground placeholder:text-muted-foreground/60 focus:border-primary focus:outline-none"
          />
        </label>

        {/* Project / Folder */}
        <div className="space-y-1.5">
          <label className="block space-y-1">
            <span className="text-[11px] font-medium text-muted-foreground">Project / folder</span>
            <select
              value={selectedProjectId}
              onChange={(e) => setSelectedProjectId(e.target.value)}
              className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-xs text-foreground focus:border-primary focus:outline-none"
            >
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.title} — {p.workspaceRoot}
                </option>
              ))}
              <option value="__custom__">+ Custom folder path…</option>
            </select>
          </label>
          {selectedProjectId === "__custom__" ? (
            <div className="flex items-center gap-1.5">
              <FolderPlusIcon className="size-3.5 shrink-0 text-muted-foreground" />
              <input
                type="text"
                value={customPath}
                onChange={(e) => setCustomPath(e.target.value)}
                placeholder="/home/mrbcftw/Documents/code/..."
                className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-[11px] text-foreground placeholder:text-muted-foreground/60 focus:border-primary focus:outline-none"
              />
            </div>
          ) : null}
        </div>

        {/* Provider */}
        <div className="space-y-1.5">
          <span className="block text-[11px] font-medium text-muted-foreground">Provider</span>
          {availableProviders.length === 0 ? (
            <p className="rounded-md border border-border/60 bg-muted/30 px-2.5 py-2 text-[11px] text-muted-foreground">
              No enabled providers loaded yet.
            </p>
          ) : (
            <div className="flex flex-wrap gap-1.5">
              {availableProviders.map((provider) => {
                const active = provider.instanceId === activeProvider?.instanceId;
                return (
                  <button
                    key={provider.instanceId}
                    type="button"
                    onClick={() => setProviderInstanceId(provider.instanceId)}
                    className={cn(
                      "rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors",
                      active
                        ? "border-primary/60 bg-primary/15 text-foreground"
                        : "border-border/70 bg-background/60 text-muted-foreground hover:bg-accent hover:text-foreground",
                    )}
                  >
                    {providerShortLabel(provider.driver, provider.displayName)}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {/* Model */}
        {activeProvider ? (
          <label className="block space-y-1">
            <span className="text-[11px] font-medium text-muted-foreground">Model</span>
            <select
              value={modelSlug}
              onChange={(e) => setModelSlug(e.target.value)}
              className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-xs text-foreground focus:border-primary focus:outline-none"
            >
              {activeProviderModels.map((m) => (
                <option key={m.slug} value={m.slug}>
                  {m.name}
                  {m.isDefault ? " (default)" : ""}
                </option>
              ))}
            </select>
          </label>
        ) : null}

        {/* Open in chat option */}
        {activeProvider?.instanceId==="qwen-bare" ? <p className="text-xs text-muted-foreground">Bare · Local text chat only. No tools, project files or hub.</p> :
          targetEnvironmentId===primaryEnvironmentId && <label className="flex items-center justify-between gap-2 text-xs">
            <span>Context</span>
            <select
              aria-label="Context"
              value={contextMode}
              onChange={(e) => {
                if (!activeProvider) return;
                const nextMode: ContextMode = e.target.value === "lean" ? "lean" : "personal";
                const nextModes = {
                  ...contextModeByProvider,
                  [activeProvider.instanceId]: nextMode,
                };
                setContextModeByProvider(nextModes);
                updateSavedPrefs({ contextModeByProvider: nextModes });
              }}
              className="rounded-lg border border-border bg-background px-2 py-2"
            >
              <option value="personal">Personal · T3 Code tools</option>
              <option value="lean">Lean · Provider only</option>
            </select></label>}
        <label className="flex cursor-pointer items-center gap-2 pt-0.5 text-xs text-muted-foreground">
          <input
            type="checkbox"
            checked={openInChat}
            onChange={(e) => setOpenInChat(e.target.checked)}
          />
          <span>Open session in chat right away</span>
        </label>

        {error ? (
          <p className="rounded-md border border-red-500/40 bg-red-500/10 px-2.5 py-1.5 text-[11px] text-red-400">
            {error}
          </p>
        ) : null}

        <div className="flex items-center justify-end gap-2 pt-1">
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            className="rounded-md border border-border px-3 py-1.5 text-xs hover:bg-accent disabled:opacity-40"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={busy || !activeProvider || !modelSlug}
            className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:opacity-90 disabled:opacity-40"
          >
            <MessageSquarePlusIcon className="size-3.5" />
            <span>{busy ? "Creating…" : "Create Session"}</span>
          </button>
        </div>
      </form>
    </div>
  );
}

import type {
  ContextInsightBucket,
  ContextInsightCategoryId,
} from "@t3tools/contracts/contextInsight";
import { msg } from "gt-react";
import {
  Archive,
  Brain,
  Code,
  Ellipsis,
  FileText,
  Folder,
  Globe,
  GraduationCap,
  Image,
  Info,
  List,
  type LucideIcon,
  MessageSquare,
  Plug,
  SlidersHorizontal,
  Split,
  SquareTerminal,
} from "lucide-react";

import type { MessageResolver } from "../../i18n/messages";

interface ContextCategoryMeta {
  /** Ledger and reader label. */
  readonly label: string;
  /** Treemap tile label, where space is short. */
  readonly short: string;
  readonly icon: LucideIcon;
}

export const CONTEXT_CATEGORY_META: Readonly<
  Record<ContextInsightCategoryId, ContextCategoryMeta>
> = {
  compaction: { label: msg("Checkpoint"), short: msg("Checkpoint"), icon: Archive },
  shell: { label: msg("Shell"), short: msg("Shell"), icon: SquareTerminal },
  agents: { label: msg("Subagents"), short: msg("Subagents"), icon: Split },
  codemode: { label: msg("Tools"), short: msg("Tools"), icon: Code },
  files: { label: msg("Files"), short: msg("Files"), icon: FileText },
  media: { label: msg("Images"), short: msg("Images"), icon: Image },
  chat: { label: msg("Messages"), short: msg("Messages"), icon: MessageSquare },
  reasoning: { label: msg("Thinking"), short: msg("Thinking"), icon: Brain },
  notices: { label: msg("Notices"), short: msg("Notices"), icon: Info },
  skills: { label: msg("Skills"), short: msg("Skills"), icon: GraduationCap },
  cm_catalog: { label: msg("Tool catalog"), short: msg("Catalog"), icon: List },
  mcp: { label: msg("MCP instructions"), short: msg("MCP"), icon: Plug },
  agents_local: {
    label: msg("AGENTS.md (project)"),
    short: msg("Project AGENTS"),
    icon: Folder,
  },
  agents_global: {
    label: msg("AGENTS.md (global)"),
    short: msg("Global AGENTS"),
    icon: Globe,
  },
  baseline: { label: msg("System"), short: msg("System"), icon: SlidersHorizontal },
  unattributed: { label: msg("Unattributed"), short: msg("Unattributed"), icon: Ellipsis },
};

export function contextBucketLabel(
  bucket: Pick<ContextInsightBucket, "id" | "count">,
  resolve: MessageResolver,
  form: "label" | "short" = "label",
): string {
  const { count } = bucket;
  if (bucket.id === "agents_local" && count > 1) return resolve(msg`AGENTS.md (${{ count }} dirs)`);
  if (bucket.id === "agents_global" && count > 1) {
    return resolve(msg`AGENTS.md (${{ count }} global)`);
  }
  return resolve(CONTEXT_CATEGORY_META[bucket.id][form]);
}

import { realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import {
  experimental_fileReadPresentation as nativeFileReadPresentation,
  experimental_planStepsPresentation as planStepsPresentation,
  experimental_presentationFileName as presentationFileName,
  experimental_presentationTitle as presentationTitle,
  experimental_searchPresentation as searchPresentation,
  experimental_toolPresentation as toolPresentation,
  experimental_webSearchPresentation as webSearchPresentation,
  experimental_withTitle as withTitle,
  LOCAL_BASH_TASK_TYPE,
  type DynamicTool,
} from "@get-bb/plugin-sdk/provider-bridge";
import {
  firstInputString,
  inputRecord,
  isSubagentTool,
  stringValue,
  usageTotal,
  type BackgroundCompletionState,
  type OpenCodeRecord,
  type UsageTotals,
} from "../types.ts";

type RecordValue = OpenCodeRecord;

const MAX_TOUCHED_PATHS = 16;

export const LOCAL_AGENT_TASK_TYPE = "local_agent";
export const LOCAL_IMAGE_TASK_TYPE = "local_image";
export const BACKGROUND_TASK_PREFIX = "bg:";

function isShellTool(name: string) {
  return name === "shell";
}

export function isImageTool(name: string) {
  return name === "generate_image";
}

function shellCommand(input: OpenCodeRecord) {
  return stringValue(input.command) ?? "";
}

function delegationLabel(input: OpenCodeRecord) {
  const agent = firstInputString(input, ["agent"]);
  const description = firstInputString(input, ["description", "prompt"]);
  return [agent, description].filter(Boolean).join(": ") || "OpenCode subagent";
}

export function backgroundTaskKey(callId: string) {
  return `${BACKGROUND_TASK_PREFIX}${callId}`;
}

export function backgroundTaskDescription(name: string, rawInput: unknown) {
  const input = inputRecord(rawInput);
  if (isShellTool(name)) return shellCommand(input) || "Shell command";
  if (isImageTool(name))
    return firstInputString(input, ["prompt"]) ?? "Image generation";
  return delegationLabel(input);
}

export function backgroundTaskItem(args: {
  familyId: string;
  taskType: string;
  description: string;
  outputFile?: string;
}) {
  return {
    type: "backgroundTask" as const,
    familyId: args.familyId,
    taskType: args.taskType,
    description: args.description || "Background task",
    status: "pending" as const,
    taskStatus: "running" as const,
    skipTranscript: false,
    foreground: false,
    ...(args.outputFile ? { outputFile: args.outputFile } : {}),
  };
}

export function backgroundTaskTaskType(name: string) {
  if (isImageTool(name)) return LOCAL_IMAGE_TASK_TYPE;
  return isSubagentTool(name) ? LOCAL_AGENT_TASK_TYPE : LOCAL_BASH_TASK_TYPE;
}

export function isBackgroundShellInput(name: string, rawInput: unknown) {
  return inputRecord(rawInput).background === true && isShellTool(name);
}

/** The shell ID a running tool success exposes for its task row. */
export function backgroundRunMetadata(name: string, rawMetadata: unknown) {
  const metadata = inputRecord(rawMetadata);
  if (stringValue(metadata.status) !== "running") return undefined;
  if (!isShellTool(name)) return undefined;
  const shellId = stringValue(metadata.shellID);
  return shellId ? { shellId } : undefined;
}

export type BackgroundCompletion = {
  kind: "shell" | "subagent" | "image";
  id: string;
  state: BackgroundCompletionState;
  text: string;
  /** Every saved file for a completed image report. */
  paths?: string[];
  /** The save stem an image report carries in its metadata. */
  stem?: string;
  exit?: number;
  timeout?: boolean;
};

function tagAttribute(attributes: string, name: string) {
  const match = attributes.match(new RegExp(`${name}="([^"]*)"`));
  return match?.[1];
}

/** An unknown state counts as an error, so a problem never reads as success. */
export function completionState(value: unknown): BackgroundCompletion["state"] {
  switch (value) {
    case "running":
    case "cancelled":
      return value;
    case "completed":
    case "succeeded":
      return "completed";
    case "interrupted":
      return "cancelled";
    default:
      return "error";
  }
}

const RESULT_OPEN = "<background-result ";
const RESULT_CLOSE = "</background-result>";

/**
 * Split OpenCode's `<background-result …>\n…\n</background-result>` wrapper.
 * Attributes are not escaped (a command may contain `>`), so they end at the
 * first `>\n`. String scans keep a malformed report from backtracking.
 */
function splitBackgroundResult(text: string) {
  const trimmed = text.trim();
  if (!trimmed.startsWith(RESULT_OPEN) || !trimmed.endsWith(RESULT_CLOSE))
    return undefined;
  const end = trimmed.indexOf(">\n");
  if (end < 0) return undefined;
  return {
    attributes: trimmed.slice(RESULT_OPEN.length, end),
    body: trimmed.slice(end + 2, -RESULT_CLOSE.length).trim(),
  };
}

/**
 * Reads a synthetic background report into a task completion. Kind and IDs
 * come from `metadata`; the tag's `state` wins because a subagent report is
 * `running` while the child still has background work, even though its
 * metadata says completed.
 */
export function parseBackgroundCompletion(
  rawData: unknown,
): BackgroundCompletion | undefined {
  const data = inputRecord(rawData);
  const metadata = inputRecord(data.metadata);
  const kind = stringValue(metadata.source);
  if (kind !== "shell" && kind !== "subagent" && kind !== "generate_image")
    return undefined;
  const text = stringValue(data.text) ?? "";
  const wrapper = splitBackgroundResult(text);
  const shellId = stringValue(metadata.shellID);
  const childId = stringValue(metadata.childID);
  const completionKind = kind === "generate_image" ? "image" : kind;
  const image =
    completionKind === "image" ? imageToolResult(metadata) : undefined;
  const jobId = image?.jobId ?? stringValue(metadata.jobID);
  const id =
    completionKind === "image"
      ? jobId
      : completionKind === "shell"
        ? (shellId ?? jobId)
        : childId;
  if (!id) return undefined;
  const state = completionState(
    tagAttribute(wrapper?.attributes ?? "", "state") ?? metadata.state,
  );
  const body = wrapper?.body ?? text.trim();
  const stem = image?.stem;
  const paths = image ? savedImagePathsFromReport(body, stem) : [];
  const exit =
    typeof metadata.exit === "number" && Number.isFinite(metadata.exit)
      ? metadata.exit
      : undefined;
  return {
    kind: completionKind,
    id,
    state,
    text: body,
    ...(paths.length > 0 ? { paths } : {}),
    ...(stem ? { stem } : {}),
    ...(exit !== undefined ? { exit } : {}),
    ...(metadata.timeout === true ? { timeout: true } : {}),
  };
}

const IMAGE_EXTENSIONS = [
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".svg",
  ".avif",
  ".heic",
  ".heif",
  ".bmp",
  ".tiff",
];

export function savedImagePath(stem: string | undefined, cwd: string) {
  if (!stem) return undefined;
  const file = isAbsolute(stem) ? stem : resolve(cwd, stem);
  const lower = file.toLowerCase();
  if (IMAGE_EXTENSIONS.some((ext) => lower.endsWith(ext)))
    return statSync(file, { throwIfNoEntry: false })?.isFile()
      ? file
      : undefined;
  for (const ext of IMAGE_EXTENSIONS)
    if (statSync(file + ext, { throwIfNoEntry: false })?.isFile())
      return file + ext;
  return undefined;
}

function splitSavedImagePaths(list: string, count: number, stem?: string) {
  const paths: string[] = [];
  let rest = list;
  for (let index = 1; stem && index < count; index++) {
    const at = rest.indexOf(`, ${stem}-${index}.`);
    if (at < 0) break;
    paths.push(rest.slice(0, at));
    rest = rest.slice(at + 2);
  }
  paths.push(rest);
  return paths.length === count ? paths : [list.split(", ")[0]];
}

function savedImagePathsFromReport(text: string, stem?: string) {
  const match =
    /^(?:Image request finished\. )?Saved (?:image|(\d+)(?: of \d+)? images): (.+?) \([^()\r\n]+\)(?:\.\r?$|; stopped at )/m.exec(
      text,
    );
  if (!match) return [];
  return splitSavedImagePaths(match[2], Number(match[1] ?? 1), stem);
}

export function imageToolResult(rawMetadata: unknown) {
  const metadata = inputRecord(rawMetadata);
  return {
    jobId: stringValue(metadata.jobID),
    stem: stringValue(metadata.path),
  };
}

const IMAGE_GENERATION_PRESENTATION = {
  label: { pending: "Generating image", completed: "Generated image" },
  icon: { glyph: "Palette" },
};

export function imageGenerationPresentation(title?: string) {
  return withTitle(
    IMAGE_GENERATION_PRESENTATION,
    presentationTitle(title ?? ""),
  );
}

export function imageGenerationRow(input: { prompt?: string; file?: string }) {
  const title =
    input.prompt ?? (input.file ? presentationFileName(input.file) : undefined);
  return {
    item: {
      type: "imageGeneration",
      prompt: input.prompt ?? null,
      path: null,
      error: null,
      transparentBackground: false,
    },
    presentation: imageGenerationPresentation(title),
  };
}

/**
 * `backgroundTask.usage` is all-or-nothing. Return undefined when OpenCode
 * recorded nothing, otherwise always all three required fields. BB currently
 * only reads `totalTokens`; tool counts are not tracked yet, so callers use 0.
 */
export function backgroundTaskUsage(
  usage: UsageTotals | undefined,
  startedAt: number,
  completedAt: number,
  toolUses = 0,
) {
  if (!usage) return undefined;
  const count = (value: number) =>
    Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
  const totalTokens = usageTotal({
    input: count(usage.input),
    output: count(usage.output),
    reasoning: count(usage.reasoning),
    cacheRead: count(usage.cacheRead),
    cacheWrite: count(usage.cacheWrite),
  });
  const durationMs =
    Number.isFinite(startedAt) && Number.isFinite(completedAt)
      ? Math.max(0, Math.floor(completedAt - startedAt))
      : 0;
  return {
    totalTokens,
    toolUses:
      Number.isFinite(toolUses) && toolUses > 0 ? Math.floor(toolUses) : 0,
    durationMs,
  };
}

function realpathOr(path: string) {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

export function sameDirectory(a: string, b: string): boolean {
  const left = resolve(a);
  const right = resolve(b);
  return left === right || realpathOr(left) === realpathOr(right);
}

/**
 * Workspace-relative path for a file OpenCode touched. OpenCode resolves
 * symlinks (for example /tmp -> /private/tmp on macOS) and reports paths
 * relative to the unresolved cwd, so compare real paths on both sides.
 */
export function workspacePath(
  cwd: string,
  file: string,
  realCwd = realpathOr(cwd),
): string {
  const absolute = resolve(cwd, file);
  for (const base of [cwd, realCwd]) {
    const rel = relative(base, absolute);
    if (rel && !rel.startsWith("..") && !isAbsolute(rel)) return rel;
  }
  const real = realpathOr(absolute);
  const rel = relative(realCwd, real);
  return rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel : absolute;
}

function fileChange(entry: RecordValue, cwd: string, realCwd: string) {
  const file = stringValue(entry.file);
  if (!file) return undefined;
  const path = workspacePath(cwd, file, realCwd);
  const kind =
    entry.status === "added"
      ? "add"
      : entry.status === "deleted"
        ? "delete"
        : "update";
  // Patch headers repeat OpenCode's own spelling of the path, which can climb
  // out through a symlinked cwd; show the workspace path instead.
  const raw = stringValue(entry.patch);
  const patch = raw && path !== file ? raw.split(file).join(path) : raw;
  return { path, kind, ...(patch ? { diff: patch } : {}) };
}

/**
 * OpenCode v2 edit tools report each file they touched with a unified patch:
 * `metadata.files: [{file, patch, status: added|modified|deleted}]`.
 */
export function metadataFileChanges(metadata: unknown, cwd: string) {
  return diffFileChanges(inputRecord(metadata).files, cwd);
}

/** `session.diff` returns the same file/patch/status shape as tool metadata. */
export function diffFileChanges(entries: unknown, cwd: string) {
  if (!Array.isArray(entries)) return [];
  const realCwd = realpathOr(cwd);
  return entries.flatMap((value: unknown) => {
    const entry = inputRecord(value);
    if (entry.more === true) return [];
    const change = fileChange(entry, cwd, realCwd);
    return change ? [change] : [];
  });
}

export function contentText(value: unknown) {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  return value
    .map((part: unknown) => {
      if (typeof part === "string") return part;
      return stringValue(inputRecord(part).text) ?? "";
    })
    .join("\n");
}

function isDirectory(path: string, cwd: string) {
  try {
    return statSync(resolve(cwd, path)).isDirectory();
  } catch {
    return false;
  }
}

function directoryRow(path: string) {
  return {
    item: { type: "search", mode: "list", query: path },
    presentation: {
      icon: { glyph: "FolderOpen" },
      label: { pending: "Listing files", completed: "Listed files" },
      title: path,
    },
  };
}

function fileReadRow(path: string) {
  return {
    item: { type: "fileRead", path },
    // BB's native file row supplies the path title itself. Keep the action
    // label as "Read", matching Pi, instead of "Read file".
    presentation: {
      ...nativeFileReadPresentation(path),
      label: { pending: "Reading", completed: "Read" },
    },
  };
}

/** BB has no cancelled step status, so cancelled todos leave the plan. */
function todoSteps(input: RecordValue) {
  return (Array.isArray(input.todos) ? input.todos : []).flatMap(
    (value: unknown) => {
      const todo = inputRecord(value);
      const step = stringValue(todo.content);
      if (!step || todo.status === "cancelled") return [];
      const status =
        todo.status === "completed"
          ? ("completed" as const)
          : todo.status === "in_progress"
            ? ("active" as const)
            : ("pending" as const);
      return [{ step, status }];
    },
  );
}

/**
 * OpenCode lists the calls a Code Mode run made in `metadata.toolCalls`. The
 * title names them; they are not separate rows because BB renders any nested
 * item as a subagent's work.
 */
export function codeModePresentation(toolCalls?: unknown) {
  const counts = new Map<string, number>();
  for (const call of Array.isArray(toolCalls) ? toolCalls : []) {
    const tool = stringValue(inputRecord(call).tool);
    if (tool) counts.set(tool, (counts.get(tool) ?? 0) + 1);
  }
  const names = [...counts].map(([tool, count]) =>
    count > 1 ? `${tool} ×${count}` : tool,
  );
  return withTitle(
    {
      icon: { glyph: "Code" },
      label: { pending: "Running code", completed: "Ran code" },
    },
    presentationTitle(names.join(", ")),
  );
}

function patchPaths(input: RecordValue) {
  const patchText = stringValue(input.patchText);
  if (!patchText) return undefined;
  const out: string[] = [];
  for (const match of patchText.matchAll(
    /^\*\*\*\s+(?:Add File|Update File|Move to|Delete File):\s*(.+?)\s*$/gm,
  )) {
    const file = match[1].trim();
    if (file) out.push(file);
  }
  return out.length ? [...new Set(out)].slice(0, MAX_TOUCHED_PATHS) : undefined;
}

function patchTitle(input: RecordValue) {
  return presentationTitle(
    patchPaths(input)?.[0] ?? stringValue(input.patchText) ?? "",
  );
}

export function touchedPaths(name: string, rawInput: unknown): string[] {
  const input = inputRecord(rawInput);
  if (["write", "edit"].includes(name)) {
    const path = stringValue(input.path);
    return path ? [path] : [];
  }
  if (name === "patch") return patchPaths(input) ?? [];
  return [];
}

/** Name a tool call by its most telling text argument. */
function argumentTitle(input: OpenCodeRecord) {
  return presentationTitle(
    firstInputString(input, [
      "description",
      "command",
      "query",
      "pattern",
      "url",
      "prompt",
      "text",
      "title",
      "name",
      "path",
      ...Object.keys(input),
    ]) ?? "",
  );
}

/**
 * OpenCode names MCP tools `<server>_<tool>`. Calls to the per-session BB
 * tool server render as the BB tool, with the presentation BB supplied.
 */
export function dynamicToolRow(
  serverName: string,
  tools: readonly DynamicTool[],
  name: string,
  rawInput: unknown,
) {
  const prefix = `${serverName}_`;
  if (!name.startsWith(prefix)) return undefined;
  const toolName = name.slice(prefix.length);
  const tool = tools.find((candidate) => candidate.name === toolName);
  const input = inputRecord(rawInput);
  return {
    item: { type: "tool", tool: toolName, args: input },
    presentation:
      tool?.presentation ??
      withTitle(toolPresentation(toolName), argumentTitle(input)),
  };
}

export function toolRow(tool: string, rawInput: unknown, cwd: string) {
  const input = inputRecord(rawInput);
  const path = stringValue(input.path);

  if (tool === "read" && path) {
    if (isDirectory(path, cwd)) return directoryRow(path);
    return fileReadRow(path);
  }

  if (tool === "grep" || tool === "glob") {
    const mode = tool === "grep" ? "content" : "path";
    const query = stringValue(input.pattern) ?? "";
    return {
      item: { type: "search", mode, query, ...(path ? { path } : {}) },
      presentation: searchPresentation({ mode, query }),
    };
  }

  if (isShellTool(tool)) {
    const command = shellCommand(input);
    return {
      item: {
        type: "command",
        command,
        cwd: stringValue(input.workdir) ?? cwd,
      },
      presentation: withTitle(
        {
          icon: { glyph: "Terminal" },
          label: { pending: "Running command", completed: "Ran command" },
        },
        presentationTitle(command),
      ),
    };
  }

  if (tool === "websearch") {
    const query = stringValue(input.query);
    return {
      item: { type: "webSearch", queries: query ? [query] : [] },
      presentation: webSearchPresentation(query),
    };
  }

  if (["write", "edit", "patch"].includes(tool)) {
    const title =
      tool === "patch"
        ? patchTitle(input)
        : path
          ? presentationTitle(path)
          : undefined;
    return {
      item: { type: "tool", tool, args: input },
      presentation: withTitle(
        {
          icon: { glyph: "Toolbox" },
          label: { pending: "Writing file", completed: "Wrote file" },
          suppress: true,
        },
        title,
      ),
    };
  }

  if (isSubagentTool(tool)) {
    // Rendered as BB's native delegation row. The router fills in the child
    // session once OpenCode reports it; until then the call ID stands in.
    return {
      item: {
        type: "delegation",
        childRef: "pending",
        label: delegationLabel(input),
        background: false,
      },
    };
  }

  if (tool === "skill") {
    return {
      item: { type: "tool", tool, args: input },
      presentation: withTitle(
        {
          icon: { glyph: "Toolbox" },
          label: { pending: "Loading skill", completed: "Loaded skill" },
        },
        presentationTitle(stringValue(input.id) ?? ""),
      ),
    };
  }

  if (tool === "todowrite") {
    const steps = todoSteps(input);
    if (steps.length)
      return {
        item: { type: "planSteps", steps },
        presentation: planStepsPresentation(steps),
      };
    return {
      item: { type: "tool", tool, args: input },
      presentation: {
        icon: { glyph: "Toolbox" },
        label: { pending: "Updating tasks", completed: "Updated tasks" },
      },
    };
  }

  if (tool === "question") {
    const questions = Array.isArray(input.questions)
      ? input.questions
      : undefined;
    const first = questions
      ?.map((value: unknown) => stringValue(inputRecord(value).question))
      .find(Boolean);
    return {
      item: { type: "tool", tool, args: input },
      presentation: withTitle(
        {
          icon: { glyph: "Toolbox" },
          label: { pending: "Asking question", completed: "Asked question" },
        },
        presentationTitle(first ?? ""),
      ),
    };
  }

  if (tool === "execute")
    return {
      item: { type: "tool", tool, args: input },
      presentation: codeModePresentation(),
    };

  return {
    item: { type: "tool", tool, args: input },
    presentation: withTitle(toolPresentation(tool), argumentTitle(input)),
  };
}

import { realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import {
  experimental_fileReadPresentation as nativeFileReadPresentation,
  experimental_planStepsPresentation as planStepsPresentation,
  experimental_presentationFileName as presentationFileName,
  experimental_presentationTitle as presentationTitle,
  experimental_searchPresentation as searchPresentation,
  experimental_toolPresentation as toolPresentation,
  experimental_webFetchPresentation as webFetchPresentation,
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
  return ["bash", "shell", "exec", "run", "command"].includes(
    name.toLowerCase(),
  );
}

export function isImageTool(name: string) {
  return name.toLowerCase() === "generate_image";
}

function shellCommand(input: OpenCodeRecord) {
  return firstInputString(input, ["command", "cmd", "script"]) ?? "";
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
  shellId?: string;
  jobId?: string;
  childId?: string;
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

export function completionState(value: unknown): BackgroundCompletion["state"] {
  switch (stringValue(value)?.toLowerCase()) {
    case "running":
      return "running";
    case "completed":
    case "succeeded":
      return "completed";
    case "error":
    case "failed":
      return "error";
    case "cancelled":
    case "canceled":
    case "killed":
    case "interrupted":
      return "cancelled";
    default:
      return "completed";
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
        ? (jobId ?? shellId)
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
    ...(shellId ? { shellId } : {}),
    ...(jobId ? { jobId } : {}),
    ...(childId ? { childId } : {}),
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

export function imageToolResult(rawMetadata: unknown, rawOutput?: unknown) {
  const metadata = inputRecord(rawMetadata);
  const output = inputRecord(rawOutput);
  return {
    jobId: stringValue(metadata.jobID) ?? stringValue(output.id),
    stem: stringValue(metadata.path) ?? stringValue(output.path),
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

function todoSteps(input: RecordValue) {
  const todos = Array.isArray(input.todos)
    ? input.todos
    : Array.isArray(input.items)
      ? input.items
      : undefined;
  if (!todos) return undefined;
  const steps = todos
    .map((value: unknown) => {
      const todo = inputRecord(value);
      const step = stringValue(todo.content ?? todo.text ?? todo.title);
      if (!step) return undefined;
      const status =
        todo.status === "completed" || todo.status === "done"
          ? ("completed" as const)
          : ("pending" as const);
      return { step, status };
    })
    .filter(
      (step): step is { step: string; status: "completed" | "pending" } =>
        step !== undefined,
    );
  return steps.length ? steps : undefined;
}

function patchPaths(input: RecordValue) {
  const patchText = stringValue(input.patchText ?? input.patch ?? input.diff);
  if (!patchText) return undefined;
  const out: string[] = [];
  for (const match of patchText.matchAll(
    /^\*\*\*\s+(?:Add File|Update File|Move to|Delete File|Rename to):\s*(.+?)\s*$/gm,
  )) {
    const file = match[1].trim();
    if (file) out.push(file);
  }
  return out.length ? [...new Set(out)].slice(0, MAX_TOUCHED_PATHS) : undefined;
}

function patchTitle(input: RecordValue) {
  return presentationTitle(
    patchPaths(input)?.[0] ??
      stringValue(input.patchText ?? input.patch ?? input.diff) ??
      "",
  );
}

export function touchedPaths(name: string, rawInput: unknown): string[] {
  const tool = name.toLowerCase();
  const input = inputRecord(rawInput);
  if (["write", "edit", "multiedit"].includes(tool)) {
    const path = firstInputString(input, [
      "filePath",
      "file_path",
      "path",
      "filename",
      "file",
    ]);
    return path ? [path] : [];
  }
  if (["apply_patch", "patch"].includes(tool)) {
    return (
      patchPaths(input) ??
      (() => {
        const path = firstInputString(input, [
          "filePath",
          "file_path",
          "path",
          "filename",
          "file",
        ]);
        return path ? [path] : [];
      })()
    );
  }
  return [];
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
  const fallbackTitle = presentationTitle(
    Object.values(input).find(
      (value): value is string =>
        typeof value === "string" && value.trim().length > 0,
    ) ?? "",
  );
  return {
    item: { type: "tool", tool: toolName, args: input },
    presentation: tool?.presentation ?? {
      ...toolPresentation(toolName),
      ...(fallbackTitle ? { title: fallbackTitle } : {}),
    },
  };
}

export function toolRow(name: string, rawInput: unknown, cwd: string) {
  const input = inputRecord(rawInput);
  const tool = name.toLowerCase();
  const path = firstInputString(input, [
    "filePath",
    "file_path",
    "path",
    "filename",
    "file",
  ]);

  if (["read", "read_file", "cat"].includes(tool) && path) {
    if (isDirectory(path, cwd)) return directoryRow(path);
    return fileReadRow(path);
  }

  if (["grep", "search", "codesearch", "code_search"].includes(tool)) {
    const query =
      firstInputString(input, ["pattern", "query", "search", "text"]) ?? "";
    return {
      item: {
        type: "search",
        mode: "content",
        query,
        ...(path ? { path } : {}),
      },
      presentation: searchPresentation({ mode: "content", query }),
    };
  }

  if (["glob", "find", "find_files"].includes(tool)) {
    const query =
      firstInputString(input, ["pattern", "filePattern", "query"]) ??
      path ??
      "";
    return {
      item: { type: "search", mode: "path", query },
      presentation: searchPresentation({ mode: "path", query }),
    };
  }

  if (["list", "ls", "list_directory", "list_files"].includes(tool)) {
    const query = path ?? ".";
    return {
      item: { type: "search", mode: "list", query },
      presentation: {
        icon: { glyph: "FolderOpen" },
        label: { pending: "Listing files", completed: "Listed files" },
        ...(presentationTitle(query)
          ? { title: presentationTitle(query) }
          : {}),
      },
    };
  }

  if (isShellTool(tool)) {
    const command = shellCommand(input);
    return {
      item: {
        type: "command",
        command,
        cwd: firstInputString(input, ["workdir", "cwd"]) ?? cwd,
      },
      presentation: {
        icon: { glyph: "Terminal" },
        label: { pending: "Running command", completed: "Ran command" },
        ...(presentationTitle(command)
          ? { title: presentationTitle(command) }
          : {}),
      },
    };
  }

  if (["websearch", "web_search", "search_web"].includes(tool)) {
    const query = firstInputString(input, ["query", "search", "q"]);
    return {
      item: { type: "webSearch", queries: query ? [query] : [] },
      presentation: webSearchPresentation(query),
    };
  }

  if (["webfetch", "web_fetch", "fetch", "read_web_page"].includes(tool)) {
    const url = firstInputString(input, ["url", "uri"]);
    if (url)
      return {
        item: { type: "webFetch", url, pattern: null },
        presentation: webFetchPresentation(url),
      };
  }

  if (["write", "edit", "apply_patch", "patch", "multiedit"].includes(tool)) {
    const title =
      tool === "apply_patch" || tool === "patch"
        ? (patchTitle(input) ?? (path ? presentationTitle(path) : undefined))
        : path
          ? presentationTitle(path)
          : undefined;
    return {
      item: { type: "tool", tool: name, args: input },
      presentation: {
        icon: { glyph: "Toolbox" },
        label: { pending: `Writing file`, completed: `Wrote file` },
        suppress: true,
        ...(title ? { title } : {}),
      },
    };
  }

  if (isSubagentTool(name)) {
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
    const title = presentationTitle(
      firstInputString(input, ["name", "skill", "id"]) ?? "",
    );
    return {
      item: { type: "tool", tool: name, args: input },
      presentation: {
        icon: { glyph: "Toolbox" },
        label: { pending: "Loading skill", completed: "Loaded skill" },
        ...(title ? { title } : {}),
      },
    };
  }

  if (tool === "todowrite" || tool === "todoread") {
    const steps = todoSteps(input);
    if (steps) {
      return {
        item: { type: "planSteps", steps },
        presentation: planStepsPresentation(
          steps.map((step) => ({
            ...step,
            status:
              step.status === "completed"
                ? ("completed" as const)
                : ("active" as const),
          })),
        ),
      };
    }
    const title = presentationTitle(
      firstInputString(input, ["content", "text", "title"]) ?? "",
    );
    return {
      item: { type: "tool", tool: name, args: input },
      presentation: {
        icon: { glyph: "Toolbox" },
        label: { pending: "Updating tasks", completed: "Updated tasks" },
        ...(title ? { title } : {}),
      },
    };
  }

  if (tool === "question") {
    const questions = Array.isArray(input.questions)
      ? input.questions
      : undefined;
    const first = questions
      ?.map((value: unknown) => {
        const question = inputRecord(value);
        return stringValue(question.question ?? question.text);
      })
      .find(Boolean);
    const title = presentationTitle(
      first ?? firstInputString(input, ["question", "text", "prompt"]) ?? "",
    );
    return {
      item: { type: "tool", tool: name, args: input },
      presentation: {
        icon: { glyph: "Toolbox" },
        label: { pending: "Asking question", completed: "Asked question" },
        ...(title ? { title } : {}),
      },
    };
  }

  // OpenCode Code Mode: the model runs code against `tools.<server>.<tool>`.
  // The title names the tools it calls. Those calls are not separate rows:
  // BB renders any nested item as a subagent's work.
  if (tool === "execute" && typeof input.code === "string") {
    const calls = [
      ...new Set(
        [...input.code.matchAll(/tools\.([\w$]+)\.([\w$]+)/g)].map(
          (match) => `${match[1]}.${match[2]}`,
        ),
      ),
    ];
    const title = presentationTitle(calls.join(", "));
    return {
      item: { type: "tool", tool: name, args: input },
      presentation: {
        icon: { glyph: "Code" },
        label: { pending: "Running code", completed: "Ran code" },
        ...(title ? { title } : {}),
      },
    };
  }

  if (tool === "lsp") {
    const title = presentationTitle(
      [
        firstInputString(input, ["operation", "method", "command"]),
        path ?? firstInputString(input, ["file", "uri"]),
      ]
        .filter(Boolean)
        .join(" "),
    );
    return {
      item: { type: "tool", tool: name, args: input },
      presentation: {
        icon: { glyph: "Toolbox" },
        label: { pending: "Querying code", completed: "Queried code" },
        ...(title ? { title } : {}),
      },
    };
  }

  if (tool === "codesearch") {
    const query =
      firstInputString(input, ["query", "pattern", "search", "text"]) ?? "";
    return {
      item: {
        type: "search",
        mode: "content",
        query,
        ...(path ? { path } : {}),
      },
      presentation: searchPresentation({ mode: "content", query }),
    };
  }

  const fallbackTitle = presentationTitle(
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
    ]) ??
      path ??
      Object.values(input).find(
        (v): v is string => typeof v === "string" && v.trim().length > 0,
      ) ??
      "",
  );
  return {
    item: { type: "tool", tool: name, args: input },
    presentation: {
      ...toolPresentation(name),
      ...(fallbackTitle ? { title: fallbackTitle } : {}),
    },
  };
}

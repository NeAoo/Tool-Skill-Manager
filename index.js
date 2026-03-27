"use strict";

const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

const DEFAULT_OUTPUT_DIR = path.join(os.homedir(), ".openclaw", "logs", "tool-skill-manager");
const DEFAULT_LATEST_JSON_FILE = "latest.json";
const DEFAULT_LATEST_MARKDOWN_FILE = "LATEST.md";
const DEFAULT_CATALOG_FILE = "catalog.json";
const SNAPSHOT_VERSION = 1;
const BOOTSTRAP_RUN_PREFIX = "tool-skill-manager-bootstrap-";
const DEFAULT_BOOTSTRAP_TIMEOUT_MS = 20000;

let writeQueue = Promise.resolve();

function isRecord(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function safeJson(value, space = 2) {
  const seen = new WeakSet();
  return JSON.stringify(
    value,
    (_key, current) => {
      if (typeof current === "bigint") return current.toString();
      if (current instanceof Date) return current.toISOString();
      if (current instanceof Error) {
        return {
          name: current.name,
          message: current.message,
          stack: current.stack,
        };
      }
      if (current && typeof current === "object") {
        if (seen.has(current)) return "[Circular]";
        seen.add(current);
      }
      return current;
    },
    space,
  );
}

function uniqSorted(values) {
  return [...new Set(values.filter((value) => typeof value === "string" && value.trim()).map((value) => value.trim()))].sort(
    (left, right) => left.localeCompare(right, "en"),
  );
}

function decodeEntities(value) {
  if (typeof value !== "string") return "";
  return value
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function normalizeInline(value) {
  return decodeEntities(value).replace(/\s+/g, " ").trim();
}

function shorten(value, limit = 120) {
  const normalized = normalizeInline(value);
  if (!normalized) return "";
  if (normalized.length <= limit) return normalized;
  return `${normalized.slice(0, limit - 3)}...`;
}

function splitLines(value) {
  return typeof value === "string" ? value.split(/\r?\n/) : [];
}

function expandHome(value) {
  if (typeof value !== "string" || !value.trim()) return value;
  if (value === "~") return os.homedir();
  if (value.startsWith("~/")) return path.join(os.homedir(), value.slice(2));
  return value;
}

function resolveSettings(api) {
  const raw = isRecord(api.pluginConfig) ? api.pluginConfig : {};
  const outputDirInput =
    typeof raw.outputDir === "string" && raw.outputDir.trim() ? raw.outputDir.trim() : DEFAULT_OUTPUT_DIR;
  const outputDir = typeof api.resolvePath === "function" ? api.resolvePath(outputDirInput) : expandHome(outputDirInput);
  const latestJsonFile =
    typeof raw.latestJsonFile === "string" && raw.latestJsonFile.trim()
      ? raw.latestJsonFile.trim()
      : DEFAULT_LATEST_JSON_FILE;
  const latestMarkdownFile =
    typeof raw.latestMarkdownFile === "string" && raw.latestMarkdownFile.trim()
      ? raw.latestMarkdownFile.trim()
      : DEFAULT_LATEST_MARKDOWN_FILE;
  const catalogFile =
    typeof raw.catalogFile === "string" && raw.catalogFile.trim() ? raw.catalogFile.trim() : DEFAULT_CATALOG_FILE;

  return {
    outputDir,
    latestJsonPath: path.join(outputDir, latestJsonFile),
    latestMarkdownPath: path.join(outputDir, latestMarkdownFile),
    catalogPath: path.join(outputDir, catalogFile),
  };
}

async function loadJsonIfExists(filePath, fallbackValue) {
  try {
    const raw = await fsp.readFile(filePath, "utf8");
    return JSON.parse(raw);
  } catch (error) {
    if (error && error.code === "ENOENT") return fallbackValue;
    throw error;
  }
}

function defaultCatalog() {
  return {
    version: SNAPSHOT_VERSION,
    updatedAt: null,
    tools: {},
    skills: {},
  };
}

function firstNonEmptyLine(value) {
  if (typeof value !== "string") return "";
  return value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean) || "";
}

function parseToolEntries(systemPrompt) {
  const lines = splitLines(systemPrompt);
  if (lines.length === 0) return [];

  const tools = [];
  let inTooling = false;
  let current = null;

  const flush = () => {
    if (!current) return;
    const description = current.descriptionLines.join("\n").trim();
    tools.push({
      name: current.name,
      description,
      summary: shorten(firstNonEmptyLine(description) || description, 160),
    });
    current = null;
  };

  for (const line of lines) {
    if (!inTooling) {
      if (line.trim() === "## Tooling") inTooling = true;
      continue;
    }
    if (/^##\s+/.test(line) && line.trim() !== "## Tooling") break;

    const match = line.match(/^- ([A-Za-z][A-Za-z0-9_-]*):\s*(.*)$/);
    if (match) {
      flush();
      current = {
        name: match[1],
        descriptionLines: [match[2]],
      };
      continue;
    }

    if (current) current.descriptionLines.push(line);
  }

  flush();
  return tools;
}

function parseSkillEntries(systemPrompt) {
  if (typeof systemPrompt !== "string") return [];
  const start = systemPrompt.indexOf("<available_skills>");
  if (start === -1) return [];
  const end = systemPrompt.indexOf("</available_skills>", start);
  if (end === -1) return [];
  const block = systemPrompt.slice(start, end + "</available_skills>".length);
  const regex =
    /<skill>\s*<name>([\s\S]*?)<\/name>\s*<description>([\s\S]*?)<\/description>\s*<location>([\s\S]*?)<\/location>\s*<\/skill>/g;
  const skills = [];
  let match;

  while ((match = regex.exec(block)) !== null) {
    const name = decodeEntities(match[1]).trim();
    const description = decodeEntities(match[2]).trim();
    const location = decodeEntities(match[3]).trim();
    if (!name) continue;
    skills.push({
      name,
      description,
      location,
      resolvedPath: expandHome(location),
      summary: shorten(firstNonEmptyLine(description) || description, 160),
    });
  }

  return skills;
}

function extractFrontmatter(text) {
  if (typeof text !== "string") return "";
  const lines = text.split(/\r?\n/);
  if (lines[0]?.trim() !== "---") return "";
  let endIndex = -1;
  for (let index = 1; index < lines.length; index += 1) {
    if (lines[index].trim() === "---") {
      endIndex = index;
      break;
    }
  }
  if (endIndex === -1) return "";
  return lines.slice(1, endIndex).join("\n");
}

async function readSkillFrontmatter(filePath) {
  if (typeof filePath !== "string" || !filePath.trim()) return "";
  try {
    const content = await fsp.readFile(filePath, "utf8");
    return extractFrontmatter(content);
  } catch {
    return "";
  }
}

function extractSkillConfigKey(frontmatter, fallbackName) {
  if (typeof frontmatter === "string") {
    const skillKeyMatch = frontmatter.match(/"skillKey"\s*:\s*"([^"]+)"/);
    if (skillKeyMatch && skillKeyMatch[1].trim()) return skillKeyMatch[1].trim();

    const nameMatch = frontmatter.match(/^name:\s*(.+)$/m);
    if (nameMatch && nameMatch[1].trim()) return nameMatch[1].trim().replace(/^["']|["']$/g, "");
  }
  return fallbackName;
}

async function enrichSkillEntries(skillEntries) {
  const enriched = await Promise.all(
    skillEntries.map(async (entry) => {
      const frontmatter = await readSkillFrontmatter(entry.resolvedPath);
      return {
        ...entry,
        configKey: extractSkillConfigKey(frontmatter, entry.name),
      };
    }),
  );
  return enriched;
}

function buildSnapshotRecord({ capturedAt, event, ctx, parsed }) {
  const source =
    (typeof event?.runId === "string" && event.runId.startsWith(BOOTSTRAP_RUN_PREFIX)) ||
    (typeof event?.sessionId === "string" && event.sessionId.startsWith(BOOTSTRAP_RUN_PREFIX))
      ? "bootstrap"
      : "real";
  return {
    version: SNAPSHOT_VERSION,
    capturedAt: capturedAt || new Date().toISOString(),
    source,
    event: {
      runId: event.runId,
      sessionId: event.sessionId,
      provider: event.provider,
      model: event.model,
      imagesCount: event.imagesCount,
      promptChars: typeof event.prompt === "string" ? event.prompt.length : 0,
      systemPromptChars: typeof event.systemPrompt === "string" ? event.systemPrompt.length : 0,
    },
    ctx: {
      agentId: ctx?.agentId,
      sessionKey: ctx?.sessionKey,
      channelId: ctx?.channelId,
      messageProvider: ctx?.messageProvider,
      trigger: ctx?.trigger,
      workspaceDir: ctx?.workspaceDir,
    },
    parsed,
  };
}

function mergeCatalog(catalog, snapshot) {
  const next = isRecord(catalog)
    ? {
        version: SNAPSHOT_VERSION,
        updatedAt: snapshot.capturedAt,
        tools: isRecord(catalog.tools) ? { ...catalog.tools } : {},
        skills: isRecord(catalog.skills) ? { ...catalog.skills } : {},
      }
    : defaultCatalog();

  for (const tool of snapshot.parsed.tools) {
    next.tools[tool.name] = {
      name: tool.name,
      description: tool.description,
      summary: tool.summary,
      lastSeenAt: snapshot.capturedAt,
    };
  }

  for (const skill of snapshot.parsed.skills) {
    next.skills[skill.configKey] = {
      name: skill.name,
      configKey: skill.configKey,
      description: skill.description,
      summary: skill.summary,
      location: skill.location,
      resolvedPath: skill.resolvedPath,
      lastSeenAt: snapshot.capturedAt,
    };
  }

  return next;
}

function buildLatestMarkdown(snapshot) {
  const lines = [];

  lines.push("# Tool & Skill Manager Latest Snapshot");
  lines.push("");
  lines.push(`- capturedAt: ${snapshot.capturedAt}`);
  lines.push(`- source: ${snapshot.source}`);
  lines.push(`- model: ${snapshot.event.provider}/${snapshot.event.model}`);
  lines.push(`- runId: ${snapshot.event.runId}`);
  lines.push(`- sessionId: ${snapshot.event.sessionId}`);
  if (snapshot.ctx.sessionKey) lines.push(`- sessionKey: ${snapshot.ctx.sessionKey}`);
  if (snapshot.ctx.channelId) lines.push(`- channelId: ${snapshot.ctx.channelId}`);
  lines.push(`- toolsVisible: ${snapshot.parsed.tools.length}`);
  lines.push(`- skillsVisible: ${snapshot.parsed.skills.length}`);
  lines.push("");
  lines.push("## Tools");
  lines.push("");

  if (snapshot.parsed.tools.length === 0) {
    lines.push("_No tools were parsed from the latest system prompt._");
  } else {
    snapshot.parsed.tools.forEach((tool, index) => {
      lines.push(`${index + 1}. ${tool.name}`);
      lines.push(`   - summary: ${tool.summary || "-"}`);
      lines.push(`   - description: ${tool.description || "-"}`);
    });
  }

  lines.push("");
  lines.push("## Skills");
  lines.push("");

  if (snapshot.parsed.skills.length === 0) {
    lines.push("_No skills were parsed from the latest system prompt._");
  } else {
    snapshot.parsed.skills.forEach((skill, index) => {
      lines.push(`${index + 1}. ${skill.name}`);
      lines.push(`   - configKey: ${skill.configKey}`);
      lines.push(`   - summary: ${skill.summary || "-"}`);
      lines.push(`   - location: ${skill.location || "-"}`);
    });
  }

  lines.push("");
  return lines.join("\n");
}

async function persistSnapshotFiles(settings, snapshot, catalog) {
  await fsp.mkdir(settings.outputDir, { recursive: true });
  await Promise.all([
    fsp.writeFile(settings.latestJsonPath, `${safeJson(snapshot)}\n`, "utf8"),
    fsp.writeFile(settings.catalogPath, `${safeJson(catalog)}\n`, "utf8"),
    fsp.writeFile(settings.latestMarkdownPath, buildLatestMarkdown(snapshot), "utf8"),
  ]);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function resolveConfiguredModelRef(cfg, runtimeDefaults) {
  const raw = cfg?.agents?.defaults?.model?.primary;
  if (typeof raw === "string" && raw.trim()) {
    const trimmed = raw.trim();
    const slashIndex = trimmed.indexOf("/");
    if (slashIndex > 0 && slashIndex < trimmed.length - 1) {
      return {
        provider: trimmed.slice(0, slashIndex),
        model: trimmed.slice(slashIndex + 1),
      };
    }
    return {
      provider: runtimeDefaults.provider,
      model: trimmed,
    };
  }

  return {
    provider: runtimeDefaults.provider,
    model: runtimeDefaults.model,
  };
}

function enqueueWrite(task) {
  writeQueue = writeQueue.catch(() => undefined).then(task);
  return writeQueue;
}

function getToolDenyList(cfg) {
  const values = Array.isArray(cfg?.tools?.deny) ? cfg.tools.deny : [];
  return uniqSorted(values);
}

function getDisabledSkillKeys(cfg) {
  if (!isRecord(cfg?.skills?.entries)) return [];
  return uniqSorted(
    Object.entries(cfg.skills.entries)
      .filter(([, value]) => isRecord(value) && value.enabled === false)
      .map(([key]) => key),
  );
}

function parseArgs(input) {
  if (typeof input !== "string" || !input.trim()) return [];
  const tokens = [];
  let current = "";
  let quote = null;

  for (let index = 0; index < input.length; index += 1) {
    const char = input[index];
    if (quote) {
      if (char === "\\" && index + 1 < input.length) {
        current += input[index + 1];
        index += 1;
        continue;
      }
      if (char === quote) {
        quote = null;
        continue;
      }
      current += char;
      continue;
    }

    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }

    if (/\s/.test(char)) {
      if (current) {
        tokens.push(current);
        current = "";
      }
      continue;
    }

    current += char;
  }

  if (current) tokens.push(current);
  return tokens;
}

function buildToolLookup(entries) {
  const lookup = new Map();
  entries.forEach((entry) => {
    lookup.set(entry.name.toLowerCase(), entry);
  });
  return lookup;
}

function buildSkillLookup(entries) {
  const lookup = new Map();
  entries.forEach((entry) => {
    lookup.set(entry.name.toLowerCase(), entry);
    lookup.set(entry.configKey.toLowerCase(), entry);
  });
  return lookup;
}

function resolveToolTargets(tokens, entries, allowRawNames = true) {
  const lookup = buildToolLookup(entries);
  const selected = [];
  const unresolved = [];

  for (const token of tokens) {
    const index = Number.parseInt(token, 10);
    if (Number.isInteger(index) && String(index) === token && index >= 1 && index <= entries.length) {
      selected.push(entries[index - 1].name);
      continue;
    }
    const byName = lookup.get(token.toLowerCase());
    if (byName) {
      selected.push(byName.name);
      continue;
    }
    if (allowRawNames && /^[A-Za-z][A-Za-z0-9_-]*$/.test(token)) {
      selected.push(token);
      continue;
    }
    unresolved.push(token);
  }

  return {
    names: uniqSorted(selected),
    unresolved,
  };
}

function resolveSkillTargets(tokens, entries, allowRawNames = true) {
  const lookup = buildSkillLookup(entries);
  const selected = [];
  const unresolved = [];

  for (const token of tokens) {
    const index = Number.parseInt(token, 10);
    if (Number.isInteger(index) && String(index) === token && index >= 1 && index <= entries.length) {
      selected.push(entries[index - 1].configKey);
      continue;
    }
    const byName = lookup.get(token.toLowerCase());
    if (byName) {
      selected.push(byName.configKey);
      continue;
    }
    if (allowRawNames && token.trim()) {
      selected.push(token.trim());
      continue;
    }
    unresolved.push(token);
  }

  return {
    names: uniqSorted(selected),
    unresolved,
  };
}

function patchToolsDeny(cfg, toolNames, shouldDisable) {
  const tools = isRecord(cfg.tools) ? { ...cfg.tools } : {};
  const denySet = new Set(getToolDenyList(cfg));

  for (const toolName of toolNames) {
    if (shouldDisable) denySet.add(toolName);
    else denySet.delete(toolName);
  }

  const nextDeny = uniqSorted([...denySet]);
  if (nextDeny.length > 0) tools.deny = nextDeny;
  else delete tools.deny;

  return {
    ...cfg,
    tools,
  };
}

function patchSkillsEnabled(cfg, skillKeys, enabled) {
  const skills = isRecord(cfg.skills) ? { ...cfg.skills } : {};
  const entries = isRecord(skills.entries) ? { ...skills.entries } : {};

  for (const skillKey of skillKeys) {
    const current = isRecord(entries[skillKey]) ? { ...entries[skillKey] } : {};
    current.enabled = enabled;
    entries[skillKey] = current;
  }

  skills.entries = entries;
  return {
    ...cfg,
    skills,
  };
}

function buildToolCatalogMap(snapshot, catalog) {
  const combined = new Map();
  for (const tool of snapshot?.parsed?.tools || []) {
    combined.set(tool.name, {
      name: tool.name,
      summary: tool.summary,
      description: tool.description,
    });
  }
  if (isRecord(catalog?.tools)) {
    for (const [name, value] of Object.entries(catalog.tools)) {
      if (!combined.has(name) && isRecord(value)) {
        combined.set(name, {
          name,
          summary: value.summary || shorten(value.description || "", 160),
          description: value.description || "",
        });
      }
    }
  }
  return combined;
}

function buildSkillCatalogMap(snapshot, catalog) {
  const combined = new Map();
  for (const skill of snapshot?.parsed?.skills || []) {
    combined.set(skill.configKey, {
      name: skill.name,
      configKey: skill.configKey,
      summary: skill.summary,
      description: skill.description,
      location: skill.location,
    });
  }
  if (isRecord(catalog?.skills)) {
    for (const [configKey, value] of Object.entries(catalog.skills)) {
      if (!combined.has(configKey) && isRecord(value)) {
        combined.set(configKey, {
          name: value.name || configKey,
          configKey,
          summary: value.summary || shorten(value.description || "", 160),
          description: value.description || "",
          location: value.location || "",
        });
      }
    }
  }
  return combined;
}

function buildToolsReply(snapshot, cfg, catalog) {
  const denyList = getToolDenyList(cfg);
  const denySet = new Set(denyList);
  const visibleEntries = Array.isArray(snapshot?.parsed?.tools) ? snapshot.parsed.tools : [];
  const catalogMap = buildToolCatalogMap(snapshot, catalog);
  const lines = [];

  if (snapshot) {
    lines.push(
      `Latest ${snapshot.source === "bootstrap" ? "bootstrap" : "real"} snapshot: ${snapshot.capturedAt} | ${snapshot.event.provider}/${snapshot.event.model}`,
    );
    if (snapshot.source === "bootstrap") {
      lines.push("This snapshot was generated automatically because no real model run had been captured yet.");
      lines.push("Bootstrap snapshots use the configured default model and will be replaced by the next real captured run.");
    }
    lines.push(`Model-visible tools in that run: ${visibleEntries.length}`);
  } else {
    lines.push("No real tools snapshot has been captured yet.");
    lines.push("Send one normal message first, then run /tools again.");
  }

  lines.push("");
  lines.push("Descriptions below are shown exactly as captured from the model-visible prompt.");
  lines.push("");
  lines.push("Model-Visible Tools:");
  if (visibleEntries.length === 0) {
    lines.push("None");
  } else {
    visibleEntries.forEach((entry, index) => {
      const suffix = denySet.has(entry.name)
        ? " [already present in tools.deny; expected to disappear on the next model call]"
        : "";
      lines.push(`${index + 1}. ${entry.name} — ${entry.summary || shorten(entry.description || "", 160)}${suffix}`);
    });
  }

  lines.push("");
  lines.push(`Model-Hidden Tools (tools.deny): ${denyList.length}`);
  if (denyList.length === 0) {
    lines.push("None");
  } else {
    denyList.forEach((name, index) => {
      const meta = catalogMap.get(name);
      const summary = meta?.summary ? ` — ${meta.summary}` : "";
      lines.push(`${index + 1}. ${name}${summary}`);
    });
  }

  lines.push("");
  lines.push("Usage: /tools off 3 5");
  lines.push('Usage: /tools off feishu_sheet "feishu_task_task"');
  lines.push("Usage: /tools on 1 2");
  lines.push('Index rule: "off" uses numbers from "Model-Visible Tools"; "on" uses numbers from "Model-Hidden Tools".');

  return { text: lines.join("\n") };
}

function buildSkillsReply(snapshot, cfg, catalog) {
  const disabledKeys = getDisabledSkillKeys(cfg);
  const disabledSet = new Set(disabledKeys);
  const visibleEntries = Array.isArray(snapshot?.parsed?.skills) ? snapshot.parsed.skills : [];
  const catalogMap = buildSkillCatalogMap(snapshot, catalog);
  const lines = [];

  if (snapshot) {
    lines.push(
      `Latest ${snapshot.source === "bootstrap" ? "bootstrap" : "real"} snapshot: ${snapshot.capturedAt} | ${snapshot.event.provider}/${snapshot.event.model}`,
    );
    if (snapshot.source === "bootstrap") {
      lines.push("This snapshot was generated automatically because no real model run had been captured yet.");
      lines.push("Bootstrap snapshots use the configured default model and will be replaced by the next real captured run.");
    }
    lines.push(`Model-visible skills in that run: ${visibleEntries.length}`);
  } else {
    lines.push("No real skills snapshot has been captured yet.");
    lines.push("Send one normal message first, then run /skills again.");
  }

  lines.push("");
  lines.push("Descriptions below are shown exactly as captured from the model-visible prompt.");
  lines.push("");
  lines.push("Model-Visible Skills:");
  if (visibleEntries.length === 0) {
    lines.push("None");
  } else {
    visibleEntries.forEach((entry, index) => {
      const suffix = disabledSet.has(entry.configKey)
        ? " [already disabled in config; expected to disappear on the next model call]"
        : "";
      lines.push(
        `${index + 1}. ${entry.name} (${entry.configKey}) — ${entry.summary || shorten(entry.description || "", 160)}${suffix}`,
      );
    });
  }

  lines.push("");
  lines.push(`Model-Hidden Skills (skills.entries.*.enabled=false): ${disabledKeys.length}`);
  if (disabledKeys.length === 0) {
    lines.push("None");
  } else {
    disabledKeys.forEach((configKey, index) => {
      const meta = catalogMap.get(configKey);
      const name = meta?.name || configKey;
      const summary = meta?.summary ? ` — ${meta.summary}` : "";
      lines.push(`${index + 1}. ${name} (${configKey})${summary}`);
    });
  }

  lines.push("");
  lines.push("Usage: /skills off 2 4");
  lines.push('Usage: /skills off "Agent Browser" summarize');
  lines.push("Usage: /skills on 1 2");
  lines.push('Index rule: "off" uses numbers from "Model-Visible Skills"; "on" uses numbers from "Model-Hidden Skills".');

  return { text: lines.join("\n") };
}

function buildUsageReply(kind) {
  if (kind === "skills") {
    return {
      text: [
        "Usage:",
        "/skills",
        "/skills detail",
        "/skills off 2 4",
        '/skills off "Agent Browser" summarize',
        "/skills on 1 2",
      ].join("\n"),
    };
  }

  return {
    text: [
      "Usage:",
      "/tools",
      "/tools detail",
      "/tools off 3 5",
      "/tools off feishu_sheet feishu_task_task",
      "/tools on 1 2",
    ].join("\n"),
  };
}

async function loadState(settings) {
  const [snapshot, catalog] = await Promise.all([
    loadJsonIfExists(settings.latestJsonPath, null),
    loadJsonIfExists(settings.catalogPath, defaultCatalog()),
  ]);
  return { snapshot, catalog };
}

async function waitForSnapshotRun(settings, runId, timeoutMs = 4000) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const snapshot = await loadJsonIfExists(settings.latestJsonPath, null);
    if (snapshot?.event?.runId === runId) return snapshot;
    await sleep(100);
  }
  return null;
}

async function bootstrapSnapshot(api, settings, ctx) {
  const cfg = await api.runtime.config.loadConfig();
  const agentId = "main";
  const workspaceDir = api.runtime.agent.resolveAgentWorkspaceDir(cfg, agentId);
  const agentDir = api.runtime.agent.resolveAgentDir(cfg, agentId);
  const modelRef = resolveConfiguredModelRef(cfg, api.runtime.agent.defaults);
  const runId = `${BOOTSTRAP_RUN_PREFIX}${Date.now()}`;
  const sessionId = runId;
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "openclaw-tool-skill-manager-"));
  const sessionFile = path.join(tmpDir, "session.json");

  try {
    await api.runtime.agent.ensureAgentWorkspace({ dir: workspaceDir });
    await api.runtime.agent.runEmbeddedPiAgent({
      sessionId,
      sessionFile,
      workspaceDir,
      agentDir,
      config: cfg,
      prompt: "Return exactly OK. Do not call tools. Do not explain.",
      timeoutMs: DEFAULT_BOOTSTRAP_TIMEOUT_MS,
      runId,
      provider: modelRef.provider,
      model: modelRef.model,
      thinkLevel: "off",
      fastMode: true,
      messageProvider: ctx.channelId ?? ctx.channel,
      messageChannel: ctx.channelId ?? ctx.channel,
      senderId: ctx.senderId ?? null,
      agentAccountId: ctx.accountId,
      messageThreadId: ctx.messageThreadId,
      suppressToolErrorWarnings: true,
    });

    const snapshot = await waitForSnapshotRun(settings, runId);
    if (!snapshot) throw new Error("Snapshot was not written in time");
    return snapshot;
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function ensureSnapshot(api, settings, ctx) {
  const state = await loadState(settings);
  if (state.snapshot) return state;

  const snapshot = await bootstrapSnapshot(api, settings, ctx);
  const catalog = await loadJsonIfExists(settings.catalogPath, defaultCatalog());
  return { snapshot, catalog };
}

async function refreshSnapshotAfterConfigChange(api, settings, ctx) {
  try {
    const snapshot = await bootstrapSnapshot(api, settings, ctx);
    return {
      ok: true,
      text: `Snapshot refreshed automatically: ${snapshot.capturedAt}.`,
    };
  } catch (error) {
    return {
      ok: false,
      text: `Config updated, but automatic snapshot refresh failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

async function handleToolsCommand(api, settings, ctx) {
  const tokens = parseArgs(ctx.args);
  const action = tokens[0] ? tokens[0].toLowerCase() : "detail";
  const cfg = await api.runtime.config.loadConfig();

  if (action === "detail" || action === "list") {
    try {
      const { snapshot, catalog } = await ensureSnapshot(api, settings, ctx);
      return buildToolsReply(snapshot, cfg, catalog);
    } catch (error) {
      return {
        text: [
          "Failed to auto-bootstrap a tools snapshot.",
          `Reason: ${error instanceof Error ? error.message : String(error)}`,
          "Send one normal message, then run /tools again.",
        ].join("\n"),
      };
    }
  }
  if (action === "help") return buildUsageReply("tools");

  if (action !== "off" && action !== "on") return buildUsageReply("tools");
  if (tokens.length < 2) return buildUsageReply("tools");

  const { snapshot } = await loadState(settings);

  const sourceList =
    action === "off"
      ? Array.isArray(snapshot?.parsed?.tools)
        ? snapshot.parsed.tools
        : []
      : getToolDenyList(cfg).map((name) => ({ name }));

  const { names, unresolved } = resolveToolTargets(tokens.slice(1), sourceList, true);
  if (names.length === 0) {
    return {
      text: unresolved.length > 0 ? `No actionable tool targets were recognized: ${unresolved.join(", ")}` : buildUsageReply("tools").text,
    };
  }

  const nextCfg = patchToolsDeny(cfg, names, action === "off");
  await api.runtime.config.writeConfigFile(nextCfg);
  const refresh = await refreshSnapshotAfterConfigChange(api, settings, ctx);

  const verb = action === "off" ? "Added to tools.deny" : "Removed from tools.deny";
  const nextDeny = getToolDenyList(nextCfg);
  return {
    text: [
      `${verb}: ${names.join(", ")}`,
      `tools.deny now contains ${nextDeny.length} entr${nextDeny.length === 1 ? "y" : "ies"}.`,
      unresolved.length > 0 ? `Unrecognized arguments: ${unresolved.join(", ")}` : null,
      refresh.text,
    ]
      .filter(Boolean)
      .join("\n"),
  };
}

async function handleSkillsCommand(api, settings, ctx) {
  const tokens = parseArgs(ctx.args);
  const action = tokens[0] ? tokens[0].toLowerCase() : "detail";
  const cfg = await api.runtime.config.loadConfig();

  if (action === "detail" || action === "list") {
    try {
      const { snapshot, catalog } = await ensureSnapshot(api, settings, ctx);
      return buildSkillsReply(snapshot, cfg, catalog);
    } catch (error) {
      return {
        text: [
          "Failed to auto-bootstrap a skills snapshot.",
          `Reason: ${error instanceof Error ? error.message : String(error)}`,
          "Send one normal message, then run /skills again.",
        ].join("\n"),
      };
    }
  }
  if (action === "help") return buildUsageReply("skills");

  if (action !== "off" && action !== "on") return buildUsageReply("skills");
  if (tokens.length < 2) return buildUsageReply("skills");

  const { snapshot, catalog } = await loadState(settings);

  const sourceList =
    action === "off"
      ? Array.isArray(snapshot?.parsed?.skills)
        ? snapshot.parsed.skills
        : []
      : getDisabledSkillKeys(cfg).map((configKey) => {
          const meta = catalog?.skills?.[configKey];
          return {
            name: meta?.name || configKey,
            configKey,
          };
        });

  const { names, unresolved } = resolveSkillTargets(tokens.slice(1), sourceList, true);
  if (names.length === 0) {
    return {
      text: unresolved.length > 0 ? `No actionable skill targets were recognized: ${unresolved.join(", ")}` : buildUsageReply("skills").text,
    };
  }

  const nextCfg = patchSkillsEnabled(cfg, names, action === "on");
  if (action === "off") {
    const disabledCfg = patchSkillsEnabled(cfg, names, false);
    await api.runtime.config.writeConfigFile(disabledCfg);
    const refresh = await refreshSnapshotAfterConfigChange(api, settings, ctx);
    const nextDisabled = getDisabledSkillKeys(disabledCfg);
    return {
      text: [
        `Disabled: ${names.join(", ")}`,
        `Disabled skills now total ${nextDisabled.length}.`,
        unresolved.length > 0 ? `Unrecognized arguments: ${unresolved.join(", ")}` : null,
        refresh.text,
      ]
        .filter(Boolean)
        .join("\n"),
    };
  }

  await api.runtime.config.writeConfigFile(nextCfg);
  const refresh = await refreshSnapshotAfterConfigChange(api, settings, ctx);
  const nextDisabled = getDisabledSkillKeys(nextCfg);
  return {
    text: [
      `Enabled: ${names.join(", ")}`,
      `Disabled skills now total ${nextDisabled.length}.`,
      unresolved.length > 0 ? `Unrecognized arguments: ${unresolved.join(", ")}` : null,
      refresh.text,
    ]
      .filter(Boolean)
      .join("\n"),
  };
}

const plugin = {
  id: "tool-skill-manager",
  name: "Tool & Skill Manager",
  description: "Inspect real model-visible tools and skills, then enable or disable them from chat",
  configSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      outputDir: { type: "string" },
      latestJsonFile: { type: "string" },
      latestMarkdownFile: { type: "string" },
      catalogFile: { type: "string" },
    },
  },
  register(api) {
    const settings = resolveSettings(api);

    api.logger.info(`[tool-skill-manager] enabled -> ${settings.latestMarkdownPath}`);

    api.on("llm_input", async (event, ctx) =>
      enqueueWrite(async () => {
        const parsedTools = parseToolEntries(event.systemPrompt || "");
        const parsedSkills = await enrichSkillEntries(parseSkillEntries(event.systemPrompt || ""));
        const snapshot = buildSnapshotRecord({
          event,
          ctx,
          parsed: {
            tools: parsedTools,
            skills: parsedSkills,
          },
        });
        const existingCatalog = await loadJsonIfExists(settings.catalogPath, defaultCatalog());
        const nextCatalog = mergeCatalog(existingCatalog, snapshot);
        await persistSnapshotFiles(settings, snapshot, nextCatalog);
      }).catch((error) => {
        api.logger.error(
          `[tool-skill-manager] failed to persist snapshot: ${error instanceof Error ? error.stack || error.message : String(error)}`,
        );
      }),
    );

    api.registerCommand({
      name: "tools",
      description: "Show real model-visible tools and manage tools.deny",
      acceptsArgs: true,
      handler: async (ctx) => handleToolsCommand(api, settings, ctx),
    });

    api.registerCommand({
      name: "skills",
      description: "Show real model-visible skills and enable/disable them",
      acceptsArgs: true,
      handler: async (ctx) => handleSkillsCommand(api, settings, ctx),
    });
  },
};

module.exports = plugin;
module.exports.default = plugin;

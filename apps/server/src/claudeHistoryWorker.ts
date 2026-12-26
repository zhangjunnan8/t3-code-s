// oxlint-disable effecttsgo/node-builtin-import -- Standalone SDK worker uses Node paths and lstat to verify exact transcript deletion.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import {
  deleteSession,
  forkSession,
  getSessionMessages,
  getSubagentMessages,
} from "@anthropic-ai/claude-agent-sdk";
import * as Schema from "effect/Schema";

// Bundled import.meta.main is always true; imports must have no side effects.
const decodeHistoryOptions = Schema.decodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      dir: Schema.optionalKey(Schema.String),
      includeSystemMessages: Schema.optionalKey(Schema.Boolean),
      upToMessageId: Schema.optionalKey(Schema.String),
      title: Schema.optionalKey(Schema.String),
      agentId: Schema.optionalKey(Schema.String),
      limit: Schema.optionalKey(Schema.Number),
    }),
  ),
);

// getSessionInfo omits empty transcripts. Inspect exact UUIDs, including the subagent
// directory the SDK documents can outlive a failed delete. Never follow directory links.
async function deleteClaudeHistory(sessionId: string): Promise<void> {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(sessionId)) {
    throw new Error("Claude 会话 ID 无效。");
  }
  const projects = NodePath.resolve(
    process.env.CLAUDE_CONFIG_DIR || NodePath.join(NodeOS.homedir(), ".claude"),
    "projects",
  );
  const findFiles = async () => {
    const found: string[] = [];
    const dirs = await NodeFSP.readdir(projects, { withFileTypes: true }).catch(
      (cause: NodeJS.ErrnoException) => {
        if (cause.code === "ENOENT") return [];
        throw cause;
      },
    );
    for (const dir of dirs) {
      if (!dir.isDirectory() && !dir.isSymbolicLink()) continue;
      const directory = NodePath.join(projects, dir.name);
      for (const name of [sessionId + ".jsonl", sessionId]) {
        const file = NodePath.join(directory, name);
        const stat = await NodeFSP.lstat(file).catch((cause: NodeJS.ErrnoException) => {
          if (cause.code === "ENOENT") return undefined;
          throw cause;
        });
        if (stat) {
          if (dir.isSymbolicLink() || stat.isSymbolicLink()) {
            throw new Error("Claude 会话存储路径包含符号链接。");
          }
          found.push(file);
        }
      }
    }
    return found;
  };
  const before = await findFiles();
  if (before.length === 0) return;
  const transcripts = before.filter((file) => file.endsWith(".jsonl"));
  if (
    transcripts.length !== 1 ||
    before.some((file) => NodePath.dirname(file) !== NodePath.dirname(transcripts[0]!))
  ) {
    throw new Error("Claude 会话存在重复记录或残留的子会话目录，请核对后重试。");
  }
  await deleteSession(sessionId);
  if ((await findFiles()).length) throw new Error("Claude 仍保留着这个会话的记录。");
}

export async function runClaudeHistoryWorker(
  method: string | undefined,
  sessionId: string | undefined,
  rawOptions: string | undefined,
): Promise<void> {
  const { agentId, ...options } = decodeHistoryOptions(rawOptions ?? "{}");
  if (!sessionId) throw new Error("Claude history session id is required.");
  if (method === "deleteSession") {
    await deleteClaudeHistory(sessionId);
    return;
  }
  const result =
    method === "getSessionMessages"
      ? await getSessionMessages(sessionId, options)
      : method === "forkSession"
        ? await forkSession(sessionId, options).then(async (forked) => {
            const headMessageId = await getSessionMessages(forked.sessionId, options)
              .then((messages) => messages.at(-1)?.uuid)
              .catch(() => undefined);
            return headMessageId === undefined ? forked : { ...forked, headMessageId };
          })
        : method === "getSubagentMessages" && agentId !== undefined
          ? await getSubagentMessages(sessionId, agentId, options)
          : (() => {
              throw new Error("Unknown Claude history operation.");
            })();
  process.stdout.write(JSON.stringify(result));
}

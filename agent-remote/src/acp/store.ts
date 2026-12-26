import type { SessionInfo, SessionUpdate } from "@agentclientprotocol/sdk";
import { and, asc, desc, eq, lt, max, sql } from "drizzle-orm";
import type { AgentPlacement } from "../contracts/index.ts";
import { acpSessionEvents, acpSessions, type AppDatabase } from "../db/index.ts";

export interface StoredAcpSessionRow {
  id: string;
  userId: string;
  agentId: string;
  cwd: string;
  title: string | null;
  placement: string;
  pendingForkSeq: number | null;
  nativeSessionId: string | null;
  model: string | null;
  effort: string | null;
  toolsLocation: string | null;
  status: string;
  createdAt: Date;
  updatedAt: Date;
}

export function createAcpSession(
  db: AppDatabase,
  input: {
    id: string;
    userId: string;
    agentId: string;
    cwd: string;
    placement: AgentPlacement;
    title?: string | null;
    pendingForkSeq?: number | null;
    nativeSessionId?: string | null;
    model?: string | null;
    effort?: string | null;
    toolsLocation?: string | null;
  },
): StoredAcpSessionRow {
  const now = new Date();
  db.insert(acpSessions)
    .values({
      id: input.id,
      userId: input.userId,
      agentId: input.agentId,
      cwd: input.cwd,
      placement: input.placement,
      title: input.title ?? null,
      nativeSessionId: input.nativeSessionId ?? null,
      pendingForkSeq: input.pendingForkSeq ?? null,
      model: input.model ?? null,
      effort: input.effort ?? null,
      toolsLocation: input.toolsLocation ?? null,
      status: "active",
      createdAt: now,
      updatedAt: now,
    })
    .run();

  return {
    id: input.id,
    userId: input.userId,
    agentId: input.agentId,
    cwd: input.cwd,
    title: input.title ?? null,
    placement: input.placement,
    nativeSessionId: input.nativeSessionId ?? null,
    pendingForkSeq: input.pendingForkSeq ?? null,
    model: input.model ?? null,
    effort: input.effort ?? null,
    toolsLocation: input.toolsLocation ?? null,
    status: "active",
    createdAt: now,
    updatedAt: now,
  };
}

export function updateAcpSession(
  db: AppDatabase,
  sessionId: string,
  patch: {
    pendingForkSeq?: number | null;
    nativeSessionId?: string | null;
    model?: string | null;
    effort?: string | null;
    toolsLocation?: string | null;
    title?: string | null;
    status?: string;
  },
): void {
  db.update(acpSessions)
    .set({
      ...(patch.pendingForkSeq !== undefined ? { pendingForkSeq: patch.pendingForkSeq } : {}),
      ...(patch.nativeSessionId !== undefined ? { nativeSessionId: patch.nativeSessionId } : {}),
      ...(patch.model !== undefined ? { model: patch.model } : {}),
      ...(patch.effort !== undefined ? { effort: patch.effort } : {}),
      ...(patch.toolsLocation !== undefined ? { toolsLocation: patch.toolsLocation } : {}),
      ...(patch.title !== undefined ? { title: patch.title } : {}),
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      updatedAt: new Date(),
    })
    .where(eq(acpSessions.id, sessionId))
    .run();
}

export function getNextSessionEventSeq(db: AppDatabase, sessionId: string): number {
  const row = db
    .select({ maxSeq: max(acpSessionEvents.seq) })
    .from(acpSessionEvents)
    .where(eq(acpSessionEvents.sessionId, sessionId))
    .get();
  if (row?.maxSeq === null || row?.maxSeq === undefined) {
    return 0;
  }
  return row.maxSeq + 1;
}

export function appendAcpSessionEvent(
  db: AppDatabase,
  input: {
    sessionId: string;
    seq: number;
    update: SessionUpdate;
  },
): void {
  db.insert(acpSessionEvents)
    .values({
      sessionId: input.sessionId,
      seq: input.seq,
      eventJson: JSON.stringify(input.update),
      createdAt: new Date(),
    })
    .run();
}

export function listUserAcpSessions(
  db: AppDatabase,
  params: {
    userId: string;
    agentId: string;
    cwd?: string | null;
  },
): SessionInfo[] {
  const conditions = [
    eq(acpSessions.userId, params.userId),
    eq(acpSessions.agentId, params.agentId),
  ];
  if (params.cwd) {
    conditions.push(eq(acpSessions.cwd, params.cwd));
  }

  const rows = db
    .select()
    .from(acpSessions)
    .where(and(...conditions))
    .orderBy(desc(acpSessions.updatedAt), desc(acpSessions.createdAt))
    .all();

  return rows.map((row) => ({
    sessionId: row.id,
    cwd: row.cwd,
    title: row.title,
    updatedAt: row.updatedAt.toISOString(),
  }));
}

export function getUserAcpSession(
  db: AppDatabase,
  params: {
    sessionId: string;
    userId: string;
    agentId: string;
  },
): StoredAcpSessionRow | null {
  const row = db
    .select()
    .from(acpSessions)
    .where(
      and(
        eq(acpSessions.id, params.sessionId),
        eq(acpSessions.userId, params.userId),
        eq(acpSessions.agentId, params.agentId),
      ),
    )
    .get();
  return row ?? null;
}

export function getAcpSessionEvents(db: AppDatabase, sessionId: string, beforeSeq?: number): SessionUpdate[] {
  const rows = db
    .select()
    .from(acpSessionEvents)
    .where(and(eq(acpSessionEvents.sessionId, sessionId),
      beforeSeq === undefined ? undefined : lt(acpSessionEvents.seq, beforeSeq)))
    .orderBy(asc(acpSessionEvents.seq))
    .all();

  const updates: SessionUpdate[] = [];
  for (const row of rows) {
    try {
      updates.push(JSON.parse(row.eventJson) as SessionUpdate);
    } catch {
      // Skip corrupted historical event rows
    }
  }
  return updates;
}

export function copyAcpSessionEvents(
  db: AppDatabase,
  sourceId: string,
  targetId: string,
  options?: { excludeUsageUpdates?: boolean },
): void {
  if (options?.excludeUsageUpdates) {
    db.run(sql`
      INSERT INTO ${acpSessionEvents} (session_id, seq, event_json, created_at)
      SELECT ${targetId}, seq, event_json, created_at
      FROM ${acpSessionEvents}
      WHERE session_id = ${sourceId}
        AND COALESCE(
          CASE WHEN json_valid(event_json) THEN json_extract(event_json, '$.sessionUpdate') END,
          ''
        ) != 'usage_update'
    `);
    return;
  }
  db.run(sql`
    INSERT INTO ${acpSessionEvents} (session_id, seq, event_json, created_at)
    SELECT ${targetId}, seq, event_json, created_at
    FROM ${acpSessionEvents} WHERE session_id = ${sourceId}
  `);
}

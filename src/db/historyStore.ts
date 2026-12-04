import type { DB } from './database.js'
import type { NormalizedMessage } from '../core/types.js'
import { isSystem, presentMessage } from '../core/systemEvents.js'

export class HistoryStore {
  private ins
  private sel
  private selPage
  private one
  private inboundStmt
  private oldestStmt
  private chatsStmt
  private mediaPathStmt
  private editStmt
  private editRowsStmt

  constructor(db: DB) {
    this.ins = db.prepare(`INSERT INTO messages(session,chat_id,msg_id,from_me,timestamp,type,body,caption,media_path,raw)
      VALUES(@session,@chatId,@msgId,@fromMe,@timestamp,@type,@body,@caption,@mediaPath,@raw)
      ON CONFLICT(session,chat_id,msg_id) DO UPDATE SET
        body=CASE WHEN messages.edited_at_ms IS NULL THEN excluded.body ELSE messages.body END,
        caption=CASE WHEN messages.edited_at_ms IS NULL THEN excluded.caption ELSE messages.caption END,
        media_path=excluded.media_path, raw=excluded.raw, timestamp=excluded.timestamp`)
    this.sel = db.prepare(`SELECT * FROM messages WHERE session=? AND chat_id=? ORDER BY timestamp DESC LIMIT ?`)
    this.selPage = db.prepare(
      `SELECT * FROM messages WHERE session=? AND chat_id=? ORDER BY timestamp DESC LIMIT ? OFFSET ?`,
    )
    this.one = db.prepare(`SELECT * FROM messages WHERE session=? AND chat_id=? AND msg_id=?`)
    this.inboundStmt = db.prepare(`SELECT 1 FROM messages WHERE session=? AND chat_id=? AND from_me=0 LIMIT 1`)
    this.oldestStmt = db.prepare(`SELECT * FROM messages WHERE session=? AND chat_id=? ORDER BY timestamp ASC LIMIT 1`)
    this.mediaPathStmt = db.prepare(
      `UPDATE messages SET media_path=? WHERE session=? AND chat_id=? AND msg_id=?`,
    )
    this.editStmt = db.prepare(
      `UPDATE messages SET body=@body, caption=@caption, previous_text=@previous, edited_at_ms=@editedAtMs
        WHERE session=@session AND chat_id=@chatId AND msg_id=@msgId`,
    )
    this.editRowsStmt = db.prepare(
      `SELECT * FROM messages WHERE session=? AND (raw LIKE '%secretEncryptedMessage%' OR raw LIKE '%MESSAGE_EDIT%') ORDER BY timestamp ASC`,
    )
    this.chatsStmt = db.prepare(
      `SELECT chat_id, MAX(timestamp) AS ts, COUNT(*) AS n FROM messages WHERE session=? GROUP BY chat_id ORDER BY ts DESC LIMIT ?`,
    )
  }

  // Rows stored before system-event classification existed still carry
  // type 'unknown' or a wrapper name; presentMessage re-derives from raw so
  // the whole history reads consistently without rewriting the table.
  private toMessage(r: Record<string, unknown>): NormalizedMessage {
    return presentMessage({
      session: r.session as string,
      chatId: r.chat_id as string,
      msgId: r.msg_id as string,
      fromMe: !!r.from_me,
      timestamp: r.timestamp as number,
      type: r.type as string,
      body: (r.body as string) ?? undefined,
      caption: (r.caption as string) ?? undefined,
      mediaPath: (r.media_path as string) ?? undefined,
      ...(r.edited_at_ms != null
        ? {
            edited: true,
            editedAt: Math.floor((r.edited_at_ms as number) / 1000),
            previousText: (r.previous_text as string) ?? undefined,
          }
        : {}),
      raw: JSON.parse(r.raw as string),
    })
  }

  save(m: NormalizedMessage) {
    this.ins.run({
      session: m.session,
      chatId: m.chatId,
      msgId: m.msgId,
      fromMe: m.fromMe ? 1 : 0,
      timestamp: m.timestamp,
      type: m.type ?? null,
      body: m.body ?? null,
      caption: m.caption ?? null,
      mediaPath: m.mediaPath ?? null,
      raw: JSON.stringify(m.raw),
    })
  }

  setMediaPath(session: string, chatId: string, msgId: string, path: string) {
    this.mediaPathStmt.run(path, session, chatId, msgId)
  }

  // Replace a stored message's body or caption with an edit. An edit no newer
  // than the one already applied is ignored, so replaying edits is harmless.
  applyEdit(
    session: string,
    chatId: string,
    msgId: string,
    edit: { text: string; field: 'body' | 'caption' },
    editedAtMs: number,
  ): 'applied' | 'stale' | 'missing' {
    const row = this.one.get(session, chatId, msgId) as Record<string, unknown> | undefined
    if (!row) return 'missing'
    if (row.edited_at_ms != null && (row.edited_at_ms as number) >= editedAtMs) return 'stale'
    this.editStmt.run({
      session,
      chatId,
      msgId,
      body: edit.field === 'body' ? edit.text : row.body,
      caption: edit.field === 'caption' ? edit.text : row.caption,
      previous: row[edit.field] ?? null,
      editedAtMs,
    })
    return 'applied'
  }

  // Rows that may carry an edit, oldest first so later edits win on replay.
  editCandidates(session: string): NormalizedMessage[] {
    return (this.editRowsStmt.all(session) as Array<Record<string, unknown>>).map((r) => this.toMessage(r))
  }

  list(session: string, chatId: string, limit: number, opts: { includeSystem?: boolean } = {}): NormalizedMessage[] {
    if (opts.includeSystem !== false) {
      const rows = this.sel.all(session, chatId, limit) as Array<Record<string, unknown>>
      return rows.map((r) => this.toMessage(r))
    }
    // System events can only be told apart after reading raw, so page through
    // the chat until enough real messages have been collected.
    const out: NormalizedMessage[] = []
    const page = Math.max(limit * 2, 50)
    for (let offset = 0; out.length < limit; offset += page) {
      const rows = this.selPage.all(session, chatId, page, offset) as Array<Record<string, unknown>>
      for (const r of rows) {
        const m = this.toMessage(r)
        if (!isSystem(m)) out.push(m)
        if (out.length >= limit) break
      }
      if (rows.length < page) break
    }
    return out
  }

  get(session: string, chatId: string, msgId: string): NormalizedMessage | undefined {
    const row = this.one.get(session, chatId, msgId) as Record<string, unknown> | undefined
    return row ? this.toMessage(row) : undefined
  }

  // True if this chat has at least one inbound message (the other party has
  // written to us). Used to tell a warm conversation from a cold first contact.
  hasInbound(session: string, chatId: string): boolean {
    return !!this.inboundStmt.get(session, chatId)
  }

  oldest(session: string, chatId: string): NormalizedMessage | undefined {
    const row = this.oldestStmt.get(session, chatId) as Record<string, unknown> | undefined
    return row ? this.toMessage(row) : undefined
  }

  chats(session: string, limit: number): { chatId: string; lastTimestamp: number; count: number }[] {
    const rows = this.chatsStmt.all(session, limit) as Array<Record<string, unknown>>
    return rows.map((r) => ({
      chatId: r.chat_id as string,
      lastTimestamp: r.ts as number,
      count: r.n as number,
    }))
  }
}

import { EventEmitter } from 'node:events'
import makeWASocket, {
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  type WASocket,
} from '@whiskeysockets/baileys'
import type { Boom } from '@hapi/boom'
import type { DB } from '../db/database.js'
import { useSqliteAuthState } from '../db/authStore.js'
import { normalizeJid } from './jid.js'
import type { HistoryStore } from '../db/historyStore.js'
import { hasMedia, type MediaService } from './mediaService.js'
import type { Logger } from '../logger.js'
import type { SessionStatus, NormalizedMessage } from './types.js'
import { contentType, describeSystemEvent, SYSTEM_TYPE } from './systemEvents.js'
import { applyEdit } from './messageEdits.js'

export type AuthFactory = (auth: unknown, logger: Logger) => Promise<WASocket>

export async function realMakeSocket(auth: unknown, logger: Logger): Promise<WASocket> {
  const { version } = await fetchLatestBaileysVersion()
  return makeWASocket({
    version,
    auth: auth as never,
    logger: logger as never,
    // WhatsApp validates the browser fingerprint at pairing; Business app
    // accounts reject unrecognized names like the old ['pigeon', ...] triple.
    browser: Browsers.macOS('Google Chrome'),
  })
}

interface Entry {
  sock?: WASocket
  status: SessionStatus
  qr?: string
  // Set once a pairing code has been asked for. Kept on the entry so that a
  // reconnect can mint a fresh code by itself: every new socket carries new
  // pairing keys, which silently invalidates any code issued against the old
  // one, and the person holding that code has no way to tell.
  pairingPhone?: string
  pairingCode?: string
  saveCreds?: () => Promise<void>
  connectedAt?: number
}

// Reduce a shared-contact vCard to a readable "Name — +phone" summary. The full
// vCard is always kept in raw; this just surfaces the name and number(s) in body
// so contact cards aren't blank in read_messages.
function vcardSummary(vcard: string): string {
  let name = ''
  const phones: string[] = []
  for (const line of vcard.split(/\r?\n/)) {
    if (line.startsWith('FN:')) {
      name = line.slice(3).trim()
    } else if (/^TEL/i.test(line)) {
      const colon = line.indexOf(':')
      const value = colon >= 0 ? line.slice(colon + 1).trim() : ''
      const waid = /waid=(\d+)/i.exec(line)?.[1]
      const num = value || (waid ? `+${waid}` : '')
      if (num) phones.push(num)
    }
  }
  return [name, ...phones].filter(Boolean).join(' — ')
}

function contactBody(content: Record<string, unknown>): string | undefined {
  const single = content.contactMessage as { displayName?: string; vcard?: string } | undefined
  if (single?.vcard) return vcardSummary(single.vcard) || single.displayName
  const arr = content.contactsArrayMessage as
    | { displayName?: string; contacts?: { displayName?: string; vcard?: string }[] }
    | undefined
  if (arr?.contacts?.length) {
    const parts = arr.contacts
      .map((c) => (c.vcard ? vcardSummary(c.vcard) : c.displayName))
      .filter(Boolean)
    if (parts.length) return parts.join('\n')
  }
  return undefined
}

interface StanzaNode {
  tag: string
  attrs: Record<string, string>
}

function statusAck({ attrs }: StanzaNode) {
  const ack: Record<string, string> = { id: attrs.id, to: attrs.from, class: 'status' }
  for (const k of ['type', 'participant', 'recipient']) if (attrs[k]) ack[k] = attrs[k]
  return { tag: 'ack', attrs: ack }
}

export class SessionManager extends EventEmitter {
  private entries = new Map<string, Entry>()
  private editsRepaired = new Set<string>()

  constructor(
    private db: DB,
    private history: HistoryStore,
    private logger: Logger,
    private factory: AuthFactory = realMakeSocket,
    private media?: MediaService,
  ) {
    super()
    db.prepare('INSERT OR IGNORE INTO sessions(name,created_at) VALUES(?,?)').run('default', Date.now())
  }

  private setStatus(name: string, status: SessionStatus) {
    const e = this.entries.get(name)
    if (e) {
      e.status = status
      // Stamp the moment the link goes live so the send guard can pause cold
      // outreach for a cooldown right after (re)linking a device.
      if (status === 'WORKING') e.connectedAt = Date.now()
    }
    this.db.prepare('UPDATE sessions SET status=? WHERE name=?').run(status, name)
    this.emit('status', { name, status })
  }

  status(name: string): SessionStatus {
    return this.entries.get(name)?.status ?? 'STOPPED'
  }
  connectedAt(name: string): number | undefined {
    return this.entries.get(name)?.connectedAt
  }
  getQr(name: string): string | undefined {
    return this.entries.get(name)?.qr
  }

  pairingCode(name: string): string | undefined {
    return this.entries.get(name)?.pairingCode
  }

  setPairingPhone(name: string, phone: string): void {
    const e = this.entries.get(name)
    if (e) e.pairingPhone = phone
  }

  setPairingCode(name: string, code: string): void {
    const e = this.entries.get(name)
    if (e) e.pairingCode = code
  }
  socket(name: string): WASocket | undefined {
    return this.entries.get(name)?.sock
  }
  list(): { name: string; status: SessionStatus }[] {
    return [...this.entries].map(([name, e]) => ({ name, status: e.status }))
  }

  async start(name: string): Promise<void> {
    if (this.entries.get(name)?.status === 'WORKING') return
    this.db.prepare('INSERT OR IGNORE INTO sessions(name,created_at) VALUES(?,?)').run(name, Date.now())
    const entry: Entry = this.entries.get(name) ?? { status: 'STARTING' }
    this.entries.set(name, entry)
    this.setStatus(name, 'STARTING')

    const { state, saveCreds } = await useSqliteAuthState(this.db, name)
    entry.saveCreds = saveCreds
    // Read on every use: Baileys fills creds.me in place once pairing finishes.
    const ownJids = () => {
      const me = (state as { creds?: { me?: { id?: string; lid?: string } } }).creds?.me
      return [me?.id ?? '', me?.lid ?? ''].filter(Boolean)
    }
    this.repairEdits(name, ownJids())
    const sock = await this.factory(state, this.logger)
    entry.sock = sock

    sock.ev.on('creds.update', saveCreds)

    // WhatsApp now delivers contacts' status updates to some accounts as a bare
    // <status> stanza, which this Baileys build has no handler for. Left unacked,
    // it holds back every message queued behind it, and the server drops the
    // stream 50 minutes later and redelivers the same stanza on reconnect
    // (WhiskeySockets/Baileys#2858). The plain ack WA Web sends releases it.
    const ws = (sock as unknown as { ws?: EventEmitter }).ws
    ws?.on('CB:status', (node: StanzaNode) => {
      sock.sendNode(statusAck(node)).catch((e) => this.logger.warn({ e, id: node.attrs.id }, 'status ack failed'))
    })

    // A pending pairing survives socket churn: re-request against the socket
    // that actually exists now, so the stored code is never stale.
    if (entry.pairingPhone && !(state as { creds?: { registered?: boolean } })?.creds?.registered) {
      entry.pairingCode = undefined
      void (async () => {
        try {
          const s = sock as unknown as { requestPairingCode: (p: string) => Promise<string> }
          entry.pairingCode = await s.requestPairingCode(entry.pairingPhone!.replace(/[^0-9]/g, ''))
          this.logger.info({ name }, 'pairing code refreshed for new socket')
        } catch (e) {
          this.logger.error({ e, name }, 'pairing code request failed')
        }
      })()
    }

    sock.ev.on('connection.update', (u: { connection?: string; qr?: string; lastDisconnect?: { error?: unknown } }) => {
      if (u.qr) {
        entry.qr = u.qr
        this.setStatus(name, 'SCAN_QR_CODE')
      }
      if (u.connection === 'open') {
        entry.qr = undefined
        entry.pairingPhone = undefined
        entry.pairingCode = undefined
        this.setStatus(name, 'WORKING')
      }
      if (u.connection === 'close') {
        const code = (u.lastDisconnect?.error as Boom)?.output?.statusCode
        if (code === DisconnectReason.loggedOut) {
          this.setStatus(name, 'FAILED')
        } else {
          this.setStatus(name, 'STARTING')
          setTimeout(() => {
            this.start(name).catch((e) => this.logger.error({ e, name }, 'reconnect failed'))
          }, 2000)
        }
      }
    })

    sock.ev.on('messages.upsert', (up: { messages: unknown[] }) => {
      const saved: [NormalizedMessage, unknown][] = []
      for (const msg of up.messages) {
        const n = this.normalize(name, msg as Record<string, never>)
        if (!n) continue
        this.history.save(n)
        saved.push([n, msg])
      }
      // After the whole batch, so an edit listed before its original still lands.
      for (const [n, msg] of saved) {
        this.resolveEdit(n, ownJids())
        this.fetchMedia(name, n, msg, sock)
        this.emit('message', n)
        this.emit('event', { session: name, event: 'message', payload: { ...(msg as object), chatId: n.chatId }, timestamp: Date.now() })
      }
    })

    // Backlog from WhatsApp: the sync pushed at pairing, plus on-demand batches
    // returned by fetchMessageHistory(). Persist quietly; no per-message webhooks.
    sock.ev.on('messaging-history.set', (h: { messages?: unknown[]; syncType?: unknown }) => {
      const saved: NormalizedMessage[] = []
      for (const msg of h.messages ?? []) {
        const n = this.normalize(name, msg as Record<string, never>)
        if (!n) continue
        this.history.save(n)
        saved.push(n)
      }
      // After the whole batch, so an edit listed before its original still lands.
      for (const n of saved) this.resolveEdit(n, ownJids())
      if (saved.length) this.emit('event', { session: name, event: 'history.set', payload: { saved: saved.length, syncType: h.syncType }, timestamp: Date.now() })
    })

    const relay = (event: string) => (payload: unknown) =>
      this.emit('event', { session: name, event, payload, timestamp: Date.now() })

    sock.ev.on('messages.update', relay('message.update'))
    sock.ev.on('messages.reaction', relay('message.reaction'))
    sock.ev.on('message-receipt.update', relay('message.ack'))
    sock.ev.on('presence.update', relay('presence.update'))
    sock.ev.on('group-participants.update', relay('group.participants'))
    sock.ev.on('groups.update', relay('group.update'))
  }

  // Apply an edit to its original and record on the edit row what happened.
  // Never lets a bad edit stop the message being stored or relayed.
  private resolveEdit(n: NormalizedMessage, ownJids: string[]) {
    try {
      const line = applyEdit(this.history, n, ownJids)
      if (line !== undefined && line !== n.body) {
        n.type = SYSTEM_TYPE
        n.body = line
        this.history.save(n)
      }
    } catch (e) {
      this.logger.warn({ e, msgId: n.msgId }, 'applying edit failed')
    }
  }

  // Edits stored before they were decrypted, or that arrived before their
  // original, get another try once per process. Replays are no-ops.
  private repairEdits(session: string, ownJids: string[]) {
    if (this.editsRepaired.has(session)) return
    this.editsRepaired.add(session)
    try {
      for (const m of this.history.editCandidates(session)) this.resolveEdit(m, ownJids)
    } catch (e) {
      this.logger.warn({ e, session }, 'edit repair failed')
    }
  }

  // Pull media to disk as soon as the message lands. Off the critical path:
  // a failure here must never stop the message being stored or relayed.
  private fetchMedia(session: string, n: NormalizedMessage, raw: unknown, sock: WASocket) {
    if (!this.media || !hasMedia(raw)) return
    void this.media
      .saveIncoming(raw, (sock as { updateMediaMessage?: unknown }).updateMediaMessage)
      .then((path) => {
        if (path) this.history.setMediaPath(session, n.chatId, n.msgId, path)
      })
      .catch((e) => this.logger.warn({ e, msgId: n.msgId }, 'inbound media fetch failed'))
  }

  private normalize(session: string, msg: Record<string, never>): NormalizedMessage | undefined {
    const key = (msg as {
      key?: { remoteJid?: string; remoteJidAlt?: string; id?: string; fromMe?: boolean }
    }).key
    const rawJid = key?.remoteJid
    if (!rawJid || !key?.id) return undefined
    // WhatsApp's lid addressing files a 1:1 chat under an @lid JID, while
    // remoteJidAlt carries the stable phone-number JID. Key the conversation by
    // the phone JID so inbound replies aren't split off under a separate @lid id
    // that lookups (which use the phone JID) never match.
    const jid =
      rawJid.endsWith('@lid') && key.remoteJidAlt?.endsWith('@s.whatsapp.net')
        ? key.remoteJidAlt
        : rawJid
    const content = (msg as { message?: Record<string, unknown> }).message ?? {}
    const system = describeSystemEvent(msg)
    const type = system !== undefined ? SYSTEM_TYPE : contentType(content)
    const body =
      system ??
      (content.conversation as string) ??
      ((content.extendedTextMessage as { text?: string })?.text) ??
      contactBody(content)
    const caption =
      (content.imageMessage as { caption?: string })?.caption ??
      (content.videoMessage as { caption?: string })?.caption ??
      (content.documentMessage as { caption?: string })?.caption
    const ts = (msg as { messageTimestamp?: number | { toNumber?: () => number } }).messageTimestamp
    const timestamp =
      typeof ts === 'number' ? ts : (ts?.toNumber?.() ?? Math.floor(Date.now() / 1000))
    return {
      session,
      chatId: jid,
      msgId: key.id,
      fromMe: !!key.fromMe,
      timestamp,
      type,
      body,
      caption,
      raw: msg,
    }
  }

  // Request older messages for a chat from WhatsApp. Results arrive
  // asynchronously via the 'messaging-history.set' handler above and are
  // persisted there; this returns the request id, not the messages.
  async backfill(name: string, chatId: string, count = 50): Promise<{ requestId: string }> {
    const sock = this.entries.get(name)?.sock
    if (!sock) throw new Error('session not started')
    const anchor =
      this.history.oldest(name, normalizeJid(chatId)) ?? this.history.oldest(name, chatId)
    if (!anchor) {
      throw new Error('no stored message in this chat to page back from; send or receive one first')
    }
    const key = { remoteJid: anchor.chatId, id: anchor.msgId, fromMe: anchor.fromMe }
    const fetchHistory = (sock as { fetchMessageHistory?: (c: number, k: unknown, t: number) => Promise<string> })
      .fetchMessageHistory
    if (!fetchHistory) throw new Error('fetchMessageHistory not supported by this engine')
    const requestId = await fetchHistory(count, key, anchor.timestamp)
    return { requestId }
  }

  async stop(name: string): Promise<void> {
    const e = this.entries.get(name)
    try {
      e?.sock?.end?.(undefined as never)
    } catch {
      /* ignore */
    }
    this.setStatus(name, 'STOPPED')
  }

  async restart(name: string): Promise<void> {
    await this.stop(name)
    await this.start(name)
  }

  async logout(name: string): Promise<void> {
    const e = this.entries.get(name)
    try {
      await e?.sock?.logout?.()
    } catch {
      /* ignore */
    }
    this.db.prepare('DELETE FROM auth_state WHERE session=?').run(name)
    this.setStatus(name, 'STOPPED')
  }
}

import { createDecipheriv, hkdfSync } from 'node:crypto'
import { jidNormalizedUser, normalizeMessageContent, proto } from '@whiskeysockets/baileys'
import type { HistoryStore } from '../db/historyStore.js'
import type { NormalizedMessage } from './types.js'

// WhatsApp's SecretEncryptedMessage.SecretEncType. Stored rows carry the name;
// live protobuf objects, and values newer than the bundled Baileys, the number.
const SECRET_ENC_TYPES = ['UNKNOWN', 'EVENT_EDIT', 'MESSAGE_EDIT', 'MESSAGE_SCHEDULE', 'POLL_EDIT', 'POLL_ADD_OPTION']

// HKDF use-case labels, as WhatsApp Web and whatsmeow use them.
const USE_CASE: Record<string, string> = {
  MESSAGE_EDIT: 'Message Edit',
  EVENT_EDIT: 'Event Edit',
  POLL_EDIT: 'Poll Edit',
  POLL_ADD_OPTION: 'Poll Add Option',
}

const LABEL: Record<string, string> = {
  MESSAGE_EDIT: 'message edited',
  EVENT_EDIT: 'event edited',
  POLL_EDIT: 'poll edited',
  POLL_ADD_OPTION: 'poll option added',
  MESSAGE_SCHEDULE: 'scheduled message (encrypted, not supported)',
}

type Key = { remoteJid?: string; remoteJidAlt?: string; participant?: string; participantAlt?: string; fromMe?: boolean; id?: string }
type Raw = { key?: Key; message?: Record<string, unknown> }
type SecretMessage = { targetMessageKey?: Key; encPayload?: unknown; encIv?: unknown; secretEncType?: unknown }

export function secretEncTypeName(v: unknown): string {
  if (typeof v === 'number') return SECRET_ENC_TYPES[v] ?? String(v)
  return v == null ? 'UNKNOWN' : String(v)
}

// The generic line for a secret-encrypted row, before (or without) decryption.
export function secretLabel(sem: SecretMessage | null | undefined): string {
  const type = secretEncTypeName(sem?.secretEncType)
  return LABEL[type] ?? `encrypted update (${type}, not supported)`
}

// Bytes come back as a Uint8Array from Baileys, as base64 from rows Baileys
// serialised, and as {type:'Buffer',data} from rows built from plain objects.
function toBytes(v: unknown): Buffer | undefined {
  if (v instanceof Uint8Array) return Buffer.from(v)
  if (typeof v === 'string' && v) return Buffer.from(v, 'base64')
  const o = v as { type?: string; data?: number[] } | null
  if (o?.type === 'Buffer' && Array.isArray(o.data)) return Buffer.from(o.data)
  return undefined
}

function senderJids(key: Key, ownJids: string[]): string[] {
  if (key.fromMe) return ownJids
  if (key.participant) return [key.participant, key.participantAlt ?? '']
  return [key.remoteJid ?? '', key.remoteJidAlt ?? '']
}

function uniqueUsers(jids: string[]): string[] {
  return [...new Set(jids.filter(Boolean).map((j) => jidNormalizedUser(j)).filter(Boolean))]
}

// WhatsApp derives the key from the original message's secret and the PN or LID
// form of both senders, and which form it picked isn't recorded. Try each pair;
// the GCM tag only verifies for the right one.
function decrypt(sem: SecretMessage, secret: Buffer, targetId: string, origSenders: string[], editors: string[]) {
  const payload = toBytes(sem.encPayload)
  const iv = toBytes(sem.encIv)
  const useCase = USE_CASE[secretEncTypeName(sem.secretEncType)]
  if (!payload || payload.length <= 16 || !iv || !useCase) return undefined
  for (const orig of origSenders) {
    for (const editor of editors) {
      const key = Buffer.from(hkdfSync('sha256', secret, Buffer.alloc(0), Buffer.from(targetId + orig + editor + useCase), 32))
      try {
        const d = createDecipheriv('aes-256-gcm', key, iv)
        d.setAuthTag(payload.subarray(-16))
        const plain = Buffer.concat([d.update(payload.subarray(0, -16)), d.final()])
        return proto.Message.decode(plain).toJSON() as Record<string, unknown>
      } catch {
        // wrong JID pair; try the next
      }
    }
  }
  return undefined
}

// The text an edit carries, and whether it replaces a body or a media caption.
// Album items, view-once and similar wrappers are unwrapped first.
function editedText(content: Record<string, unknown> | undefined): { text: string; field: 'body' | 'caption' } | undefined {
  type Part = { text?: string; caption?: string; name?: string }
  const c = (normalizeMessageContent(content as never) ?? {}) as Record<string, Part | undefined> & { conversation?: string }
  const body = c.conversation ?? c.extendedTextMessage?.text
  if (body !== undefined) return { text: body, field: 'body' }
  const caption = c.imageMessage?.caption ?? c.videoMessage?.caption ?? c.documentMessage?.caption
  if (caption !== undefined) return { text: caption, field: 'caption' }
  const name = c.eventMessage?.name ?? c.pollCreationMessage?.name ?? c.pollCreationMessageV2?.name ?? c.pollCreationMessageV3?.name
  return name !== undefined ? { text: name, field: 'body' } : undefined
}

function editTimestampMs(protocol: { timestampMs?: unknown }, fallbackSeconds: number): number {
  const ms = Number(protocol.timestampMs)
  return Number.isFinite(ms) && ms > 0 ? ms : fallbackSeconds * 1000
}

// If m is an edit (a plain protocolMessage edit or a secret-encrypted one),
// write the new text onto the original message. Returns the line to store on
// the edit row itself, or undefined when m is not an edit.
export function applyEdit(history: HistoryStore, m: NormalizedMessage, ownJids: string[]): string | undefined {
  const raw = (m.raw ?? {}) as Raw
  const content = raw.message ?? {}
  const sem = content.secretEncryptedMessage as SecretMessage | undefined
  const p = content.protocolMessage as { type?: unknown; key?: Key } | undefined
  if (!sem && !(p && (p.type === 'MESSAGE_EDIT' || p.type === 14))) return undefined

  const label = sem ? secretLabel(sem) : 'message edited'
  if (sem && !USE_CASE[secretEncTypeName(sem.secretEncType)]) return label
  const targetId = sem ? sem.targetMessageKey?.id : p?.key?.id
  if (!targetId) return `${label}, but the edit names no original message`
  const original = history.get(m.session, m.chatId, targetId)
  const origRaw = (original?.raw ?? {}) as Raw
  const editors = uniqueUsers(senderJids(raw.key ?? {}, ownJids))
  const origSenders = original ? uniqueUsers(senderJids(origRaw.key ?? {}, ownJids)) : []

  let decrypted = content
  if (sem) {
    if (!original) return `${label}, but the original message is not in history so the change can't be read`
    const secret = toBytes((origRaw.message?.messageContextInfo as { messageSecret?: unknown } | undefined)?.messageSecret)
    if (!secret) return `${label}, but the original message has no stored secret so the change can't be decrypted`
    const plain = decrypt(sem, secret, targetId, origSenders, editors)
    if (!plain) return `${label}, but the change could not be decrypted`
    decrypted = plain
  }

  // An edit decrypts to (or arrives as) a protocolMessage wrapping the new content.
  const protocol = (decrypted.protocolMessage ?? {}) as { editedMessage?: Record<string, unknown>; timestampMs?: unknown }
  const edited = editedText(protocol.editedMessage ?? decrypted)
  if (!edited) return label
  const line = `${label}: ${edited.text}`
  if (!original) return `${line} (original message is not in history)`
  // WhatsApp only lets people edit their own messages. Everyone in a chat holds
  // the original's secret, so a matching key alone doesn't prove authorship.
  if (!origSenders.some((j) => editors.includes(j))) return `${label} by someone other than the sender, not applied`
  // Event and poll edits are reported on their own row; their originals have no text to replace.
  if (label !== 'message edited') return line
  history.applyEdit(m.session, m.chatId, targetId, edited, editTimestampMs(protocol, m.timestamp))
  return line
}

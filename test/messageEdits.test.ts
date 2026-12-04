import { describe, it, expect } from 'vitest'
import { EventEmitter } from 'node:events'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { aesEncryptGCM, hmacSign, proto } from '@whiskeysockets/baileys'
import { openDb } from '../src/db/database.js'
import { HistoryStore } from '../src/db/historyStore.js'
import { SessionManager } from '../src/core/sessionManager.js'
import { makeLogger } from '../src/logger.js'

const CONTACT_LID = '100000000001@lid'
const CONTACT_PN = '15550001111@s.whatsapp.net'
const ME_LID = '200000000002@lid'
const ME_PN = '15559998888@s.whatsapp.net'
const SECRET = Buffer.alloc(32, 7)

// Builds a secret-encrypted edit the way WhatsApp does, using Baileys' own
// HMAC/GCM primitives (the same HKDF-by-hand it uses for poll votes) so the
// fixture does not share code with the decrypter under test.
function encryptEdit(opts: { targetId: string; origSender: string; editor: string; text: string; useCase?: string; secret?: Buffer }) {
  const useCase = opts.useCase ?? 'Message Edit'
  const info = Buffer.from(opts.targetId + opts.origSender + opts.editor + useCase)
  const prk = hmacSign(opts.secret ?? SECRET, new Uint8Array(32))
  const key = hmacSign(Buffer.concat([info, Buffer.from([1])]), prk)
  const iv = Buffer.alloc(12, 3)
  const plaintext = proto.Message.encode({
    protocolMessage: {
      key: { remoteJid: ME_LID, fromMe: true, id: opts.targetId },
      type: proto.Message.ProtocolMessage.Type.MESSAGE_EDIT,
      editedMessage: { conversation: opts.text },
      timestampMs: 1700000005000,
    },
  }).finish()
  return { encPayload: aesEncryptGCM(Buffer.from(plaintext), key, iv, Buffer.alloc(0)), encIv: iv }
}

function original(id: string, text: string, withSecret = true) {
  return {
    key: { remoteJid: CONTACT_LID, remoteJidAlt: CONTACT_PN, fromMe: false, id, addressingMode: 'lid' },
    messageTimestamp: 1700000000,
    message: {
      conversation: text,
      ...(withSecret ? { messageContextInfo: { messageSecret: SECRET } } : {}),
    },
  }
}

function secretEdit(id: string, targetId: string, enc: { encPayload: Buffer; encIv: Buffer }, secretEncType: string | number = 'MESSAGE_EDIT') {
  return {
    key: { remoteJid: CONTACT_LID, remoteJidAlt: CONTACT_PN, fromMe: false, id, addressingMode: 'lid' },
    messageTimestamp: 1700000005,
    message: {
      secretEncryptedMessage: {
        targetMessageKey: { remoteJid: ME_LID, fromMe: true, id: targetId },
        ...enc,
        secretEncType,
      },
    },
  }
}

function fakeSocket() {
  const sock = new EventEmitter() as EventEmitter & Record<string, unknown>
  ;(sock as { ev: unknown }).ev = sock
  // Any attempt to talk to WhatsApp fails the test.
  sock.sendMessage = async () => {
    throw new Error('outbound send attempted in a test')
  }
  sock.sendNode = async () => {}
  sock.end = () => {}
  sock.ws = new EventEmitter()
  return sock
}

function newManager(dir = mkdtempSync(join(tmpdir(), 'wa-edit-'))) {
  const db = openDb(dir)
  // Pretend the session is paired so the manager knows its own JIDs.
  db.prepare('INSERT OR REPLACE INTO auth_state(session,key,value) VALUES(?,?,?)').run(
    'default',
    'creds',
    JSON.stringify({ me: { id: '15559998888:3@s.whatsapp.net', lid: '200000000002:3@lid' } }),
  )
  const hs = new HistoryStore(db)
  const sock = fakeSocket()
  const mgr = new SessionManager(db, hs, makeLogger('silent'), async () => sock as never)
  return { mgr, sock, hs, db, dir }
}

const upsert = (sock: EventEmitter, ...messages: unknown[]) => sock.emit('messages.upsert', { type: 'notify', messages })

describe('message edits', () => {
  it('decrypts a secret-encrypted edit and applies it to the original', async () => {
    const { mgr, sock, hs } = newManager()
    await mgr.start('default')
    upsert(sock, original('ORIG1', 'meet at the stattion'))
    const enc = encryptEdit({ targetId: 'ORIG1', origSender: CONTACT_LID, editor: CONTACT_LID, text: 'meet at the station' })
    upsert(sock, secretEdit('EDIT1', 'ORIG1', enc))

    const orig = hs.get('default', CONTACT_PN, 'ORIG1')!
    expect(orig.body).toBe('meet at the station')
    expect(orig.edited).toBe(true)
    expect(orig.previousText).toBe('meet at the stattion')
    expect(orig.editedAt).toBe(1700000005)

    const visible = hs.list('default', CONTACT_PN, 10, { includeSystem: false })
    expect(visible.map((m) => m.msgId)).toEqual(['ORIG1'])
    const edit = hs.get('default', CONTACT_PN, 'EDIT1')!
    expect(edit.type).toBe('system')
    expect(edit.body).toBe('message edited: meet at the station')
  })

  it('labels an edit whose original has no stored secret instead of leaving it opaque', async () => {
    const { mgr, sock, hs } = newManager()
    await mgr.start('default')
    upsert(sock, original('ORIG2', 'before', false))
    const enc = encryptEdit({ targetId: 'ORIG2', origSender: CONTACT_LID, editor: CONTACT_LID, text: 'after' })
    upsert(sock, secretEdit('EDIT2', 'ORIG2', enc))

    const orig = hs.get('default', CONTACT_PN, 'ORIG2')!
    expect(orig.body).toBe('before')
    expect(orig.edited).toBeUndefined()
    const edit = hs.get('default', CONTACT_PN, 'EDIT2')!
    expect(edit.type).toBe('system')
    expect(edit.body).toMatch(/message edited.*no stored secret/)
  })

  it('labels an edit whose original is not in history', async () => {
    const { mgr, sock, hs } = newManager()
    await mgr.start('default')
    const enc = encryptEdit({ targetId: 'GONE', origSender: CONTACT_LID, editor: CONTACT_LID, text: 'x' })
    upsert(sock, secretEdit('EDIT3', 'GONE', enc))
    const edit = hs.get('default', CONTACT_PN, 'EDIT3')!
    expect(edit.type).toBe('system')
    expect(edit.body).toMatch(/message edited.*original message is not in history/)
  })

  it('keeps the edited text when the original is delivered again', async () => {
    const { mgr, sock, hs } = newManager()
    await mgr.start('default')
    upsert(sock, original('ORIG4', 'old'))
    upsert(sock, secretEdit('EDIT4', 'ORIG4', encryptEdit({ targetId: 'ORIG4', origSender: CONTACT_LID, editor: CONTACT_LID, text: 'new' })))
    sock.emit('messaging-history.set', { messages: [original('ORIG4', 'old')] })
    expect(hs.get('default', CONTACT_PN, 'ORIG4')!.body).toBe('new')
  })

  it('applies an edit that precedes its original in a history batch', async () => {
    const { mgr, sock, hs } = newManager()
    await mgr.start('default')
    const enc = encryptEdit({ targetId: 'ORIG5', origSender: CONTACT_LID, editor: CONTACT_LID, text: 'fixed' })
    sock.emit('messaging-history.set', { messages: [secretEdit('EDIT5', 'ORIG5', enc), original('ORIG5', 'fixd')] })
    const orig = hs.get('default', CONTACT_PN, 'ORIG5')!
    expect(orig.body).toBe('fixed')
    expect(orig.previousText).toBe('fixd')
  })

  it('applies a plain protocolMessage edit to the original', async () => {
    const { mgr, sock, hs } = newManager()
    await mgr.start('default')
    upsert(sock, original('ORIG6', 'teh'))
    upsert(sock, {
      key: { remoteJid: CONTACT_PN, fromMe: false, id: 'EDIT6' },
      messageTimestamp: 1700000009,
      message: {
        protocolMessage: {
          key: { remoteJid: ME_PN, fromMe: true, id: 'ORIG6' },
          type: 'MESSAGE_EDIT',
          editedMessage: { conversation: 'the' },
        },
      },
    })
    const orig = hs.get('default', CONTACT_PN, 'ORIG6')!
    expect(orig.body).toBe('the')
    expect(orig.previousText).toBe('teh')
  })

  it('decrypts my own edits, made from the phone, using the session JIDs', async () => {
    const { mgr, sock, hs } = newManager()
    await mgr.start('default')
    upsert(sock, {
      key: { remoteJid: CONTACT_LID, remoteJidAlt: CONTACT_PN, fromMe: true, id: 'MINE' },
      messageTimestamp: 1700000000,
      message: { extendedTextMessage: { text: 'see you at 9' }, messageContextInfo: { messageSecret: SECRET } },
    })
    const enc = encryptEdit({ targetId: 'MINE', origSender: ME_LID, editor: ME_LID, text: 'see you at 10' })
    upsert(sock, {
      key: { remoteJid: CONTACT_LID, remoteJidAlt: CONTACT_PN, fromMe: true, id: 'MINE-EDIT' },
      messageTimestamp: 1700000005,
      message: {
        secretEncryptedMessage: { targetMessageKey: { remoteJid: CONTACT_LID, fromMe: true, id: 'MINE' }, ...enc, secretEncType: 2 },
      },
    })
    expect(hs.get('default', CONTACT_PN, 'MINE')!.body).toBe('see you at 10')
  })

  it('applies a caption edit on an album photo to the caption', async () => {
    const { mgr, sock, hs } = newManager()
    await mgr.start('default')
    upsert(sock, {
      key: { remoteJid: CONTACT_PN, fromMe: false, id: 'PHOTO' },
      messageTimestamp: 1700000000,
      message: { imageMessage: { caption: 'beach' }, messageContextInfo: { messageSecret: SECRET } },
    })
    upsert(sock, {
      key: { remoteJid: CONTACT_PN, fromMe: false, id: 'PHOTO-EDIT' },
      messageTimestamp: 1700000005,
      message: {
        protocolMessage: {
          key: { remoteJid: ME_PN, fromMe: true, id: 'PHOTO' },
          type: 'MESSAGE_EDIT',
          editedMessage: { associatedChildMessage: { message: { imageMessage: { caption: 'beach at dusk' } } } },
        },
      },
    })
    expect(hs.get('default', CONTACT_PN, 'PHOTO')).toMatchObject({ caption: 'beach at dusk', previousText: 'beach', edited: true })
    expect(hs.get('default', CONTACT_PN, 'PHOTO')!.body).toBeUndefined()
  })

  it('refuses an edit made by someone other than the original sender', async () => {
    const { mgr, sock, hs } = newManager()
    await mgr.start('default')
    const GROUP = '120363000000000001@g.us'
    const ALICE = '100000000011@lid'
    const MALLORY = '100000000022@lid'
    upsert(sock, {
      key: { remoteJid: GROUP, participant: ALICE, fromMe: false, id: 'ALICE1' },
      messageTimestamp: 1700000000,
      message: { conversation: 'lunch at 1', messageContextInfo: { messageSecret: SECRET } },
    })
    // Every member holds the secret, so Mallory can build a key that verifies.
    const enc = encryptEdit({ targetId: 'ALICE1', origSender: MALLORY, editor: MALLORY, text: 'lunch cancelled' })
    upsert(sock, {
      key: { remoteJid: GROUP, participant: MALLORY, fromMe: false, id: 'FORGED' },
      messageTimestamp: 1700000005,
      message: { secretEncryptedMessage: { targetMessageKey: { remoteJid: GROUP, fromMe: true, id: 'ALICE1' }, ...enc, secretEncType: 'MESSAGE_EDIT' } },
    })
    const enc2 = encryptEdit({ targetId: 'ALICE1', origSender: ALICE, editor: MALLORY, text: 'lunch cancelled' })
    upsert(sock, {
      key: { remoteJid: GROUP, participant: MALLORY, fromMe: false, id: 'FORGED2' },
      messageTimestamp: 1700000006,
      message: { secretEncryptedMessage: { targetMessageKey: { remoteJid: GROUP, fromMe: false, id: 'ALICE1' }, ...enc2, secretEncType: 'MESSAGE_EDIT' } },
    })
    upsert(sock, {
      key: { remoteJid: GROUP, participant: MALLORY, fromMe: false, id: 'FORGED3' },
      messageTimestamp: 1700000007,
      message: { protocolMessage: { key: { remoteJid: GROUP, fromMe: false, id: 'ALICE1' }, type: 'MESSAGE_EDIT', editedMessage: { conversation: 'lunch cancelled' } } },
    })
    expect(hs.get('default', GROUP, 'ALICE1')!.body).toBe('lunch at 1')
    expect(hs.get('default', GROUP, 'ALICE1')!.edited).toBeUndefined()
    expect(hs.get('default', GROUP, 'FORGED2')!.body).toMatch(/someone other than the sender/)
    expect(hs.get('default', GROUP, 'FORGED3')!.body).toMatch(/someone other than the sender/)
  })

  it('applies an edit that arrives in the same live batch ahead of its original', async () => {
    const { mgr, sock, hs } = newManager()
    await mgr.start('default')
    const enc = encryptEdit({ targetId: 'ORIG9', origSender: CONTACT_LID, editor: CONTACT_LID, text: 'on my way' })
    upsert(sock, secretEdit('EDIT9', 'ORIG9', enc), original('ORIG9', 'on my wya'))
    expect(hs.get('default', CONTACT_PN, 'ORIG9')!.body).toBe('on my way')
  })

  it('labels secret types it cannot apply rather than dropping them', async () => {
    const { mgr, sock, hs } = newManager()
    await mgr.start('default')
    upsert(sock, secretEdit('SCHED', 'X', { encPayload: Buffer.alloc(20), encIv: Buffer.alloc(12) }, 3))
    upsert(sock, secretEdit('FUTURE', 'X', { encPayload: Buffer.alloc(20), encIv: Buffer.alloc(12) }, 9))
    expect(hs.get('default', CONTACT_PN, 'SCHED')).toMatchObject({ type: 'system', body: expect.stringMatching(/scheduled message/) })
    expect(hs.get('default', CONTACT_PN, 'FUTURE')).toMatchObject({ type: 'system', body: expect.stringMatching(/encrypted update.*9/) })
  })

  it('repairs edits stored before decryption existed, once, on start', async () => {
    const first = newManager()
    // Rows as an older build stored them: bytes base64-encoded, edit left opaque.
    const b64 = (o: unknown) => JSON.parse(JSON.stringify(o, (_k, v) => (v?.type === 'Buffer' ? Buffer.from(v.data).toString('base64') : v)))
    const enc = encryptEdit({ targetId: 'OLD', origSender: CONTACT_LID, editor: CONTACT_LID, text: 'corrected' })
    for (const [raw, type, body] of [
      [b64(original('OLD', 'corected')), 'conversation', 'corected'],
      [b64(secretEdit('OLD-EDIT', 'OLD', enc)), 'secretEncryptedMessage', undefined],
    ] as const) {
      first.hs.save({ session: 'default', chatId: CONTACT_PN, msgId: raw.key.id, fromMe: false, timestamp: raw.messageTimestamp, type, body, raw })
    }
    first.db.close()

    const second = newManager(first.dir)
    await second.mgr.start('default')
    const orig = second.hs.get('default', CONTACT_PN, 'OLD')!
    expect(orig.body).toBe('corrected')
    expect(orig.previousText).toBe('corected')
    expect(second.hs.get('default', CONTACT_PN, 'OLD-EDIT')).toMatchObject({ type: 'system', body: 'message edited: corrected' })

    await second.mgr.restart('default')
    expect(second.hs.get('default', CONTACT_PN, 'OLD')!.previousText).toBe('corected')
  })
})

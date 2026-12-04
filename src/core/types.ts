export type SessionStatus = 'STARTING' | 'SCAN_QR_CODE' | 'WORKING' | 'STOPPED' | 'FAILED'

export interface NormalizedMessage {
  session: string
  chatId: string
  msgId: string
  fromMe: boolean
  timestamp: number
  type: string
  body?: string
  caption?: string
  mediaPath?: string
  // Set once a later edit has replaced body (or caption); previousText is the
  // text it replaced.
  edited?: boolean
  editedAt?: number
  previousText?: string
  raw: unknown
}

export type OutgoingType =
  | 'text'
  | 'image'
  | 'file'
  | 'voice'
  | 'video'
  | 'location'
  | 'contact'
  | 'poll'

export interface OutgoingMedia {
  data?: string
  url?: string
  mimetype?: string
  filename?: string
}

export interface OutgoingContact {
  fullName: string
  organization?: string
  phone: string
}

export interface OutgoingPoll {
  name: string
  options: string[]
  selectableCount?: number
}

export interface OutgoingMessage {
  chatId: string
  type: OutgoingType
  text?: string
  caption?: string
  media?: OutgoingMedia
  location?: { latitude: number; longitude: number }
  contact?: OutgoingContact
  poll?: OutgoingPoll
  // Bypass the cold-send anti-spam guard for a deliberate, vetted send.
  force?: boolean
}

export type PresenceType = 'available' | 'unavailable' | 'composing' | 'recording' | 'paused'

export interface WebhookEvent {
  session: string
  event: string
  payload: unknown
  timestamp: number
}

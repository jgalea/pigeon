import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)

export interface VideoInfo {
  thumbnail?: Buffer
  seconds?: number
}

export type VideoInspector = (video: Buffer) => Promise<VideoInfo>

const THUMB_WIDTH = 192
const SAFE_INPUT = ['-protocol_whitelist', 'file', '-format_whitelist', 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm']

async function frameAt(input: string, out: string, at: string): Promise<Buffer | undefined> {
  try {
    await run('ffmpeg', ['-v', 'error', '-ss', at, ...SAFE_INPUT, '-i', input, '-y', '-vf', `scale=${THUMB_WIDTH}:-2`, '-vframes', '1', '-q:v', '6', out], {
      timeout: 20_000,
    })
    const buf = await readFile(out)
    return buf.length > 0 ? buf : undefined
  } catch {
    return undefined
  }
}

async function brightness(input: string, at: string): Promise<number | undefined> {
  try {
    const { stdout } = await run(
      'ffmpeg',
      ['-v', 'error', '-ss', at, ...SAFE_INPUT, '-i', input, '-vf', 'scale=32:-2,format=gray', '-vframes', '1', '-f', 'rawvideo', '-'],
      { timeout: 20_000, encoding: 'buffer', maxBuffer: 1 << 20 },
    )
    const px = stdout as unknown as Buffer
    if (!px.length) return undefined
    let sum = 0
    for (const v of px) sum += v
    return sum / px.length
  } catch {
    return undefined
  }
}

// Candidate preview times, earliest first: the opening second is often a title card or a fade from black.
export function previewTimes(seconds: number | undefined): string[] {
  if (!seconds) return ['1', '0']
  const at = [0.25, 0.4, 0.1, 0.6].map((f) => (seconds * f).toFixed(2))
  return [...at, '1', '0']
}

// A usable preview shows a picture: not a black (or blown-out white) frame.
export const usableBrightness = (mean: number) => mean >= 40 && mean <= 225

export const inspectVideo: VideoInspector = async (video) => {
  const dir = await mkdtemp(join(tmpdir(), 'pigeon-vid-'))
  try {
    const input = join(dir, 'in')
    await writeFile(input, video)
    let seconds: number | undefined
    let exact: number | undefined
    try {
      const { stdout } = await run(
        'ffprobe',
        ['-v', 'error', ...SAFE_INPUT, '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', input],
        { timeout: 10_000 },
      )
      exact = parseFloat(stdout)
      const d = Math.round(exact)
      if (Number.isFinite(d) && d > 0) seconds = d
    } catch {}
    const times = previewTimes(Number.isFinite(exact) && exact! > 0 ? exact : undefined)
    let at: string | undefined
    for (const t of times) {
      const mean = await brightness(input, t)
      if (mean !== undefined && usableBrightness(mean)) {
        at = t
        break
      }
    }
    const thumbnail =
      (at !== undefined ? await frameAt(input, join(dir, 'p.jpg'), at) : undefined) ??
      (await frameAt(input, join(dir, '1.jpg'), '1')) ??
      (await frameAt(input, join(dir, '0.jpg'), '0'))
    return { thumbnail, seconds }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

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

export const inspectVideo: VideoInspector = async (video) => {
  const dir = await mkdtemp(join(tmpdir(), 'pigeon-vid-'))
  try {
    const input = join(dir, 'in')
    await writeFile(input, video)
    const thumbnail = (await frameAt(input, join(dir, '1.jpg'), '1')) ?? (await frameAt(input, join(dir, '0.jpg'), '0'))
    let seconds: number | undefined
    try {
      const { stdout } = await run(
        'ffprobe',
        ['-v', 'error', ...SAFE_INPUT, '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', input],
        { timeout: 10_000 },
      )
      const d = Math.round(parseFloat(stdout))
      if (Number.isFinite(d) && d > 0) seconds = d
    } catch {}
    return { thumbnail, seconds }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

import { execFileSync } from 'node:child_process'
import { readFileSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { inspectVideo, previewTimes, usableBrightness } from '../src/core/videoThumb.js'

const hasFfmpeg = (() => {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()

describe('preview frame choice', () => {
  it('looks past the opening second when the duration is known', () => {
    expect(previewTimes(160)[0]).toBe('40.00')
    expect(previewTimes(undefined)).toEqual(['1', '0'])
  })

  it('rejects black and blown-out frames', () => {
    expect(usableBrightness(1.9)).toBe(false)
    expect(usableBrightness(250)).toBe(false)
    expect(usableBrightness(110)).toBe(true)
  })

  it.skipIf(!hasFfmpeg)('takes the preview from a picture, not a black title card', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pigeon-test-'))
    const out = join(dir, 'v.mp4')
    // 4 s of black, then 12 s of mid grey: the old 1 s grab was black
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=black:s=320x180:d=4', '-f', 'lavfi', '-i', 'color=gray:s=320x180:d=12',
      '-filter_complex', '[0][1]concat=n=2:v=1', '-pix_fmt', 'yuv420p', out])
    const { thumbnail, seconds } = await inspectVideo(readFileSync(out))
    expect(seconds).toBe(16)
    expect(thumbnail).toBeDefined()
    const px = execFileSync('ffmpeg', ['-v', 'error', '-i', 'pipe:0', '-vf', 'format=gray', '-f', 'rawvideo', '-'], { input: thumbnail })
    const mean = px.reduce((a, v) => a + v, 0) / px.length
    expect(mean).toBeGreaterThan(40)
  })
})

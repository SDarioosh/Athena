// 16 kHz mono PCM16 (what the G2's microphones deliver) wrapped as a WAV file, the format
// the hub's relay accepts with `codec=wav` (`check_wav` in the hub's call_recorder.py).

export const RATE = 16000
export const BYTES_PER_SECOND = RATE * 2

export function wav(pcm: Uint8Array): Uint8Array {
  const out = new Uint8Array(44 + pcm.length)
  const v = new DataView(out.buffer)
  const ascii = (at: number, s: string) => [...s].forEach((c, i) => v.setUint8(at + i, c.charCodeAt(0)))
  ascii(0, 'RIFF')
  v.setUint32(4, 36 + pcm.length, true)
  ascii(8, 'WAVE')
  ascii(12, 'fmt ')
  v.setUint32(16, 16, true) // fmt chunk size
  v.setUint16(20, 1, true) // PCM
  v.setUint16(22, 1, true) // mono
  v.setUint32(24, RATE, true)
  v.setUint32(28, BYTES_PER_SECOND, true)
  v.setUint16(32, 2, true) // block align
  v.setUint16(34, 16, true) // bits
  ascii(36, 'data')
  v.setUint32(40, pcm.length, true)
  out.set(pcm, 44)
  return out
}

/** Loudness of one PCM16 LE frame in dBFS (-90 for silence), for the glasses' level meter. */
export function levelDb(pcm: Uint8Array): number {
  const n = Math.floor(pcm.length / 2)
  if (n === 0) return -90
  const v = new DataView(pcm.buffer, pcm.byteOffset, n * 2)
  let sum = 0
  for (let i = 0; i < n; i++) {
    const s = v.getInt16(i * 2, true) / 32768
    sum += s * s
  }
  const rms = Math.sqrt(sum / n)
  return rms > 0 ? Math.max(-90, 20 * Math.log10(rms)) : -90
}

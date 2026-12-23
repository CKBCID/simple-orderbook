// Add seekable chapters and master the original narration without re-encoding
// the picture. Repeated runs always mix from the uncompressed WAV.
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, renameSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const local = (name) => fileURLToPath(new URL(name, import.meta.url))
const cues = JSON.parse(readFileSync(local('src/cues.json'), 'utf8'))
const fps = 30
const last = cues.at(-1)
const frames = last.start + last.frames
const cut = cues.find((cue) => cue.scene === 'wide').start
const output = local('out/orderbook-cid.mp4')
const source = process.argv[2] ?? output
const temp = output + '.' + process.pid + '.mp4'
const probe = execFileSync('ffprobe', [
  '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=nb_frames,r_frame_rate', '-of', 'json', source,
])
const [video] = JSON.parse(probe).streams
if (Number(video.nb_frames) !== frames || video.r_frame_rate !== `${fps}/1`) {
  throw new Error('Render the full animation for this cue sheet before mastering.')
}

function chapter(from, to, title) {
  return ['[CHAPTER]', 'TIMEBASE=1/' + fps, 'START=' + from, 'END=' + to, 'title=' + title].join('\n')
}

const metadata = [
  ';FFMETADATA1',
  'title=Orderbook × CID',
  chapter(0, cut, 'Trader view | A partial fill'),
  chapter(cut, frames, 'Developer view | Building with CID'),
  '',
].join('\n')
mkdirSync(local('out'), { recursive: true })
execFileSync('ffmpeg', [
  '-loglevel', 'error', '-n', '-i', source, '-i', local('public/narration.wav'),
  '-f', 'ffmetadata', '-i', 'pipe:0', '-map', '0:v:0', '-map', '1:a:0',
  '-map_metadata', '2', '-map_chapters', '2', '-c:v', 'copy',
  '-af', 'aresample=96000,volume=7.2dB,alimiter=limit=0.79:attack=5:release=90:level=0:latency=1,aresample=48000',
  '-c:a', 'aac', '-b:a', '160k', '-metadata:s:a:0', 'language=eng', '-movflags', '+faststart', temp,
], { input: metadata })
renameSync(temp, output)

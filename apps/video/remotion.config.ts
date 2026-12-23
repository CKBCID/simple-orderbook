import { existsSync } from 'node:fs'
import { Config } from '@remotion/cli/config'

const chrome = process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
if (existsSync(chrome)) Config.setBrowserExecutable(chrome)
Config.setCodec('h264')
Config.setCrf(17)
Config.setVideoImageFormat('png')
Config.setOverwriteOutput(true)

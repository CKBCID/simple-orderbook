import { useEffect, useEffectEvent, useRef, useState, type MouseEvent } from 'react'
import { useLanguage } from '../../i18n'
import { Dialog } from '../Dialog'
import { Icon } from '../Icon'
import { drawGame } from './drawGame'
import { createRunner, jump, MAX_LIVES, step, type Runner } from './runner'
import { createSound } from './sound'
import './game.css'

type Phase = Runner['status'] | 'ready' | 'paused'
const bestKey = 'orderbook.sprout.best'

function highScore() {
  try {
    return Number(localStorage.getItem(bestKey)) || 0
  } catch {
    return 0
  }
}

function stats({ lives, coins, drops, score }: Runner) {
  return { lives, coins, drops, score }
}

export function SproutGame({ dark, onClose }: { dark: boolean; onClose: () => void }) {
  const { t } = useLanguage()
  const canvas = useRef<HTMLCanvasElement>(null)
  const primary = useRef<HTMLButtonElement>(null)
  const runner = useRef<Runner | null>(null)
  function getRunner() {
    return (runner.current ??= createRunner())
  }
  const sound = useRef<ReturnType<typeof createSound>>(null)
  const [audio, setAudio] = useState(false)
  const [phase, setPhase] = useState<Phase>('ready')
  const [hud, setHud] = useState(() => stats(getRunner()))
  const [best, setBest] = useState(highScore)
  const playing = phase === 'running'
  const paused = phase === 'paused'
  const ended = phase === 'won' || phase === 'lost'

  function action() {
    if (playing) {
      const run = getRunner()
      if (run.jumps < 2) sound.current?.play('jump')
      jump(run)
      return
    }
    if (ended) {
      runner.current = createRunner()
      setHud(stats(runner.current))
    }
    if (!paused) sound.current?.play('start')
    setPhase('running')
  }

  function returnToGame(event: MouseEvent) {
    if (event.detail) primary.current?.focus({ preventScroll: true })
  }

  function toggleSound(event: MouseEvent) {
    returnToGame(event)
    if (sound.current) {
      sound.current.close()
      sound.current = null
    } else {
      sound.current = createSound()
      sound.current?.play('coin')
    }
    setAudio(!!sound.current)
  }

  const keyDown = useEffectEvent((event: KeyboardEvent) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return
    if (event.code === 'KeyP') {
      if (!event.repeat && (playing || paused)) setPhase(playing ? 'paused' : 'running')
    } else if (event.code === 'Space' || event.key === 'ArrowUp') {
      // Keep native space activation on the other dialog buttons for keyboard users.
      if (
        event.code === 'Space' &&
        event.target instanceof HTMLButtonElement &&
        event.target !== primary.current &&
        event.target.matches(':focus-visible')
      )
        return
      event.preventDefault()
      if (!event.repeat) action()
    }
  })

  useEffect(() => {
    primary.current?.focus({ preventScroll: true })
    const pause = () => setPhase((current) => (current === 'running' ? 'paused' : current))
    const onVisibility = () => {
      if (document.hidden) pause()
    }
    window.addEventListener('keydown', keyDown)
    window.addEventListener('blur', pause)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.removeEventListener('keydown', keyDown)
      window.removeEventListener('blur', pause)
      document.removeEventListener('visibilitychange', onVisibility)
      sound.current?.close()
    }
  }, [])

  useEffect(() => {
    const ctx = canvas.current!.getContext('2d')
    if (!ctx) return
    const run = getRunner()
    const ready = phase === 'ready'
    const animate = playing || (ready && !matchMedia('(prefers-reduced-motion: reduce)').matches)
    let last = performance.now()
    let intro = 0
    let pending = 0
    let frame = 0
    const tick = (now: number) => {
      const dt = Math.max(0, Math.min(0.1, (now - last) / 1000))
      last = now
      if (playing) {
        const { lives, coins, drops } = run
        pending += dt
        while (pending >= 1 / 120) {
          step(run, 1 / 120)
          pending -= 1 / 120
        }
        if (run.status !== 'running') {
          setPhase(run.status)
          setHud(stats(run))
          sound.current?.play(run.status)
          if (run.score > best) {
            setBest(run.score)
            try {
              localStorage.setItem(bestKey, String(run.score))
            } catch {
              // The current session still keeps its high score.
            }
          }
        } else if (lives !== run.lives || coins !== run.coins || drops !== run.drops) {
          setHud(stats(run))
          sound.current?.play(drops !== run.drops ? 'drop' : coins !== run.coins ? 'coin' : 'hit')
        }
      } else if (ready) intro += dt
      drawGame(ctx, run, dark, ready ? intro : null)
      if (animate && run.status === 'running') frame = requestAnimationFrame(tick)
    }
    tick(last)
    return () => cancelAnimationFrame(frame)
  }, [phase, playing, best, dark])

  const title = t('小芽快跑', 'Sprout Run')
  const label = playing
    ? t('跳跃', 'Jump')
    : paused
      ? t('继续游戏', 'Resume')
      : ended
        ? t('再玩一次', 'Play again')
        : t('开始游戏', 'Start game')
  const result = paused
    ? t('已暂停', 'Paused')
    : phase === 'won'
      ? t('小芽到家啦！', 'Home at last!')
      : t('再试一次吧！', 'Try again!')
  return (
    <Dialog
      className="sprout-game"
      title={
        <>
          <Icon name="pad" />
          {title}
        </>
      }
      onClose={onClose}
      actions={
        <>
          <button
            className="icon"
            aria-pressed={audio}
            aria-label={t('音效', 'Sound')}
            onClick={toggleSound}
          >
            <Icon name={audio ? 'sound' : 'mute'} />
          </button>
          <button
            className="icon"
            disabled={!playing && !paused}
            aria-label={paused ? t('继续游戏', 'Resume') : t('暂停', 'Pause')}
            title={paused ? t('继续游戏 (P)', 'Resume (P)') : t('暂停 (P)', 'Pause (P)')}
            onClick={(event) => {
              returnToGame(event)
              setPhase(paused ? 'running' : 'paused')
            }}
          >
            <Icon name={paused ? 'play' : 'pause'} />
          </button>
        </>
      }
    >
      <div className="game-screen" data-phase={phase}>
        <div className="game-hud">
          <span className="game-lives" role="img" aria-label={t('生命值 ', 'Lives ') + hud.lives}>
            {Array.from({ length: MAX_LIVES }, (_, index) => (
              <i key={index} className={index < hud.lives ? 'heart' : 'heart empty'} />
            ))}
          </span>
          <span>
            <i className="gold" role="img" aria-label={t('金币', 'Coins')} />
            {String(hud.coins).padStart(2, '0')}
          </span>
          <span>
            <i className="dew" role="img" aria-label={t('水滴', 'Drops')} />
            {hud.drops}
          </span>
          <span className="game-score">
            <small>{t('得分', 'SCORE')}</small>
            {String(hud.score).padStart(4, '0')}
          </span>
          <span>
            <small>{t('最高', 'BEST')}</small>
            {String(best).padStart(4, '0')}
          </span>
        </div>
        <div
          className="game-view"
          onPointerDown={(event) => {
            if (event.button === 0 && event.isPrimary) action()
          }}
        >
          <canvas ref={canvas} width="256" height="112" aria-label={title} />
          {(paused || ended) && (
            <div className="game-message" role="status">
              <strong>{result}</strong>
              <span>
                {t('得分 ', 'Score ')}
                {hud.score}
              </span>
            </div>
          )}
        </div>
      </div>
      <div className="game-controls">
        <div className="game-guide">
          <strong>
            {t('跳过刺球，收集金币，水滴补血', 'Dodge spikes, grab coins, heal with drops')}
          </strong>
          <p className="key-hint">
            <kbd>{t('空格', 'Space')}</kbd> / <kbd>↑</kbd>
            {t('跳跃，空中再按一次二段跳', 'Jump · press again to double jump')}
          </p>
          <p className="tap-hint">
            {t('轻触画面跳跃，连按两次二段跳', 'Tap to jump, tap again to double jump')}
          </p>
        </div>
        <button ref={primary} className="game-action" onClick={action}>
          <Icon name={playing ? 'jump' : 'play'} />
          {label}
        </button>
      </div>
    </Dialog>
  )
}

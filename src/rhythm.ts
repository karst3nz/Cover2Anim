// ---------------------------------------------------------------------------
// Связь с аддоном Yandex Rhythm (https://github.com/karst3nz/yandex-rhythm-docs)
// ---------------------------------------------------------------------------
// Yandex Rhythm анализирует звук плеера. Фону нужны четыре величины: басы,
// общая энергия, верхние частоты и затухающий импульс удара. Если Rhythm не
// установлен или выключен, все значения остаются нулями и фон анимируется
// как раньше.
//
// Откуда берутся данные. PulseSync запускает каждый аддон в своём
// изолированном мире (executeJavaScriptInIsolatedWorld): window.YandexRhythm,
// который ставит Rhythm, виден только в его мире, а detail события
// yandex-rhythm:ready с функциями между мирами не передаётся. Общий у всех
// миров только DOM, поэтому основной канал — CSS-переменные --yr-*, которые
// Rhythm пишет на <html>. Он делает это, только если в каком-то стиле
// встречается «--yr-», — для этого вставляем свой маленький <style>-заявку.
//
// Если аддоны когда-нибудь окажутся в одном мире, используется прямой API
// (событие frame, ~60 раз в секунду): он точнее и не тратит пересчёт стилей.

import {
    RHYTHM_ATTACK_MS,
    RHYTHM_AVERAGE_MS,
    RHYTHM_BASS_GAIN,
    RHYTHM_CSS_POLL_MS,
    RHYTHM_ENERGY_GAIN,
    RHYTHM_EVENT_ENV_MS,
    RHYTHM_EDGE_OFF,
    RHYTHM_EDGE_ON,
    RHYTHM_KICK_FLOOR,
    RHYTHM_TONE_MS,
    RHYTHM_TONE_NEUTRAL,
    RHYTHM_RELEASE_MS,
} from './constants'
import { log } from './log'
import { emptyFxRecord, type MusicDrive } from './musicFx'

// Минимальное подмножество типов из docs/yandex-rhythm.d.ts.
type RhythmFrame = {
    playing: boolean
    energy: number
    kickPulse: number
    brightness: number
    pulse: number
    bands: { low: number; bass: number; high: number }
}

type RhythmApi = {
    version: string
    on(event: 'frame', fn: (frame: RhythmFrame) => void): () => void
    on(event: 'stop', fn: () => void): () => void
}

declare global {
    interface Window {
        YandexRhythm?: RhythmApi
    }
}

const READY_EVENT = 'yandex-rhythm:ready'
const PROBE_ID = 'c2a-yandex-rhythm-probe'
// Все переменные, которые Rhythm пишет в инлайн-стиль <html>.
const RHYTHM_VARS = ['energy', 'low', 'mid', 'high', 'sub', 'bass', 'brightness', 'pulse', 'kick', 'beat-phase', 'bpm']
// Стиль-заявка. Rhythm сканирует стили страницы на «--yr-» и начинает писать
// переменные на <html> до 30 раз в секунду.
//
// Производительность. Обычная CSS-переменная наследуется, поэтому каждое её
// изменение на <html> пересчитывает стили всего DOM Яндекс Музыки — отсюда
// сильная просадка FPS. @property с inherits: false делает переменные
// ненаследуемыми: изменение затрагивает только сам <html>, а фон читает
// значения именно оттуда. Чужие темы, которые читают --yr-* у вложенных
// элементов, на время открытого полноэкранного плеера получат значения по
// умолчанию — фон снимает заявку при закрытии плеера.
//
// Сама заявка — правило, которое никогда не срабатывает (:root:not(:root)):
// оно нужно только как текст «--yr-» для сканера и не вызывает пересчётов.
const PROBE_CSS =
    RHYTHM_VARS.map(name => `@property --yr-${name}{syntax:'*';inherits:false}`).join('') + ':root:not(:root){--c2a-yr:var(--yr-energy,0)}'

// DOM-события ударов. Сами события доходят во все изолированные миры (DOM общий),
// а их detail между мирами не нужен — фону достаточно факта удара.
const HIT_EVENTS = {
    kick: 'yandex-rhythm:kick',
    beat: 'yandex-rhythm:beat',
    snare: 'yandex-rhythm:snare',
    hihat: 'yandex-rhythm:hihat',
    onset: 'yandex-rhythm:onset',
} as const
type HitName = keyof typeof HIT_EVENTS

// Сырые уровни 0..1 от Rhythm.
type RhythmLevels = {
    bass: number
    energy: number
    high: number
    kick: number
    brightness: number
}

// Rhythm сам подстраивает усиление под громкость трека, поэтому басы и энергия
// почти всё время держатся у 0.8–1. Реагировать на сам уровень бессмысленно —
// фон был бы постоянно «на максимуме». Берём отклонение от среднего за
// последние секунды: фон откликается на удары баса и нарастания, а не на то,
// что трек просто громкий.

// Источники с непрерывным уровнем: их «удар» — подъём уровня через порог.
const EDGE_SOURCES = ['bass', 'energy', 'tone'] as const
// Источники-события: их уровень — затухающая огибающая после удара.
const ENVELOPE_SOURCES = ['snare', 'hihat', 'onset', 'beat'] as const

function finite01(value: unknown): number {
    return typeof value === 'number' && Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0
}

function isRhythmApi(value: unknown): value is RhythmApi {
    return typeof value === 'object' && value !== null && typeof (value as RhythmApi).on === 'function'
}

export class RhythmLink {
    private api: RhythmApi | null = null
    private unsubscribe: Array<() => void> = []
    private enabled = false
    private probe: HTMLStyleElement | null = null
    private cssPollElapsed = Infinity
    private cssSeen = false
    // Последние сырые значения (из frame или из CSS-переменных).
    private target: RhythmLevels = { bass: 0, energy: 0, high: 0, kick: 0, brightness: 0 }
    // Сглаженные значения, продвигаются в advance() по dt кадра фона.
    private readonly current: RhythmLevels = { bass: 0, energy: 0, high: 0, kick: 0, brightness: 0 }
    // Медленные средние басов и энергии — «обычный» уровень трека.
    private avgBass = 0
    private avgEnergy = 0
    private tone = 0
    private hits: Record<HitName, number> = { kick: 0, beat: 0, snare: 0, hihat: 0, onset: 0 }
    // Все удары с момента включения связи — для консольной отладки (c2a.rhythm()).
    private readonly totalHits: Record<HitName, number> = { kick: 0, beat: 0, snare: 0, hihat: 0, onset: 0 }
    private readonly hitListeners: Record<HitName, () => void> = {
        kick: () => this.hit('kick'),
        beat: () => this.hit('beat'),
        snare: () => this.hit('snare'),
        hihat: () => this.hit('hihat'),
        onset: () => this.hit('onset'),
    }

    private hit(name: HitName): void {
        this.hits[name]++
        this.totalHits[name]++
    }

    // Снимок состояния связи для консольной отладки.
    debugState(): Record<string, unknown> {
        const root = document.documentElement.style
        const vars: Record<string, string> = {}
        for (const name of RHYTHM_VARS) vars[`--yr-${name}`] = root.getPropertyValue(`--yr-${name}`) || '—'
        return {
            enabled: this.enabled,
            source: this.api ? `прямой API ${this.api.version}` : this.enabled ? 'CSS-переменные --yr-*' : 'выключена',
            probe: this.probe?.isConnected ?? false,
            cssSeen: this.cssSeen,
            vars,
            target: { ...this.target },
            smoothed: { ...this.current },
            avgBass: +this.avgBass.toFixed(3),
            avgEnergy: +this.avgEnergy.toFixed(3),
            tone: +this.tone.toFixed(3),
            totalHits: { ...this.totalHits },
            out: { level: { ...this.out.level }, hits: { ...this.out.hits } },
        }
    }
    // Взведён ли порог «удара» непрерывного источника (гистерезис).
    private readonly armed: Record<(typeof EDGE_SOURCES)[number], boolean> = { bass: true, energy: true, tone: true }
    private readonly out: MusicDrive = { level: emptyFxRecord(), hits: emptyFxRecord() }

    // Включает или выключает связь. Вызывается каждый кадр, поэтому дёшево
    // и идемпотентно. Выключенная связь убирает заявку, и Rhythm перестаёт
    // писать переменные (если они не нужны кому-то ещё).
    setEnabled(enabled: boolean): void {
        if (enabled === this.enabled) return
        this.enabled = enabled
        if (enabled) {
            window.addEventListener(READY_EVENT, this.onReady)
            for (const name of Object.keys(HIT_EVENTS) as HitName[]) window.addEventListener(HIT_EVENTS[name], this.hitListeners[name])
            const api = this.findApi()
            if (api) this.connect(api)
            else {
                this.insertProbe()
                log('rhythm: прямой API недоступен (аддоны в разных мирах) — читаем CSS-переменные --yr-* с <html>')
            }
        } else {
            window.removeEventListener(READY_EVENT, this.onReady)
            for (const name of Object.keys(HIT_EVENTS) as HitName[]) window.removeEventListener(HIT_EVENTS[name], this.hitListeners[name])
            this.hits = { kick: 0, beat: 0, snare: 0, hihat: 0, onset: 0 }
            this.disconnect()
            this.removeProbe()
            this.resetTarget()
        }
    }

    private findApi(): RhythmApi | null {
        try {
            return isRhythmApi(window.YandexRhythm) ? window.YandexRhythm : null
        } catch {
            return null
        }
    }

    private onReady = (event: Event): void => {
        let api: unknown = null
        try {
            api = (event as CustomEvent<unknown>).detail
        } catch {
            // detail из чужого мира может быть недоступен
        }
        const found = isRhythmApi(api) ? api : this.findApi()
        if (found) this.connect(found)
        // Rhythm перезапустился в другом мире: заявка на месте, переменные
        // снова пойдут после его сканирования стилей.
    }

    private connect(api: RhythmApi): void {
        if (api === this.api) return
        this.disconnect()
        try {
            this.api = api
            this.unsubscribe.push(
                api.on('frame', frame => {
                    const bands = frame.bands
                    this.target.bass = finite01(bands?.low ?? bands?.bass)
                    this.target.energy = finite01(frame.energy)
                    this.target.high = finite01(bands?.high)
                    // kickPulse — затухающий импульс найденного удара бочки,
                    // pulse — импульс сетки битов. На треках без явной бочки
                    // фон всё равно «качается» в такт, но слабее.
                    this.target.kick = Math.max(finite01(frame.kickPulse), 0.5 * finite01(frame.pulse))
                    this.target.brightness = finite01(frame.brightness)
                    if (!frame.playing) this.resetTarget()
                }),
                api.on('stop', () => this.resetTarget()),
            )
            this.removeProbe()
            log(`rhythm: подключён прямой API Yandex Rhythm ${api.version}`)
        } catch (err) {
            log('rhythm: не удалось подписаться на Yandex Rhythm, читаем CSS-переменные', err)
            this.disconnect()
            this.insertProbe()
        }
    }

    private disconnect(): void {
        for (const off of this.unsubscribe) {
            try {
                off()
            } catch {
                // старый объект API мог уже умереть — подписка снята вместе с ним
            }
        }
        this.unsubscribe = []
        this.api = null
    }

    private insertProbe(): void {
        if (this.probe?.isConnected) return
        const existing = document.getElementById(PROBE_ID)
        if (existing instanceof HTMLStyleElement) {
            this.probe = existing
            return
        }
        const style = document.createElement('style')
        style.id = PROBE_ID
        style.textContent = PROBE_CSS
        ;(document.head ?? document.documentElement).appendChild(style)
        this.probe = style
        this.cssSeen = false
    }

    private removeProbe(): void {
        this.probe?.remove()
        this.probe = null
    }

    // Читает --yr-* с <html>. Rhythm обновляет их не чаще 30 раз в секунду,
    // поэтому опрашиваем с тем же шагом; между опросами работает сглаживание.
    private pollCss(dt: number): void {
        this.cssPollElapsed += dt
        if (this.cssPollElapsed < RHYTHM_CSS_POLL_MS) return
        this.cssPollElapsed = 0
        const root = document.documentElement
        // Только инлайн-стиль <html>: Rhythm пишет переменные через
        // style.setProperty. getComputedStyle здесь нельзя — он заставлял бы
        // браузер пересчитывать стили всей страницы посреди кадра.
        const style = root.style
        const num = (name: string): number => finite01(parseFloat(style.getPropertyValue(name)))
        const energy = num('--yr-energy')
        const low = num('--yr-low')
        const high = num('--yr-high')
        const kick = num('--yr-kick')
        const pulse = num('--yr-pulse')
        const brightness = num('--yr-brightness')
        if (!this.cssSeen && energy + low + high + kick + pulse > 0) {
            this.cssSeen = true
            log('rhythm: CSS-переменные Yandex Rhythm пошли, фон реагирует на музыку')
        }
        this.target.energy = energy
        this.target.bass = low
        this.target.high = high
        this.target.kick = Math.max(kick, 0.5 * pulse)
        this.target.brightness = brightness
    }

    private resetTarget(): void {
        this.target = { bass: 0, energy: 0, high: 0, kick: 0, brightness: 0 }
    }

    // Подтягивает сглаженные значения к последним данным: быстро вверх
    // (атака), медленнее вниз (затухание) — так удары читаются чётко,
    // а между ними фон не дёргается.
    advance(dt: number): MusicDrive {
        if (this.enabled && !this.api) {
            // Rhythm мог появиться в нашем мире позже — подхватываем прямой API.
            const api = this.findApi()
            if (api) this.connect(api)
            else {
                this.insertProbe()
                this.pollCss(dt)
            }
        }
        const up = 1 - Math.exp(-dt / RHYTHM_ATTACK_MS)
        const down = 1 - Math.exp(-dt / RHYTHM_RELEASE_MS)
        for (const key of ['bass', 'energy', 'high', 'kick'] as const) {
            const from = this.current[key]
            const to = this.target[key]
            this.current[key] = from + (to - from) * (to > from ? up : down)
        }
        const c = this.current
        const avg = 1 - Math.exp(-dt / RHYTHM_AVERAGE_MS)
        this.avgBass += (c.bass - this.avgBass) * avg
        this.avgEnergy += (c.energy - this.avgEnergy) * avg
        const level = this.out.level
        const hits = this.out.hits
        level.bass = Math.min(1, Math.max(0, (c.bass - this.avgBass) * RHYTHM_BASS_GAIN))
        level.energy = Math.min(1, Math.max(-1, (c.energy - this.avgEnergy) * RHYTHM_ENERGY_GAIN))
        // --yr-kick в покое держится около 0.02 (шаг квантования Rhythm) — убираем этот пол.
        level.kick = Math.max(0, (c.kick - RHYTHM_KICK_FLOOR) / (1 - RHYTHM_KICK_FLOOR))
        // Тембр меняет цвета медленно. В тишине и на паузе тянется к нейтрали,
        // чтобы фон не обесцвечивался, когда звука нет.
        const toneTarget = c.energy > 0.05 ? (this.target.brightness - RHYTHM_TONE_NEUTRAL) * 2 : 0
        this.tone += (Math.min(1, Math.max(-1, toneTarget)) - this.tone) * (1 - Math.exp(-dt / RHYTHM_TONE_MS))
        level.tone = this.tone
        for (const src of EDGE_SOURCES) {
            hits[src] = 0
            if (this.armed[src] && level[src] > RHYTHM_EDGE_ON) {
                this.armed[src] = false
                hits[src] = 1
            } else if (level[src] < RHYTHM_EDGE_OFF) this.armed[src] = true
        }
        hits.kick = this.hits.kick
        const decay = Math.exp(-dt / RHYTHM_EVENT_ENV_MS)
        for (const src of ENVELOPE_SOURCES) {
            hits[src] = this.hits[src]
            level[src] = hits[src] > 0 ? 1 : level[src] * decay
        }
        for (const name of Object.keys(this.hits) as HitName[]) this.hits[name] = 0
        return this.out
    }

    destroy(): void {
        this.setEnabled(false)
    }
}

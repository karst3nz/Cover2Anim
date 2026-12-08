import { player } from '@pulsesync/addon-sdk'
import type { PlayerSnapshot } from '@pulsesync/addon-sdk'

import { log } from './log'

// Акцентные цвета текущего трека из Яндекс Музыки: accent, waveText, miniPlayer, average.
export type TrackUpdate = {
    id: string
    colors: [string, string, string, string]
}

type TrackLike = PlayerSnapshot['track']

// Валидирует hex-цвет из track.derivedColors.
// Принимает '#RGB' / '#RRGGBB' (регистр любой). Возвращает нормализованный '#rrggbb' либо null.
export function normalizeHexColor(raw: unknown): string | null {
    if (typeof raw !== 'string') return null
    const value = raw.trim()
    if (!value.startsWith('#')) return null
    let hex = value.slice(1)
    if (hex.length === 3) {
        hex = hex
            .split('')
            .map(ch => ch + ch)
            .join('')
    }
    if (hex.length !== 6 || !/^[0-9a-fA-F]{6}$/.test(hex)) return null
    return `#${hex.toLowerCase()}`
}

// Извлекает из метаданных трека валидный update. Если id или любой из 4 цветов
// отсутствует/невалиден — возвращает null (цвета могут прийти позже самого трека).
export function parseTrackUpdate(track: TrackLike): TrackUpdate | null {
    if (!track) return null
    const id = track.id != null ? String(track.id) : ''
    if (!id) return null

    const dc = track.derivedColors
    if (!dc || typeof dc !== 'object') return null

    const accent = normalizeHexColor(dc.accent)
    const waveText = normalizeHexColor(dc.waveText)
    const miniPlayer = normalizeHexColor(dc.miniPlayer)
    const average = normalizeHexColor(dc.average)
    if (!accent || !waveText || !miniPlayer || !average) return null

    return { id, colors: [accent, waveText, miniPlayer, average] }
}

// Следит за текущим треком через player API SDK и сообщает о его акцентных цветах.
// Заменяет прежний опрос локального эндпоинта 127.0.0.1:2007/get_track:
// снимок плеера приходит от WebHost по подписке, без сетевых запросов.
export class TrackColorsWatcher {
    private readonly onUpdate: (update: TrackUpdate) => void
    private unsubscribe: (() => void) | null = null
    private lastKey: string | null = null

    constructor(onUpdate: (update: TrackUpdate) => void) {
        this.onUpdate = onUpdate
    }

    start(): void {
        if (this.unsubscribe) return
        log('TrackColorsWatcher.start: подписка на снимки плеера')
        this.unsubscribe = player.onChange(snapshot => this.handle(snapshot.track))
        player
            .getSnapshot()
            .then(snapshot => {
                if (this.unsubscribe) this.handle(snapshot.track)
            })
            .catch(err => log('TrackColorsWatcher.start: снимок плеера пока недоступен', err))
    }

    stop(): void {
        this.unsubscribe?.()
        this.unsubscribe = null
        this.lastKey = null
    }

    private handle(track: TrackLike): void {
        const update = parseTrackUpdate(track)
        if (!update) return
        // Снимок плеера меняется часто (прогресс, громкость) — передаём дальше
        // только реально новые трек/цвета.
        const key = `${update.id}|${update.colors.join(',')}`
        if (key === this.lastKey) return
        this.lastKey = key
        log(`TrackColorsWatcher: трек "${update.id}", цвета:`, update.colors)
        this.onUpdate(update)
    }
}

import {
    BLOB_SPEED_MAX,
    BLOB_SPEED_MIN,
    EMPTY_FILTER_FALLBACK,
    PALETTE_BLEND_SPEED_MAX,
    PALETTE_BLEND_SPEED_MIN,
    PALETTE_FADE_MS_MAX,
    PALETTE_FADE_MS_MIN,
    PALETTE_SOURCE_COVER,
    PALETTE_SOURCE_DERIVED,
    PALETTE_SOURCE_MIXED,
    MAX_FPS_MAX,
    MAX_FPS_MIN,
    SILK_AREA_MIX_MAX,
    SILK_AREA_MIX_MIN,
    SILK_BRIGHTNESS_MAX,
    SILK_BRIGHTNESS_MIN,
    SILK_FLOW_MAX,
    SILK_FLOW_MIN,
    SILK_FOLDS_MAX,
    SILK_FOLDS_MIN,
    SILK_GLOSS_MAX,
    SILK_GLOSS_MIN,
    SILK_MIN_LIGHTNESS_MAX,
    SILK_MIN_LIGHTNESS_MIN,
    SILK_SATURATION_MAX,
    SILK_SATURATION_MIN,
    SILK_SCALE_MAX,
    SILK_SCALE_MIN,
    type PaletteSource,
} from './constants'
import { log } from './log'
import { POST_STAGES } from './shaders'
import { settings, type Cover2AnimSettings } from './settings'

// Провалидированные настройки, с которыми работает CanvasBackground.
export type AddonRuntimeSettings = {
    enabled: boolean
    showFps: boolean
    enableLogging: boolean
    filter: string
    paletteFadeMs: number
    blobSpeed: number
    paletteBlendSpeed: number
    paletteSource: PaletteSource
    maxFps: number
    perfPreset: PerfPreset
    // Разрешение ткани по пресету производительности (auto — полное или
    // половинное по FPS). maxFps выше уже с учётом лимита пресета.
    silkResolution: SilkResolution
    silkFlow: number
    silkFolds: number
    silkSaturation: number
    silkBrightness: number
    silkScale: number
    silkGloss: number
    silkDominance: number
    silkShadowLift: number
}

const PALETTE_SOURCES: readonly PaletteSource[] = [PALETTE_SOURCE_COVER, PALETTE_SOURCE_DERIVED, PALETTE_SOURCE_MIXED]

// Что можно задать в дополнительном CSS-фильтре. Размывающие функции (blur,
// drop-shadow) сюда не входят: размытие стёрло бы складки ткани.
const FILTER_FUNCTIONS = ['saturate', 'contrast', 'brightness', 'hue-rotate', 'invert', 'grayscale', 'sepia', 'opacity']
const FILTER_STRIPPED = /(?:blur|drop-shadow)\s*\([^()]*\)/gi
const FILTER_ITEM = /^([a-z-]+)\([^()]*\)$/i
const FILTER_SYNTAX = /^([a-z-]+\([^()]*\)\s*)+$/i

// Оставляет в пользовательском CSS-фильтре только разрешённые функции.
// blur() и drop-shadow() вырезаются молча, неизвестные функции — с записью в лог.
function sanitizeFilter(raw: unknown): string {
    const value = typeof raw === 'string' ? raw.trim() : ''
    if (!value || value.toLowerCase() === 'none') return EMPTY_FILTER_FALLBACK
    const withoutBlur = value.replace(FILTER_STRIPPED, ' ').trim()
    if (!withoutBlur) return EMPTY_FILTER_FALLBACK
    if (!FILTER_SYNTAX.test(withoutBlur)) {
        log(`sanitizeFilter: значение "${value}" не прошло проверку синтаксиса CSS-фильтра, фильтр не применяется`)
        return EMPTY_FILTER_FALLBACK
    }
    const parts = withoutBlur.match(/[a-z-]+\([^()]*\)/gi) ?? []
    const kept = parts.filter(part => {
        const fn = FILTER_ITEM.exec(part)?.[1].toLowerCase() ?? ''
        if (FILTER_FUNCTIONS.includes(fn)) return true
        log(`sanitizeFilter: функция "${fn}" не поддерживается и пропущена`)
        return false
    })
    return kept.join(' ')
}

// Фильтр холста, разделённый на две части. Ведущие saturate/contrast/brightness
// — аффинные преобразования цвета; они применяются в шейдере матрицами почти
// бесплатно. CSS-фильтр на полноэкранном холсте — лишний проход композитора на
// каждом кадре, поэтому в CSS остаётся только то, что идёт после первой другой
// функции (порядок функций в CSS важен) или не поместилось в шаги шейдера.
export type CompiledFilter = {
    // POST_STAGES шагов подряд: цвет' = clamp(M · цвет + offset). Матрицы 3×3 по
    // столбцам (как ждёт uniformMatrix3fv), лишние шаги — тождественные.
    matrices: Float32Array
    offsets: Float32Array
    // Остаток для CSS-свойства filter ('' — без CSS-фильтра).
    css: string
}

type FilterStage = { m: number[][]; o: number[] }

// Может ли шаг вывести цвет за [0..1]. Если нет, ограничение после него ничего
// не меняет, и следующую функцию можно объединить с ним в одну матрицу.
function staysInRange({ m, o }: FilterStage): boolean {
    return m.every((row, i) => {
        const min = o[i] + row.reduce((sum, v) => sum + Math.min(0, v), 0)
        const max = o[i] + row.reduce((sum, v) => sum + Math.max(0, v), 0)
        return min >= -1e-6 && max <= 1 + 1e-6
    })
}

function filterArg(raw: string): number {
    const value = raw.trim()
    const n = parseFloat(value)
    if (!Number.isFinite(n)) return 1
    return Math.max(0, value.endsWith('%') ? n / 100 : n)
}

// Матрица CSS-функции по спецификации Filter Effects (строки — каналы результата).
function filterRows(fn: string, v: number): { rows: number[][]; offset: number } | null {
    switch (fn) {
        case 'brightness':
            return {
                rows: [
                    [v, 0, 0],
                    [0, v, 0],
                    [0, 0, v],
                ],
                offset: 0,
            }
        case 'contrast':
            return {
                rows: [
                    [v, 0, 0],
                    [0, v, 0],
                    [0, 0, v],
                ],
                offset: 0.5 - 0.5 * v,
            }
        case 'saturate':
            return {
                rows: [
                    [0.213 + 0.787 * v, 0.715 - 0.715 * v, 0.072 - 0.072 * v],
                    [0.213 - 0.213 * v, 0.715 + 0.285 * v, 0.072 - 0.072 * v],
                    [0.213 - 0.213 * v, 0.715 - 0.715 * v, 0.072 + 0.928 * v],
                ],
                offset: 0,
            }
        default:
            return null
    }
}

export function compileFilter(filter: string): CompiledFilter {
    const stages: FilterStage[] = []
    const parts = filter.match(/[a-z-]+\([^()]*\)/gi) ?? []
    let i = 0
    for (; i < parts.length; i++) {
        const match = /^([a-z-]+)\(([^()]*)\)$/i.exec(parts[i])
        const op = match ? filterRows(match[1].toLowerCase(), filterArg(match[2])) : null
        if (!op) break
        const a = op.rows
        const last = stages.at(-1)
        if (last && staysInRange(last)) {
            // Новая функция применяется после уже собранных: A·(M·x + o) + a.
            const { m, o } = last
            last.m = a.map(row => [0, 1, 2].map(c => row[0] * m[0][c] + row[1] * m[1][c] + row[2] * m[2][c]))
            last.o = a.map(row => row[0] * o[0] + row[1] * o[1] + row[2] * o[2] + op.offset)
        } else if (stages.length < POST_STAGES) {
            stages.push({ m: a, o: [op.offset, op.offset, op.offset] })
        } else break
    }
    const matrices = new Float32Array(9 * POST_STAGES)
    const offsets = new Float32Array(3 * POST_STAGES)
    for (let s = 0; s < POST_STAGES; s++) {
        const stage = stages[s]
        for (let col = 0; col < 3; col++)
            for (let row = 0; row < 3; row++) matrices[s * 9 + col * 3 + row] = stage ? stage.m[row][col] : +(row === col)
        if (stage) offsets.set(stage.o, s * 3)
    }
    return { matrices, offsets, css: parts.slice(i).join(' ') }
}

export type PerfPreset = 'balanced' | 'quality' | 'saver' | 'minimal'
export type SilkResolution = 'auto' | 'full' | 'half' | 'quarter'

// Что задаёт каждый пресет производительности. fpsCap — верхний предел FPS
// (0 — без своего предела, действует «Ограничение FPS»).
const PERF_PRESETS: Record<PerfPreset, { resolution: SilkResolution; fpsCap: number }> = {
    balanced: { resolution: 'auto', fpsCap: 0 },
    quality: { resolution: 'full', fpsCap: 0 },
    saver: { resolution: 'half', fpsCap: 60 },
    minimal: { resolution: 'quarter', fpsCap: 30 },
}

function toPerfPreset(raw: unknown): PerfPreset {
    return typeof raw === 'string' && raw in PERF_PRESETS ? (raw as PerfPreset) : 'balanced'
}

// Ограничение FPS с учётом предела пресета (0 — без ограничения).
function cappedFps(userFps: number, cap: number): number {
    if (cap <= 0) return userFps
    return userFps <= 0 ? cap : Math.min(userFps, cap)
}

export function clampNumber(value: number, min: number, max: number): number {
    if (!Number.isFinite(value)) return min
    return Math.min(max, Math.max(min, value))
}

function toPaletteSource(raw: unknown): PaletteSource {
    return PALETTE_SOURCES.includes(raw as PaletteSource) ? (raw as PaletteSource) : PALETTE_SOURCE_COVER
}

// Приводит значения SDK-настроек к AddonRuntimeSettings: ограничивает диапазоны
// и проверяет CSS-фильтр. SDK уже гарантирует типы значений, но диапазоны
// и синтаксис фильтра проверяем сами.
export function toRuntimeSettings(raw: Cover2AnimSettings): AddonRuntimeSettings {
    return {
        enabled: raw.enabled,
        showFps: raw.showFps,
        enableLogging: raw.enableLogging,
        filter: sanitizeFilter(raw.filter),
        paletteFadeMs: clampNumber(raw.paletteFadeMs, PALETTE_FADE_MS_MIN, PALETTE_FADE_MS_MAX),
        paletteBlendSpeed: clampNumber(raw.paletteBlendSpeed, PALETTE_BLEND_SPEED_MIN, PALETTE_BLEND_SPEED_MAX),
        blobSpeed: clampNumber(raw.blobSpeed, BLOB_SPEED_MIN, BLOB_SPEED_MAX),
        paletteSource: toPaletteSource(raw.paletteSource),
        maxFps: cappedFps(Math.round(clampNumber(raw.maxFps, MAX_FPS_MIN, MAX_FPS_MAX)), PERF_PRESETS[toPerfPreset(raw.perfPreset)].fpsCap),
        perfPreset: toPerfPreset(raw.perfPreset),
        silkResolution: PERF_PRESETS[toPerfPreset(raw.perfPreset)].resolution,
        silkFlow: clampNumber(raw.silkFlow, SILK_FLOW_MIN, SILK_FLOW_MAX),
        silkFolds: clampNumber(raw.silkFolds, SILK_FOLDS_MIN, SILK_FOLDS_MAX),
        silkSaturation: clampNumber(raw.silkSaturation, SILK_SATURATION_MIN, SILK_SATURATION_MAX),
        silkBrightness: clampNumber(raw.silkBrightness, SILK_BRIGHTNESS_MIN, SILK_BRIGHTNESS_MAX),
        silkScale: clampNumber(raw.silkScale, SILK_SCALE_MIN, SILK_SCALE_MAX),
        silkGloss: clampNumber(raw.silkGloss, SILK_GLOSS_MIN, SILK_GLOSS_MAX),
        silkDominance: clampNumber(raw.silkDominance, SILK_AREA_MIX_MIN, SILK_AREA_MIX_MAX),
        silkShadowLift: clampNumber(raw.silkShadowLift, SILK_MIN_LIGHTNESS_MIN, SILK_MIN_LIGHTNESS_MAX),
    }
}

// Текущие настройки аддона из SDK. Вызывать только пока аддон активен.
export function readRuntimeSettings(): AddonRuntimeSettings {
    return toRuntimeSettings(settings.store)
}

export function describeRuntimeSettings(runtime: AddonRuntimeSettings): string {
    return (
        `enabled=${runtime.enabled}, showFps=${runtime.showFps}, filter=${runtime.filter}, ` +
        `paletteFadeMs=${runtime.paletteFadeMs}, paletteBlendSpeed=${runtime.paletteBlendSpeed}, blobSpeed=${runtime.blobSpeed}, ` +
        `paletteSource=${runtime.paletteSource}, maxFps=${runtime.maxFps}, perfPreset=${runtime.perfPreset} (${runtime.silkResolution}), ` +
        `silkFlow=${runtime.silkFlow}, silkFolds=${runtime.silkFolds}, silkSaturation=${runtime.silkSaturation}, silkBrightness=${runtime.silkBrightness}, ` +
        `silkScale=${runtime.silkScale}, silkGloss=${runtime.silkGloss}, silkDominance=${runtime.silkDominance}, ` +
        `silkShadowLift=${runtime.silkShadowLift}`
    )
}

// В самом конце модуля: значение вычисляется при загрузке и вызывает
// toRuntimeSettings, которому нужны все константы выше (FILTER_*, PERF_PRESETS).
export const DEFAULT_RUNTIME_SETTINGS: AddonRuntimeSettings = toRuntimeSettings(settings.defaults)

import {
    BG_LIGHTNESS_MAX,
    BG_LIGHTNESS_MIN,
    BLOB_COUNT_MIN_SETTING_MAX,
    BLOB_COUNT_MIN_SETTING_MIN,
    BLOB_FLOW_MAX,
    BLOB_FLOW_MIN,
    BLOB_HIGHLIGHT_MAX,
    BLOB_HIGHLIGHT_MIN,
    BLOB_SATURATION_MAX,
    BLOB_SATURATION_MIN,
    BLOB_SPEED_MAX,
    BLOB_SPEED_MIN,
    BLOB_WARP_MAX,
    BLOB_WARP_MIN,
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
    RENDER_SCALE_MAX,
    RENDER_SCALE_MIN,
    RENDER_MODE_BLOBS,
    RENDER_MODE_SILK,
    SILK_BRIGHTNESS_MAX,
    SILK_BRIGHTNESS_MIN,
    SILK_FLOW_MAX,
    SILK_FLOW_MIN,
    SILK_FOLDS_MAX,
    SILK_FOLDS_MIN,
    SILK_SATURATION_MAX,
    SILK_SATURATION_MIN,
    BLOB_BLUR_MAX,
    BLOB_BLUR_MIN,
    type PaletteSource,
    type RenderMode,
} from './constants'
import { log } from './log'
import { settings, type Cover2AnimSettings } from './settings'

// Провалидированные настройки, с которыми работает CanvasBackground.
export type AddonRuntimeSettings = {
    enabled: boolean
    showFps: boolean
    enableLogging: boolean
    filter: string
    paletteFadeMs: number
    blobCountMin: number
    blobSpeed: number
    bgLightness: number
    paletteBlendSpeed: number
    warp: number
    flow: number
    saturation: number
    highlight: number
    paletteSource: PaletteSource
    maxFps: number
    renderScale: number
    renderMode: RenderMode
    blobBlur: number
    silkFlow: number
    silkFolds: number
    silkSaturation: number
    silkBrightness: number
}

const PALETTE_SOURCES: readonly PaletteSource[] = [PALETTE_SOURCE_COVER, PALETTE_SOURCE_DERIVED, PALETTE_SOURCE_MIXED]
const RENDER_MODES: readonly RenderMode[] = [RENDER_MODE_BLOBS, RENDER_MODE_SILK]

// Что можно задать в дополнительном CSS-фильтре. Размывающие функции (blur,
// drop-shadow) сюда не входят: размытием «Кружков» управляет своя настройка,
// а «Шёлк» размывать нельзя.
const FILTER_FUNCTIONS = ['saturate', 'contrast', 'brightness', 'hue-rotate', 'invert', 'grayscale', 'sepia', 'opacity']
const FILTER_STRIPPED = /(?:blur|drop-shadow)\s*\([^()]*\)/gi
const FILTER_ITEM = /^([a-z-]+)\([^()]*\)$/i
const FILTER_SYNTAX = /^([a-z-]+\([^()]*\)\s*)+$/i

// Объявлено после FILTER_SYNTAX: значение вычисляется при загрузке модуля
// и вызывает sanitizeFilter, которому нужны константы выше.
export const DEFAULT_RUNTIME_SETTINGS: AddonRuntimeSettings = toRuntimeSettings(settings.defaults)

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

export function clampNumber(value: number, min: number, max: number): number {
    if (!Number.isFinite(value)) return min
    return Math.min(max, Math.max(min, value))
}

function toPaletteSource(raw: unknown): PaletteSource {
    return PALETTE_SOURCES.includes(raw as PaletteSource) ? (raw as PaletteSource) : PALETTE_SOURCE_COVER
}

function toRenderMode(raw: unknown): RenderMode {
    return RENDER_MODES.includes(raw as RenderMode) ? (raw as RenderMode) : RENDER_MODE_BLOBS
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
        blobCountMin: Math.round(clampNumber(raw.blobCountMin, BLOB_COUNT_MIN_SETTING_MIN, BLOB_COUNT_MIN_SETTING_MAX)),
        blobSpeed: clampNumber(raw.blobSpeed, BLOB_SPEED_MIN, BLOB_SPEED_MAX),
        bgLightness: clampNumber(raw.bgLightness, BG_LIGHTNESS_MIN, BG_LIGHTNESS_MAX),
        warp: clampNumber(raw.warp, BLOB_WARP_MIN, BLOB_WARP_MAX),
        flow: clampNumber(raw.flow, BLOB_FLOW_MIN, BLOB_FLOW_MAX),
        saturation: clampNumber(raw.saturation, BLOB_SATURATION_MIN, BLOB_SATURATION_MAX),
        highlight: clampNumber(raw.highlight, BLOB_HIGHLIGHT_MIN, BLOB_HIGHLIGHT_MAX),
        paletteSource: toPaletteSource(raw.paletteSource),
        maxFps: Math.round(clampNumber(raw.maxFps, MAX_FPS_MIN, MAX_FPS_MAX)),
        renderScale: clampNumber(raw.renderScale, RENDER_SCALE_MIN, RENDER_SCALE_MAX),
        renderMode: toRenderMode(raw.renderMode),
        blobBlur: clampNumber(raw.blobBlur, BLOB_BLUR_MIN, BLOB_BLUR_MAX),
        silkFlow: clampNumber(raw.silkFlow, SILK_FLOW_MIN, SILK_FLOW_MAX),
        silkFolds: clampNumber(raw.silkFolds, SILK_FOLDS_MIN, SILK_FOLDS_MAX),
        silkSaturation: clampNumber(raw.silkSaturation, SILK_SATURATION_MIN, SILK_SATURATION_MAX),
        silkBrightness: clampNumber(raw.silkBrightness, SILK_BRIGHTNESS_MIN, SILK_BRIGHTNESS_MAX),
    }
}

// Текущие настройки аддона из SDK. Вызывать только пока аддон активен.
export function readRuntimeSettings(): AddonRuntimeSettings {
    return toRuntimeSettings(settings.store)
}

export function describeRuntimeSettings(runtime: AddonRuntimeSettings): string {
    return (
        `enabled=${runtime.enabled}, showFps=${runtime.showFps}, filter=${runtime.filter}, ` +
        `paletteFadeMs=${runtime.paletteFadeMs}, paletteBlendSpeed=${runtime.paletteBlendSpeed}, ` +
        `blobCountMin=${runtime.blobCountMin}, blobSpeed=${runtime.blobSpeed}, bgLightness=${runtime.bgLightness}, ` +
        `warp=${runtime.warp}, flow=${runtime.flow}, saturation=${runtime.saturation}, highlight=${runtime.highlight}, ` +
        `paletteSource=${runtime.paletteSource}, maxFps=${runtime.maxFps}, renderScale=${runtime.renderScale}, ` +
        `renderMode=${runtime.renderMode}, blobBlur=${runtime.blobBlur}, silkFlow=${runtime.silkFlow}, ` +
        `silkFolds=${runtime.silkFolds}, silkSaturation=${runtime.silkSaturation}, silkBrightness=${runtime.silkBrightness}`
    )
}

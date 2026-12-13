import { BG_LIGHTNESS_DARK_FLOOR, FALLBACK_PALETTE, PALETTE_WAVE_SPREAD } from './constants'
import { log } from './log'

// Дополняет 4-цветную палитру от derivedColors до EXTRACTED_PALETTE_SIZE=6,
// повторяя первые два цвета. Так палитра блобов «дышит» равномерно и попадает
// в 6-цветный контракт extractColors().
export function expandDerivedPalette(colors: readonly [string, string, string, string]): string[] {
    const expanded = [colors[0], colors[1], colors[2], colors[3], colors[0], colors[1]]
    log('expandDerivedPalette: 4-цветная палитра расширена до 6 цветов', { исходная: colors, результат: expanded })
    return expanded
}

// HSL-блендинг двух hex-цветов 50/50. Используется для mixed-режима, где
// derived-цвета усредняются с топовыми цветами обложки в HSL-пространстве.
export function blendHslHalf(hexA: string, hexB: string): string {
    const a = hexToHsl(hexA)
    const b = hexToHsl(hexB)
    // Hue идёт по короткой дуге (если разница > 180° — берём +360 для a, чтобы не ходить через 0).
    let h = a.h
    const diff = b.h - a.h
    if (diff > 180) h += 360
    else if (diff < -180) h -= 360
    const mixedH = (h + b.h) / 2
    const normalizedH = ((mixedH % 360) + 360) % 360
    const mixedS = (a.s + b.s) / 2
    const mixedL = (a.l + b.l) / 2
    return hslToHex(normalizedH, mixedS, mixedL)
}

// Смешивает 4-цветную derived-палитру с 2 топовыми цветами обложки попарно
// (HSL-блендинг 50/50) и дополняет до 6 уникальных цветов повтором первых двух.
// Если topColors пуст (обложка ещё не пришла в mixed-режиме) — fallback на
// expandDerivedPalette.
export function mixDerivedWithCover(derived: readonly [string, string, string, string], topColors: readonly string[]): string[] {
    if (topColors.length < 2) {
        log('mixDerivedWithCover: топовые цвета обложки отсутствуют, fallback на expandDerivedPalette')
        return expandDerivedPalette(derived)
    }
    const [t0, t1] = topColors
    const mixed: string[] = [blendHslHalf(derived[0], t0), blendHslHalf(derived[1], t1), blendHslHalf(derived[2], t0), blendHslHalf(derived[3], t1)]
    const expanded = [mixed[0], mixed[1], mixed[2], mixed[3], mixed[0], mixed[1]]
    log('mixDerivedWithCover: 4 derived × 2 cover → 6 mixed (HSL 50/50)', { derived, top: topColors, mixed: expanded })
    return expanded
}

// ---------------------------------------------------------------------------
// Цветовые утилиты — единая реализация hex/rgb/hsl-конвертации.
// Используются и на уровне модуля (blendHslHalf/mixDerivedWithCover), и
// внутри CanvasBackground (блобы, переходы фона, извлечение палитры из
// обложки), чтобы не поддерживать две параллельные реализации одной и той же
// математики.
// ---------------------------------------------------------------------------

export function clamp01(value: number): number {
    return Math.max(0, Math.min(1, value))
}

export function lerp(a: number, b: number, t: number): number {
    return a + (b - a) * t
}

export function hexToRgb(hex: string): { r: number; g: number; b: number } {
    return {
        r: parseInt(hex.slice(1, 3), 16),
        g: parseInt(hex.slice(3, 5), 16),
        b: parseInt(hex.slice(5, 7), 16),
    }
}

// Нормализует hex-цвет к тройке float [0, 1] — формат, который ожидают
// WebGL-юниформы u_color/u_prevColor.
export function hexToRgbFloat(hex: string): [number, number, number] {
    const { r, g, b } = hexToRgb(hex)
    return [r / 255, g / 255, b / 255]
}

export function rgbToHex(r: number, g: number, b: number): string {
    return '#' + [r, g, b].map(v => v.toString(16).padStart(2, '0')).join('')
}

// Линейно интерполирует между двумя hex-цветами в RGB-пространстве.
export function blendHex(a: string, b: string, t: number): string {
    const ca = hexToRgb(a)
    const cb = hexToRgb(b)
    return rgbToHex(Math.round(lerp(ca.r, cb.r, t)), Math.round(lerp(ca.g, cb.g, t)), Math.round(lerp(ca.b, cb.b, t)))
}

export function rgbToHsl(r: number, g: number, b: number): { h: number; s: number; l: number } {
    const rn = r / 255
    const gn = g / 255
    const bn = b / 255
    const max = Math.max(rn, gn, bn)
    const min = Math.min(rn, gn, bn)
    const l = (max + min) / 2
    let h = 0
    let s = 0
    if (max !== min) {
        const d = max - min
        s = l > 0.5 ? d / (2 - max - min) : d / (max + min)
        switch (max) {
            case rn:
                h = (gn - bn) / d + (gn < bn ? 6 : 0)
                break
            case gn:
                h = (bn - rn) / d + 2
                break
            default:
                h = (rn - gn) / d + 4
        }
        h *= 60
    }
    return { h, s, l }
}

export function hexToHsl(hex: string): { h: number; s: number; l: number } {
    const { r, g, b } = hexToRgb(hex)
    return rgbToHsl(r, g, b)
}

// HSL → (r, g, b) в [0, 255]. h в градусах [0, 360), s/l в [0, 1].
export function hslToRgb(h: number, s: number, l: number): { r: number; g: number; b: number } {
    const c = (1 - Math.abs(2 * l - 1)) * s
    const x = c * (1 - Math.abs(((h / 60) % 2) - 1))
    const m = l - c / 2
    let r1 = 0
    let g1 = 0
    let b1 = 0
    if (h < 60) {
        r1 = c
        g1 = x
        b1 = 0
    } else if (h < 120) {
        r1 = x
        g1 = c
        b1 = 0
    } else if (h < 180) {
        r1 = 0
        g1 = c
        b1 = x
    } else if (h < 240) {
        r1 = 0
        g1 = x
        b1 = c
    } else if (h < 300) {
        r1 = x
        g1 = 0
        b1 = c
    } else {
        r1 = c
        g1 = 0
        b1 = x
    }
    return {
        r: Math.round((r1 + m) * 255),
        g: Math.round((g1 + m) * 255),
        b: Math.round((b1 + m) * 255),
    }
}

export function hslToHex(h: number, s: number, l: number): string {
    const { r, g, b } = hslToRgb(h, s, l)
    return rgbToHex(r, g, b)
}

// Вычисляет цвет bgDiv по топовому кластеру палитры обложки: сохраняет H и S,
// а L линейно интерполируется от BG_LIGHTNESS_DARK_FLOOR (для L=0 в обложке)
// к bgLightness (для L=1). При bgLightness=1 фон совпадает с доминантой; при
// bgLightness=0.9 — почти совпадает; floor не даёт провалиться в чёрный для
// очень тёмных обложек.
//
// ВАЖНО: у HSL знаменатель формулы S — (max+min) при L≈0 и (2-max-min) при
// L≈1 — стремится к нулю. Из-за этого для почти-чёрных или почти-белых
// пикселей (типичный тёмный фон обложки + JPEG-шум в 2-3 значения на канал)
// S и H вычисляются из чистого шума сжатия и могут давать S=15-20% и
// произвольный H. Пока цвет тёмный, этот шум не виден. Но именно этот
// почти-чёрный кластер чаще всего оказывается «доминирующим» (самый большой
// по площади — фон обложки), и когда мы поднимаем его L до bgLightness
// (~0.9), шумовой оттенок становится ярко видимым цветным кастом (часто
// зеленоватым/оливковым) вместо нейтрального серого. saturationConfidence
// гасит S тем сильнее, чем ближе L исходного цвета к 0 или к 1.
export function dominantBgFromPalette(palette: string[], bgLightness: number): string {
    const dominant = palette.length > 0 ? palette[0] : FALLBACK_PALETTE[0]
    const { h, s, l } = hexToHsl(dominant)

    // На L=0 или L=1 доверия к S нет вовсе (0), к L=0.12/0.88 — доверие полное (1).
    const NOISE_FLOOR_L = 0.12
    const saturationConfidence = Math.min(clamp01(l / NOISE_FLOOR_L), clamp01((1 - l) / NOISE_FLOOR_L))
    const reliableS = s * saturationConfidence

    const l2 = BG_LIGHTNESS_DARK_FLOOR + (bgLightness - BG_LIGHTNESS_DARK_FLOOR) * l
    const { r, g, b } = hslToRgb(h, reliableS, clamp01(l2))
    return rgbToHex(r, g, b)
}

// Возвращает сдвиг фазы бленда фона в координатах colorMix [0..1], чтобы
// кривая фона совпадала с одной из кривых блобов. У блобов:
//   colorOffset_i = (i / paletteLength) * PALETTE_WAVE_SPREAD,
//   rawT_i = clamp(blob.colorMix - colorOffset_i).
// Фон не имеет индекса i — берём медиану диапазона: (paletteLength-1)/(2*paletteLength) *
// PALETTE_WAVE_SPREAD. Для нечётной длины палитры это ровно середина волны; для чётной —
// смещён на половину шага к более «позднему» блобу. В обоих случаях фон стартует и
// финиширует вместе со всеми блобами (colorMix=0..1 — общая шкала).
export function computeBgColorOffset(paletteLength: number): number {
    if (paletteLength <= 0) return 0
    const denom = 2 * paletteLength
    return ((paletteLength - 1) / denom) * PALETTE_WAVE_SPREAD
}

// Поднимает тёмные цвета палитры «Шёлка» до minLightness, чтобы в тенях
// складок оставался рельеф. Оттенок и насыщенность сохраняются; почти чёрные
// (бесцветные) остаются нейтральными — тёмно-серыми. Раньше они брали оттенок
// другого цвета палитры, и чёрный фон обложки превращался на ткани в
// тёмно-синий или бордовый.
export function liftSilkPalette(colors: readonly string[], minLightness: number): string[] {
    const hsl = colors.map(hexToHsl)
    const chroma = (c: { s: number; l: number }): number => c.s * (1 - Math.abs(2 * c.l - 1))
    return hsl.map(c => {
        if (c.l >= minLightness) return hslToHex(c.h, c.s, c.l)
        return chroma(c) < 0.06 ? hslToHex(0, 0, minLightness) : hslToHex(c.h, c.s, minLightness)
    })
}

// sRGB [0..1] → OKLab. В OKLab смешивание двух цветов идёт без «грязи»:
// переход от красного к бирюзе не проваливается в серо-коричневый, как в RGB.
export function srgbToOklab(rgb: readonly [number, number, number]): [number, number, number] {
    const lin = rgb.map(v => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
    const l = Math.cbrt(0.4122214708 * lin[0] + 0.5363325363 * lin[1] + 0.0514459929 * lin[2])
    const m = Math.cbrt(0.2119034982 * lin[0] + 0.6806995451 * lin[1] + 0.1073969566 * lin[2])
    const s = Math.cbrt(0.0883024619 * lin[0] + 0.2817188376 * lin[1] + 0.6299787005 * lin[2])
    return [
        0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
        1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
        0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
    ]
}

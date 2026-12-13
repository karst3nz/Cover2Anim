import { hexToRgbFloat, liftSilkPalette, srgbToOklab } from './colors'
import { SILK_BLEND, SILK_MIN_SHARE, SILK_PALETTE_SIZE } from './constants'

// Палитра для шейдера «Шёлка»: цвета в OKLab и их позиции на градиенте.
export type SilkPalette = { lab: Float32Array; stops: Float32Array }

type Entry = { rgb: [number, number, number]; lab: [number, number, number]; weight: number }

// Вес «расстояния по оттенку» между соседями на градиенте относительно
// расстояния по яркости. Соседние цвета с разным оттенком дают грязный переход
// (красный → бирюза через серо-коричневый), с разной яркостью — нормальную складку.
const HUE_STEP_WEIGHT = 3

function permutations(n: number): number[][] {
    if (n === 1) return [[0]]
    const out: number[][] = []
    for (const p of permutations(n - 1)) for (let i = 0; i <= p.length; i++) out.push([...p.slice(0, i), n - 1, ...p.slice(i)])
    return out
}

const PERMUTATIONS = permutations(SILK_PALETTE_SIZE)

// Порядок цветов на градиенте с наименьшими скачками оттенка между соседями:
// близкие оттенки идут подряд, контрастный акцент уходит к краю, а не
// встаёт посреди основных цветов. Перебор всех 720 перестановок — дёшево.
function orderForGradient(entries: readonly Entry[]): Entry[] {
    let best = PERMUTATIONS[0]
    let bestCost = Number.POSITIVE_INFINITY
    for (const p of PERMUTATIONS) {
        // Из двух зеркальных порядков берём тот, что идёт от тёмного к светлому.
        if (entries[p[0]].lab[0] > entries[p[p.length - 1]].lab[0]) continue
        let cost = 0
        for (let i = 0; i < p.length - 1; i++) {
            const a = entries[p[i]].lab
            const b = entries[p[i + 1]].lab
            cost += Math.hypot(a[1] - b[1], a[2] - b[2]) * HUE_STEP_WEIGHT + Math.abs(a[0] - b[0])
        }
        if (cost < bestCost) {
            bestCost = cost
            best = p
        }
    }
    return best.map(i => entries[i])
}

// Доля цвета на ткани: areaMix — по площади на обложке, остальное — поровну.
// При areaMix = 1 цвет занимает на ткани ту же долю, что и на обложке:
// 50% синего на обложке — 50% синей ткани.
function silkShares(weights: readonly number[], count: number, areaMix: number): number[] {
    const area = weights.length === count ? weights : Array.from({ length: count }, () => 1 / count)
    const total = area.reduce((sum, w) => sum + w, 0) || 1
    return area.map(w => areaMix * (w / total) + (1 - areaMix) / count)
}

export type SilkPaletteOptions = { areaMix: number; minLightness: number }

// colors — палитра (до SILK_PALETTE_SIZE цветов), weights — доли площади на
// обложке (пусто — поровну). Короткая палитра повторяется по кругу, доля цвета
// делится между повторами.
// Каждый цвет получает на градиенте полосу шириной в свою долю (не меньше
// SILK_MIN_SHARE, чтобы мелкий акцент не пропал совсем). Шейдер выравнивает
// распределение поля шума, поэтому полоса шириной w занимает ~w экрана.
// stops — пары (граница между цветами i и i+1, полуширина перехода).
// options.areaMix — доля «по площади» (настройка silkDominance),
// options.minLightness — нижняя яркость цветов (настройка silkShadowLift).
export function prepareSilkPalette(colors: readonly string[], weights: readonly number[], options: SilkPaletteOptions): SilkPalette {
    const lifted = liftSilkPalette(colors, options.minLightness)
    const shares = silkShares(weights, colors.length, options.areaMix)
    const repeats = (i: number): number => Math.ceil((SILK_PALETTE_SIZE - i) / lifted.length)
    const entries: Entry[] = Array.from({ length: SILK_PALETTE_SIZE }, (_, i) => {
        const src = i % lifted.length
        const rgb = hexToRgbFloat(lifted[src])
        return { rgb, lab: srgbToOklab(rgb), weight: shares[src] / repeats(src) }
    })

    const ordered = orderForGradient(entries)
    const widths = ordered.map(e => Math.max(SILK_MIN_SHARE, e.weight))
    const total = widths.reduce((sum, w) => sum + w, 0)
    const bands = widths.map(w => w / total)
    const stops = new Float32Array(SILK_PALETTE_SIZE * 2)
    let edge = 0
    for (let i = 0; i < SILK_PALETTE_SIZE - 1; i++) {
        edge += bands[i]
        stops[i * 2] = edge
        stops[i * 2 + 1] = Math.min(SILK_BLEND, 0.5 * Math.min(bands[i], bands[i + 1]))
    }
    stops[(SILK_PALETTE_SIZE - 1) * 2] = 1
    return { lab: new Float32Array(ordered.flatMap(e => e.lab)), stops }
}

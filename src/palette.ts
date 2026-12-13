import { rgbToHex, srgbToOklab } from './colors'
import { COVER_DEFAULT_SIZE_PX, FALLBACK_PALETTE } from './constants'
import { log } from './log'

// Палитра обложки: два главных цвета и их доли на ткани (сумма 1).
export type CoverPalette = {
    colors: string[]
    weights: number[]
}

function equalWeights(colors: readonly string[]): CoverPalette {
    return { colors: [...colors], weights: colors.map(() => 1 / colors.length) }
}

// ---------------------------------------------------------------------------
// Два главных цвета обложки
// ---------------------------------------------------------------------------
// 1. Обложка уменьшается до COVER_SAMPLE_SIDE по большей стороне: для цветов
//    этого хватает, а чтение пикселей полноразмерной обложки (до 3000 px)
//    занимало 30–300 мс и давало рывок кадра при смене трека.
// 2. Пиксели кластеризуются в OKLab — там расстояние ближе к тому, как глаз
//    различает цвета, чем в RGB. Жадная склейка идёт в одном и том же порядке
//    (без случайного перемешивания: одна обложка — всегда одна палитра), затем
//    несколько проходов k-means уточняют центры и доли.
// 3. Кластеры собираются в семейства: оттенки одного цвета (красная надпись
//    с тенями и бликами, чёрный фон с шумом JPEG) — один цвет, а не шесть
//    мелких. Цветные — по близости оттенка, нейтральные — по светлоте.
// 4. Оценка семейства: √доли × (база + насыщенность). Чёрный, белый и серый
//    участвуют наравне с цветными: если обложка в основном чёрная, чёрный —
//    один из двух цветов. Насыщенность даёт бонус, поэтому яркий акцент
//    побеждает большой серый фон, но не огромную цветную заливку.
// 5. Второй цвет — лучшая оценка среди заметно отличающихся от первого.
//    Если обложка одноцветная, второй — светлый или тёмный тон первого.

// Сторона уменьшенной копии обложки для подбора цветов (см. loadCover).
export const COVER_SAMPLE_SIDE = 96
// Порог склейки пикселей в один кластер (расстояние в OKLab).
const ACCENT_MERGE_DIST = 0.075
const ACCENT_KMEANS_PASSES = 3
// Шаг ячеек, в которые сводятся пиксели перед кластеризацией (OKLab).
const SAMPLE_BIN = 0.02
// Ниже этой насыщенности (chroma OKLab) цвет нейтральный: чёрный, серый, белый.
// Очень тёмные цвета тоже нейтральные: оттенок чёрного фона с лёгким
// красным отливом глаз не видит, и он не должен склеиваться с красным.
const NEUTRAL_CHROMA = 0.04
const NEUTRAL_DARK_L = 0.2
// Семейство цветного: оттенок ближе FAMILY_HUE_DEG и светлота ближе FAMILY_LIGHTNESS.
const FAMILY_HUE_DEG = 25
const FAMILY_LIGHTNESS = 0.35
// Семейство нейтрального: светлота ближе этого.
const FAMILY_NEUTRAL_LIGHTNESS = 0.14
// Семейства меньше этой доли обложки не рассматриваются (шум, мелкие детали).
// Яркому цвету хватает меньшей доли: на чёрно-белой обложке единственная
// красная надпись (1–2% площади) — заметный акцент.
const ACCENT_MIN_SHARE = 0.01
const ACCENT_MIN_SHARE_VIVID = 0.004
const ACCENT_VIVID_CHROMA = 0.1
// База оценки: насколько важна площадь сама по себе относительно насыщенности.
const ACCENT_BASE = 0.3
// Насколько второй цвет должен отличаться от первого (расстояние в OKLab).
const ACCENT_MIN_DISTANCE = 0.12
// Доля каждого цвета на ткани не меньше этой: оба цвета должны быть видны.
const ACCENT_MIN_WEIGHT = 0.3

type LabCluster = { L: number; a: number; b: number; n: number }

function smoothstep(e0: number, e1: number, x: number): number {
    const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)))
    return t * t * (3 - 2 * t)
}

function labDist(p: LabCluster, q: LabCluster): number {
    return Math.hypot(p.L - q.L, p.a - q.a, p.b - q.b)
}

function chromaOf(c: LabCluster): number {
    return Math.hypot(c.a, c.b)
}

function isNeutral(c: LabCluster): boolean {
    return chromaOf(c) < NEUTRAL_CHROMA || c.L < NEUTRAL_DARK_L
}

function hueOf(c: LabCluster): number {
    return (Math.atan2(c.b, c.a) * 180) / Math.PI
}

function hueGap(a: number, b: number): number {
    const d = Math.abs(a - b) % 360
    return d > 180 ? 360 - d : d
}

// Бонус за насыщенность растёт со светлотой: в тёмных тонах глаз её почти не
// видит, и тёмно-красная тень не должна обгонять чёрный фон.
function accentScore(c: LabCluster, share: number): number {
    const vivid = smoothstep(0.02, 0.14, chromaOf(c)) * smoothstep(0.18, 0.4, c.L)
    return Math.sqrt(share) * (ACCENT_BASE + vivid)
}

function oklabToHex(L: number, a: number, b: number): string {
    const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3
    const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3
    const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3
    const lin = [
        4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
        -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
        -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
    ]
    const [r, g, bl] = lin.map(v => {
        const c = Math.min(1, Math.max(0, v))
        return Math.round(255 * (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055))
    })
    return rgbToHex(r, g, bl)
}

// Пиксели уменьшенной обложки в OKLab. source — картинка или уже уменьшенный
// ImageBitmap (см. loadCover: уменьшение и декодирование вне главного потока).
function readSamples(source: CanvasImageSource, W: number, H: number): LabCluster[] | null {
    const scale = Math.min(1, COVER_SAMPLE_SIDE / Math.max(W, H))
    const w = Math.max(1, Math.round(W * scale))
    const h = Math.max(1, Math.round(H * scale))
    const canvas = document.createElement('canvas')
    canvas.width = w
    canvas.height = h
    const ctx = canvas.getContext('2d', { willReadFrequently: true })
    if (!ctx) return null
    ctx.imageSmoothingQuality = 'high'
    ctx.drawImage(source, 0, 0, w, h)
    const data = ctx.getImageData(0, 0, w, h).data
    // Почти одинаковые пиксели сводятся в одну взвешенную ячейку (шаг
    // SAMPLE_BIN в OKLab, мельче порога склейки): кластеризация идёт по сотням
    // ячеек, а не по тысячам пикселей.
    const bins = new Map<number, LabCluster>()
    for (let i = 0; i < data.length; i += 4) {
        if (data[i + 3] < 128) continue
        const [L, a, b] = srgbToOklab([data[i] / 255, data[i + 1] / 255, data[i + 2] / 255])
        const key = (Math.round(L / SAMPLE_BIN) * 64 + Math.round(a / SAMPLE_BIN) + 32) * 64 + Math.round(b / SAMPLE_BIN) + 32
        const bin = bins.get(key)
        if (bin) {
            bin.n += 1
            bin.L += (L - bin.L) / bin.n
            bin.a += (a - bin.a) / bin.n
            bin.b += (b - bin.b) / bin.n
        } else bins.set(key, { L, a, b, n: 1 })
    }
    return [...bins.values()]
}

function clusterLab(samples: readonly LabCluster[]): LabCluster[] {
    let clusters: LabCluster[] = []
    for (const s of samples) {
        let best = -1
        let bestDist = ACCENT_MERGE_DIST
        for (let i = 0; i < clusters.length; i++) {
            const d = labDist(clusters[i], s)
            if (d < bestDist) {
                bestDist = d
                best = i
            }
        }
        if (best === -1) clusters.push({ ...s })
        else {
            const c = clusters[best]
            const n = c.n + s.n
            const k = s.n / n
            c.L += (s.L - c.L) * k
            c.a += (s.a - c.a) * k
            c.b += (s.b - c.b) * k
            c.n = n
        }
    }
    for (let pass = 0; pass < ACCENT_KMEANS_PASSES; pass++) {
        const sums = clusters.map(() => ({ L: 0, a: 0, b: 0, n: 0 }))
        for (const s of samples) {
            let best = 0
            let bestDist = Number.POSITIVE_INFINITY
            for (let i = 0; i < clusters.length; i++) {
                const d = labDist(clusters[i], s)
                if (d < bestDist) {
                    bestDist = d
                    best = i
                }
            }
            const sum = sums[best]
            sum.L += s.L * s.n
            sum.a += s.a * s.n
            sum.b += s.b * s.n
            sum.n += s.n
        }
        clusters = sums.filter(s => s.n > 0).map(s => ({ L: s.L / s.n, a: s.a / s.n, b: s.b / s.n, n: s.n }))
    }
    return clusters
}

// Собирает кластеры в семейства (см. п. 3 выше). Принадлежность к семейству
// решается по его самому крупному кластеру, а цвет семейства — его самый
// заметный кластер (насыщенность × площадь): жёлтая полоса с бледными краями —
// жёлтая, а не бледно-жёлтая. Среднее оттенков было бы ещё грязнее.
function groupFamilies(clusters: readonly LabCluster[]): LabCluster[] {
    const sorted = [...clusters].sort((p, q) => q.n - p.n)
    const families: { lead: LabCluster; best: LabCluster; n: number }[] = []
    for (const c of sorted) {
        const neutral = isNeutral(c)
        const home = families.find(f => {
            if (neutral !== isNeutral(f.lead)) return false
            if (neutral) return Math.abs(f.lead.L - c.L) < FAMILY_NEUTRAL_LIGHTNESS
            return hueGap(hueOf(f.lead), hueOf(c)) < FAMILY_HUE_DEG && Math.abs(f.lead.L - c.L) < FAMILY_LIGHTNESS
        })
        if (!home) {
            families.push({ lead: c, best: c, n: c.n })
            continue
        }
        home.n += c.n
        if (accentScore(c, c.n) > accentScore(home.best, home.best.n)) home.best = c
    }
    return families.map(f => ({ ...f.best, n: f.n }))
}

// Подробности подбора для консольной команды c2a.cover().
export type AccentDebug = {
    size: string
    families: { hex: string; share: number; chroma: number; L: number; neutral: boolean; score: number }[]
    first: string
    second: string
    secondReason: string
}

export function extractAccentPalette(
    img: CanvasImageSource & { naturalWidth?: number; naturalHeight?: number; width?: number; height?: number },
    onDebug?: (info: AccentDebug) => void,
): CoverPalette {
    const W = img.naturalWidth || (typeof img.width === 'number' ? img.width : 0) || COVER_DEFAULT_SIZE_PX
    const H = img.naturalHeight || (typeof img.height === 'number' ? img.height : 0) || COVER_DEFAULT_SIZE_PX
    let samples: LabCluster[] | null
    try {
        samples = readSamples(img, W, H)
    } catch (err) {
        log('extractAccentPalette: не удалось прочитать пиксели обложки (вероятно, CORS), запасная палитра', err)
        return equalWeights(FALLBACK_PALETTE.slice(0, 2))
    }
    if (!samples || samples.length === 0) return equalWeights(FALLBACK_PALETTE.slice(0, 2))

    const total = samples.reduce((sum, s) => sum + s.n, 0)
    // Крупные ячейки — первыми: центры кластеров садятся на основные цвета.
    samples.sort((p, q) => q.n - p.n)
    const candidates = groupFamilies(clusterLab(samples))
        .map(c => ({ c, share: c.n / total }))
        .filter(x => x.share >= (chromaOf(x.c) >= ACCENT_VIVID_CHROMA ? ACCENT_MIN_SHARE_VIVID : ACCENT_MIN_SHARE))
        .map(x => ({ ...x, score: accentScore(x.c, x.share) }))
        .sort((p, q) => q.score - p.score)
    if (candidates.length === 0) return equalWeights(FALLBACK_PALETTE.slice(0, 2))

    const first = candidates[0]
    // Второй: хорошая оценка и заметное отличие; чем дальше от первого, тем
    // лучше, но больше ACCENT_MIN_DISTANCE × 2 отличие уже не добавляет.
    let second: (typeof candidates)[number] | null = null
    let secondScore = 0
    for (const cand of candidates.slice(1)) {
        const d = labDist(cand.c, first.c)
        if (d < ACCENT_MIN_DISTANCE) continue
        const s = cand.score * Math.min(1, d / (ACCENT_MIN_DISTANCE * 2))
        if (s > secondScore) {
            secondScore = s
            second = cand
        }
    }
    const firstHex = oklabToHex(first.c.L, first.c.a, first.c.b)
    let secondHex: string
    let shares: [number, number]
    let secondReason: string
    if (second) {
        secondReason = `лучшая оценка среди отличающихся от первого (расстояние ${labDist(second.c, first.c).toFixed(3)})`
        secondHex = oklabToHex(second.c.L, second.c.a, second.c.b)
        shares = [first.share, second.share]
    } else {
        // Одноцветная обложка: второй — тон первого (светлее тёмного, темнее светлого).
        const dL = first.c.L < 0.6 ? 0.22 : -0.22
        secondHex = oklabToHex(first.c.L + dL, first.c.a * 0.85, first.c.b * 0.85)
        shares = [first.share, first.share * 0.5]
        secondReason = 'одноцветная обложка — тон первого'
    }
    // Доли на ткани — по корню из площади, и не меньше ACCENT_MIN_WEIGHT у каждого.
    const root = shares.map(Math.sqrt)
    const w0 = Math.min(1 - ACCENT_MIN_WEIGHT, Math.max(ACCENT_MIN_WEIGHT, root[0] / (root[0] + root[1])))
    const result = { colors: [firstHex, secondHex], weights: [w0, 1 - w0] }
    onDebug?.({
        size: `${W}×${H}`,
        families: candidates.map(x => ({
            hex: oklabToHex(x.c.L, x.c.a, x.c.b),
            share: +x.share.toFixed(4),
            chroma: +chromaOf(x.c).toFixed(3),
            L: +x.c.L.toFixed(3),
            neutral: isNeutral(x.c),
            score: +x.score.toFixed(4),
        })),
        first: firstHex,
        second: secondHex,
        secondReason,
    })
    log('extractAccentPalette: два главных цвета обложки', {
        цвета: result.colors,
        доли: result.weights.map(w => w.toFixed(2)),
        площадь: shares.map(s => (s * 100).toFixed(1) + '%'),
        семейств: candidates.length,
    })
    return result
}

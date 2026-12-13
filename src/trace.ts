// ---------------------------------------------------------------------------
// Трассировка рендера (консольная команда c2a.trace())
// ---------------------------------------------------------------------------
// Пока идёт трассировка, фон записывает каждый кадр: интервал rAF, сколько
// тиков rAF пропущено ограничением FPS, время update/draw на CPU (отдельно
// проход полей и проход освещения), время на видеокарте (запрос на каждый
// кадр), разрешение, фокус окна и состояние реакции на музыку. Параллельно
// Long Animation Frames API (если есть) записывает долгие кадры главного
// потока с указанием, чей скрипт их держал, — так видно, тормозит ли сам фон
// или другой аддон/страница. В конце печатается сводка и худшие кадры.

export type TraceFrame = {
    n: number
    // Время кадра от начала трассировки, мс.
    t: number
    // Интервал от предыдущего вызова rAF (любого, в т.ч. пропущенного), мс.
    raf: number
    // Интервал от предыдущего отрисованного кадра, мс.
    dt: number
    // Тиков rAF, пропущенных ограничением FPS перед этим кадром.
    skipped: number
    upd: number
    field: number
    shade: number
    cpu: number
    // Время на видеокарте, мс (null — замер недоступен или ещё не пришёл).
    gpu: number | null
    res: string
    focused: boolean
    melt: number
    speed: number
    surge: number
    hits: string
    swirl: number
    ripples: number
    mix: number
}

type LongFrame = {
    t: number
    duration: number
    blocking: number
    styleLayout: number
    scripts: { duration: number; invoker: string; source: string; fn: string; forcedLayout: number }[]
}

type Mark = { t: number; text: string }

export type TraceReport = {
    seconds: number
    summary: Record<string, string | number>
    worst: TraceFrame[]
    longFrames: LongFrame[]
    marks: Mark[]
    frames: TraceFrame[]
}

function pct(values: number[], p: number): number {
    if (values.length === 0) return 0
    const sorted = [...values].sort((a, b) => a - b)
    return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))]
}

const r1 = (v: number): number => Math.round(v * 10) / 10
const r2 = (v: number): number => Math.round(v * 100) / 100

export class RenderTrace {
    readonly frames: TraceFrame[] = []
    private readonly rafIntervals: number[] = []
    private readonly longFrames: LongFrame[] = []
    private readonly marks: Mark[] = []
    private readonly start = performance.now()
    private lastRaf = 0
    private lastFrame = 0
    private skipped = 0
    private observer: PerformanceObserver | null = null

    constructor(private readonly durationMs: number) {
        try {
            this.observer = new PerformanceObserver(list => {
                for (const entry of list.getEntries() as unknown as LoafEntry[]) {
                    this.longFrames.push({
                        t: r1(entry.startTime - this.start),
                        duration: r1(entry.duration),
                        blocking: r1(entry.blockingDuration ?? 0),
                        styleLayout: r1(entry.styleAndLayoutStart ? entry.startTime + entry.duration - entry.styleAndLayoutStart : 0),
                        scripts: (entry.scripts ?? []).map(s => ({
                            duration: r1(s.duration),
                            invoker: String(s.invoker ?? ''),
                            source: String(s.sourceURL ?? '').slice(-80),
                            fn: String(s.sourceFunctionName ?? ''),
                            forcedLayout: r1(s.forcedStyleAndLayoutDuration ?? 0),
                        })),
                    })
                }
            })
            this.observer.observe({ type: 'long-animation-frame', buffered: false })
        } catch {
            this.observer = null
        }
    }

    get elapsed(): number {
        return performance.now() - this.start
    }

    get done(): boolean {
        return this.elapsed >= this.durationMs
    }

    get hasLongFrameApi(): boolean {
        return this.observer !== null
    }

    rafTick(time: number): void {
        if (this.lastRaf !== 0) this.rafIntervals.push(time - this.lastRaf)
        this.lastRaf = time
    }

    skip(): void {
        this.skipped++
    }

    mark(text: string): void {
        this.marks.push({ t: r1(this.elapsed), text })
    }

    // Записывает отрисованный кадр; запись возвращается, чтобы позже
    // дописать в неё время на видеокарте.
    frame(time: number, data: Omit<TraceFrame, 'n' | 't' | 'raf' | 'dt' | 'skipped'>): TraceFrame {
        const rec: TraceFrame = {
            n: this.frames.length,
            t: r1(time - this.start),
            raf: r1(this.rafIntervals.length > 0 ? this.rafIntervals[this.rafIntervals.length - 1] : 0),
            dt: r1(this.lastFrame !== 0 ? time - this.lastFrame : 0),
            skipped: this.skipped,
            ...data,
        }
        this.lastFrame = time
        this.skipped = 0
        this.frames.push(rec)
        return rec
    }

    finish(extra: Record<string, string | number>): TraceReport {
        this.observer?.disconnect()
        const f = this.frames
        const seconds = this.elapsed / 1000
        const dts = f.slice(1).map(x => x.dt)
        const cpu = f.map(x => x.cpu)
        const gpu = f.map(x => x.gpu).filter((x): x is number => x !== null)
        const medianDt = pct(dts, 0.5)
        const hitches = dts.filter(d => d > medianDt * 1.5).length
        const summary: Record<string, string | number> = {
            'длительность, с': r2(seconds),
            кадров: f.length,
            'FPS средний': r1(f.length / seconds),
            'вызовов rAF/с': r1((this.rafIntervals.length + 1) / seconds),
            'интервал кадра p50, мс': r1(medianDt),
            'интервал p95, мс': r1(pct(dts, 0.95)),
            'интервал p99, мс': r1(pct(dts, 0.99)),
            'интервал max, мс': r1(Math.max(0, ...dts)),
            'рывков (интервал > 1.5× медианы)': hitches,
            'CPU update+draw p50, мс': r2(pct(cpu, 0.5)),
            'CPU p95, мс': r2(pct(cpu, 0.95)),
            'CPU max, мс': r2(Math.max(0, ...cpu)),
            'CPU проход полей p50, мс': r2(
                pct(
                    f.map(x => x.field),
                    0.5,
                ),
            ),
            'CPU проход освещения p50, мс': r2(
                pct(
                    f.map(x => x.shade),
                    0.5,
                ),
            ),
            'GPU p50, мс': gpu.length ? r2(pct(gpu, 0.5)) : 'нет замера',
            'GPU p95, мс': gpu.length ? r2(pct(gpu, 0.95)) : 'нет замера',
            'GPU max, мс': gpu.length ? r2(Math.max(...gpu)) : 'нет замера',
            'долгих кадров главного потока (LoAF)': this.observer ? this.longFrames.length : 'API нет',
            ...extra,
        }
        const worst = [...f].sort((a, b) => b.dt - a.dt).slice(0, 10)
        const longFrames = [...this.longFrames].sort((a, b) => b.duration - a.duration).slice(0, 15)
        return { seconds, summary, worst, longFrames, marks: this.marks, frames: f }
    }
}

// Тип записи Long Animation Frames API (ещё не во всех lib.dom.d.ts).
type LoafEntry = {
    startTime: number
    duration: number
    blockingDuration?: number
    styleAndLayoutStart?: number
    scripts?: {
        duration: number
        invoker?: string
        sourceURL?: string
        sourceFunctionName?: string
        forcedStyleAndLayoutDuration?: number
    }[]
}

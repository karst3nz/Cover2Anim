import { player } from '@pulsesync/addon-sdk'

import { expandDerivedPalette, lerp, mixDerivedWithCover } from './colors'
import {
    BLOB_PAUSE_SPEED,
    COVER_DEBOUNCE_MS,
    COVER_SELECTOR,
    FALLBACK_PALETTE,
    FPS_UPDATE_INTERVAL_MS,
    MODAL_SELECTOR,
    PALETTE_SOURCE_COVER,
    PALETTE_SOURCE_DERIVED,
    PALETTE_SOURCE_MIXED,
    POSTER_CONTENT_SELECTOR,
    SILK_PALETTE_SIZE,
    SILK_TIME_SCALE,
    RHYTHM_FLOW_DOWN,
    RHYTHM_FLOW_UP,
    RHYTHM_SILK_SPREAD_FOLD,
    RHYTHM_HAT_DECAY_MS,
    RHYTHM_HAT_FOLD,
    RHYTHM_KICK_SURGE,
    RHYTHM_ONSET_SHIFT,
    RHYTHM_RIPPLE_AMP,
    RHYTHM_RIPPLE_LIFE,
    RHYTHM_RIPPLE_SPEED,
    RHYTHM_SHIFT_MS,
    CENTER_SMOOTH_MS,
    AUTO_RES_COOLDOWN_MS,
    AUTO_RES_DOWN_RATIO,
    AUTO_RES_MIN_GAIN,
    AUTO_RES_UNLIMITED_TARGET,
    REFRESH_TARGET_RATIO,
    REFRESH_SAMPLES,
    RAF_PAUSE_MS,
    MAX_FRAME_DT_MS,
    FRAME_TOLERANCE_SHARE,
    AUTO_RES_UP_RATIO,
    AUTO_RES_UP_WINDOWS,
    AUTO_RES_WINDOW_MS,
    COVER_RECT_INTERVAL_MS,
    SWIRL_FADE_SHARE,
    RHYTHM_TONE_SAT,
    FX_BRIGHTNESS_GAIN,
    FX_FOLDS_GAIN,
    FX_GLOSS_GAIN,
    FX_HUE_GAIN,
    FX_TWIST_GAIN,
    INACTIVE_FPS_THRESHOLD,
    INACTIVE_WINDOW_MS,
    INACTIVE_GPU_BOUND_SHARE,
} from './constants'
import { COVER_SAMPLE_SIDE, extractAccentPalette, type AccentDebug, type CoverPalette } from './palette'
import { RenderTrace, type TraceFrame, type TraceReport } from './trace'
import { emptyFxRecord, FX_SOURCES, type FxLevelEffect, type MusicDrive } from './musicFx'
import { RhythmLink } from './rhythm'
import { prepareSilkPalette } from './silkPalette'
import { log } from './log'
import {
    clampNumber,
    compileFilter,
    DEFAULT_RUNTIME_SETTINGS,
    type AddonRuntimeSettings,
    type CompiledFilter,
    type SilkResolution,
} from './runtimeSettings'
import { FIELD_DOWNSCALE, SILK_FIELD_FRAG_SRC, SILK_FRAG_SRC, SILK_SHADE_FRAG_SRC, SILK_VERT_SRC } from './shaders'
import { TrackColorsWatcher, type TrackUpdate } from './trackColors'

// Имена юниформов шейдеров «Шёлка» (ключ — короткое имя, значение — имя в GLSL).
const SILK_UNIFORMS = {
    res: 'u_res',
    fieldRes: 'u_fieldRes',
    time: 'u_time',
    mix: 'u_mix',
    flow: 'u_flow',
    fold: 'u_fold',
    sat: 'u_sat',
    lum: 'u_lum',
    scale: 'u_scale',
    gloss: 'u_gloss',
    spread: 'u_spread',
    ripples: 'u_ripples',
    hat: 'u_hat',
    shift: 'u_shift',
    swirl: 'u_swirl',
    center: 'u_center',
    post: 'u_post',
    postOffset: 'u_postOffset',
    dir: 'u_dir',
    hue: 'u_hue',
    dither: 'u_dither',
    pal: 'u_pal',
    prev: 'u_prev',
    stops: 'u_stops',
    prevStops: 'u_prevStops',
} as const
type SilkUniforms = Record<keyof typeof SILK_UNIFORMS, WebGLUniformLocation | null>

// Длительность плавного перехода скорости анимации «по умолчанию», если вызывающий
// код (в т.ч. window.rescaleBlobSpeed()) не указал свою durationMs.
const DEFAULT_SPEED_TRANSITION_MS = 1000

// ---------------------------------------------------------------------------
// CanvasBackground
// ---------------------------------------------------------------------------

// Сколько волн снейра может идти одновременно (размер массива u_ripples в шейдере).
const RIPPLE_SLOTS = 3

export class CanvasBackground {
    private container: HTMLElement
    private readonly canvas: HTMLCanvasElement
    private readonly gl: WebGL2RenderingContext

    // WebGL-ресурсы «Шёлка» — полноэкранный треугольник; создаются в initGL(),
    // освобождаются в destroy().
    private silkProgram!: WebGLProgram
    private silkVao!: WebGLVertexArrayObject
    private silkBuffer!: WebGLBuffer
    // Локации юниформов основной программы и программы полей (двухпроходный
    // режим). null — юниформ в этой программе не используется; gl.uniform*
    // с null ничего не делает.
    private silkU!: SilkUniforms
    private fieldU: SilkUniforms | null = null
    // Двухпроходный режим: поля шума считаются в уменьшенную float-текстуру
    // (см. shaders.ts). null — однопроходный режим.
    private fieldProgram: WebGLProgram | null = null
    private fieldTexture: WebGLTexture | null = null
    private fieldFramebuffer: WebGLFramebuffer | null = null
    private fieldWidth = 0
    private fieldHeight = 0
    // Палитры шейдера: 6 цветов × RGB, от тёмного к светлому.
    private silkPal = new Float32Array(SILK_PALETTE_SIZE * 3)
    private silkPrev = new Float32Array(SILK_PALETTE_SIZE * 3)
    // Позиции цветов палитры на градиенте [0..1] (по доле площади на обложке).
    // Пары (граница полосы, полуширина перехода) — см. prepareSilkPalette.
    private silkStops = new Float32Array(SILK_PALETTE_SIZE * 2)
    private silkPrevStops = new Float32Array(SILK_PALETTE_SIZE * 2)
    private silkMix = 1
    // Палитры менялись с последней загрузки в GPU. Значения юниформов хранятся
    // в программе, поэтому 36 чисел палитр грузятся только при смене трека,
    // а не каждый кадр.
    private paletteDirty = true
    // Время ткани в секундах: копится с учётом скорости и паузы, поэтому
    // замедление на паузе не даёт рывка, в отличие от умножения общего времени.
    private silkTime = 0

    // Реакция на музыку: данные Yandex Rhythm, сглаженные по кадрам фона.
    private readonly rhythm = new RhythmLink()
    private readonly silentDrive: MusicDrive = { level: emptyFxRecord(), hits: emptyFxRecord() }
    // Данные Rhythm последнего кадра (для трассировки).
    private lastDrive: MusicDrive | null = null
    // Уровневые эффекты этого кадра: сумма уровень × сила всех источников,
    // направленных в эффект (см. advanceMusicFx).
    private readonly fxLevel: Record<FxLevelEffect, number> = {
        melt: 0,
        speed: 0,
        surge: 0,
        saturation: 0,
        brightness: 0,
        folds: 0,
        gloss: 0,
        hue: 0,
        twist: 0,
    }
    // Ударные эффекты.
    // Волна от обложки: возраст в секундах и сила (не больше RIPPLE_SLOTS волн).
    private ripples: { age: number; amp: number }[] = []
    // Дрожь складок: затухающая сила и случайная фаза последнего удара.
    private hat = 0
    private hatSeed = 0
    // Перетекание цветов: сдвиг по градиенту (сглаженный и целевой), по модулю 2.
    private colorShift = 0
    private colorShiftTarget = 0
    // Смена трека → водоворот: прогресс 0..1 (1 — не идёт). Палитра нового
    // трека ждёт пика закрутки в swirlPending и применяется на пике.
    private swirlT = 1
    private swirlPeakDone = true
    private swirlPending: { colors: string[]; weights: number[] } | null = null
    // Своя длительность перехода палитры (мс) для смены цветов на пике водоворота.
    private fadeOverrideMs: number | null = null
    // Центр эффектов — центр обложки на экране, в координатах буфера (0..1, y вверх).
    private centerX = 0.5
    private centerY = 0.5
    private centerTargetX = 0.5
    private centerTargetY = 0.5
    private coverRectElapsed = Infinity
    private coverRectPending = false
    private coverElement: HTMLImageElement | null = null
    // Фильтр из настроек: цветовая матрица для шейдера и остаток для CSS.
    private compiledFilter: CompiledFilter = compileFilter('')
    // Множители насыщенности и яркости от уровневых эффектов.
    private toneSat = 1
    private lumBoost = 1
    private readonly rippleUniform = new Float32Array(RIPPLE_SLOTS * 2)

    // Текущая скорость анимации (множитель времени ткани). Плавно меняется
    // через rescaleBlobSpeed(): на паузе замедляется, в настройках — по слайдеру.
    private currentSpeed = 0

    // Состояние плавного перехода currentSpeed → speedTransitionTo, запущенного
    // публичным rescaleBlobSpeed(). Прогрессируется каждый кадр в update().
    private speedTransitionActive = false
    private speedTransitionFrom = 0
    private speedTransitionTo = 0
    private speedTransitionElapsedMs = 0
    private speedTransitionDurationMs = 0

    // Отписка от снимков плеера (play/pause → скорость анимации).
    private unsubscribePlayer: (() => void) | null = null
    private wasPlaying: boolean | null = null
    private lastTime = 0
    // Время последнего отрисованного кадра — для ограничения FPS (settings.maxFps).
    private lastFrameTime = 0
    // Время прошлого вызова rAF (любого, в т.ч. пропущенного ограничением).
    private lastRafTime = 0
    // Интервал от прошлого вызова rAF: по нему ограничитель видит пропущенные vsync.
    private lastRafGap = 0
    // Оценка частоты монитора по быстрым интервалам rAF; 0 — ещё не оценена.
    // Нужна, чтобы цель авто-разрешения не была выше, чем монитор вообще
    // способен показать (иначе FPS всегда «ниже цели» и разрешение скачет).
    private refreshHz = 0
    private readonly rafIntervals = new Float32Array(REFRESH_SAMPLES)
    private rafIntervalCount = 0
    private rafIntervalPos = 0
    private refreshEstimateAt = 0
    // Текстовый узел счётчика FPS: запись в .data — мутация characterData,
    // а не childList, и MutationObserver плеера (main.tsx) на неё не реагирует.
    private fpsText: Text | null = null
    private rafId = 0
    private resizeObserver: ResizeObserver | null = null
    private coverObserver: MutationObserver | null = null
    // Последние физические (device-pixel) размеры канваса и последняя строка
    // CSS-фильтра — чтобы resize() не переустанавливал canvas.width/height и
    // filter, когда они на самом деле не изменились (см. resize()).
    private lastPhysWidth = -1
    private lastPhysHeight = -1
    private lastAppliedFilter: string | null = null

    private settings: AddonRuntimeSettings = { ...DEFAULT_RUNTIME_SETTINGS }
    // Палитра после гармонизации — то, что реально рисуется.
    private basePalette: string[] = []
    // Доли площади цветов палитры (для «Шёлка»); пусто — доли равные.
    private paletteWeights: number[] = []
    // Топ-2 цвета обложки (по убыванию веса кластера). Нужны для mixed-режима,
    // где 4 derived-цвета HSL-блендятся с 2 топовыми цветами обложки.
    private coverTopPalette: string[] = []
    private disabled = false
    // Живёт ли сейчас canvas в DOM полноэкранного плеера и крутится ли rAF-цикл.
    // false — фон откреплён (плеер свёрнут из fullscreen), но экземпляр, WebGL-контекст,
    // шейдер и палитра НЕ уничтожены — см. detach()/attach().
    private isAttached = false

    private fpsElement: HTMLDivElement | null = null
    private fpsFrames = 0
    private fpsLastSampleTime = 0
    // Замер времени кадра на видеокарте для счётчика FPS (если драйвер даёт
    // EXT_disjoint_timer_query_webgl2): запросы в полёте и сумма за интервал.
    private gpuTimer: { TIME_ELAPSED_EXT: number; GPU_DISJOINT_EXT: number } | null = null
    private gpuQueries: { q: WebGLQuery; rec: TraceFrame | null }[] = []
    private gpuSumMs = 0
    private gpuCount = 0
    // Сглаженное время кадра на видеокарте (мс), 0 — замеров ещё нет. Нужно
    // правилу неактивного окна: половинное разрешение помогает, только если
    // кадры режет видеокарта.
    private gpuRecentMs = 0
    // Диагностика для счётчика FPS: сколько раз в секунду срабатывает таймер.
    // Если таймеры идут часто, а кадров мало — кадры ограничивает показ
    // (браузер, драйвер), а не занятость процесса.
    private timerTicks = 0
    private timerRate = 0
    private timerProbe = 0
    private timerProbeStart = 0
    // Окно не активно, FPS низкий, но видеокарта почти не занята — половинное
    // разрешение не поможет (см. tickInactive).
    private inactiveNotGpu = false

    // Консольная отладка (см. debug.ts): трассировка, пауза, переопределения.
    private trace: RenderTrace | null = null
    private traceDone: ((report: TraceReport) => void) | null = null
    private traceRec: TraceFrame | null = null
    private lastFieldMs = 0
    private lastShadeMs = 0
    private debugPaused = false
    private debugRes: SilkResolution | null = null
    private debugCap: number | null = null

    // Режим «Авто» разрешения ткани (см. tickAutoResolution).
    private autoHalf = false
    private autoFrames = 0
    private autoWindowStart = 0
    private autoLowWindows = 0
    private autoGoodWindows = 0
    private autoUpWindows = AUTO_RES_UP_WINDOWS
    private autoCooldownUntil = 0
    // Проверка после переключения: помогло ли оно.
    private autoProbe: { fpsBefore: number; toHalf: boolean } | null = null
    // Неактивное окно (фокус в другом окне) с FPS ниже порога — половинное
    // разрешение до возвращения фокуса (см. tickInactive).
    private windowFocused = typeof document.hasFocus === 'function' ? document.hasFocus() : true
    private inactiveHalf = false
    private inactiveFrames = 0
    private inactiveWindowStart = 0

    private coverRequestId = 0
    private lastAppliedSrc: string | null = null
    private coverDebounceTimer: number | null = null
    private pendingCoverSrc: string | null = null
    // Палитра уже применялась: первая применяется мгновенно, следующие — с переходом.
    private hasPalette = false

    // Источник палитры: 'cover' (обложка) / 'derivedColors' (акцентные цвета трека из player API).
    // Если usingJsonPalette=true — applyCover/loadCover игнорируются,
    // TrackColorsWatcher применяет палитру от derivedColors при смене track.id.
    private usingJsonPalette = false
    private jsonPoller: TrackColorsWatcher | null = null
    private lastJsonTrackId: string | null = null

    // Источник, для которого сейчас реально запущены поллер/observer (см.
    // applyPaletteFromSource). Нужен, чтобы отличить настоящую смену режима
    // от повторного вызова requestPaletteRefresh() без смены источника —
    // иначе каждый такой вызов сбрасывал бы lastJsonTrackId
    // и палитра переприменялась бы по несколько раз на одну смену трека.
    private activePaletteSource: string | null = null

    // Последний узел poster-content, на который навешан coverObserver.
    // Позволяет делать observeCover() идемпотентным: повторный вызов с тем же
    // узлом ничего не пересоздаёт.
    private observedPosterRoot: Element | null = null

    constructor(container: HTMLElement, initialSettings?: Partial<AddonRuntimeSettings>) {
        this.container = container

        // --- WebGL2 canvas ---
        this.canvas = document.createElement('canvas')
        this.canvas.className = 'c2a-canvas-bg'
        // Инлайн-позиционирование: холст заполняет контейнер, даже если CSS
        // аддона не применился.
        Object.assign(this.canvas.style, {
            position: 'absolute',
            inset: '0',
            pointerEvents: 'none',
        } satisfies Partial<CSSStyleDeclaration>)
        // «Шёлк» непрозрачен в каждом пикселе, поэтому буфер без альфа-канала:
        // браузеру не нужно смешивать холст со страницей под ним при композитинге.
        const gl = this.canvas.getContext('webgl2', {
            alpha: false,
            antialias: false,
            depth: false,
            stencil: false,
        })
        if (!gl) {
            const isConnected = container.isConnected
            const rect = container.getBoundingClientRect()
            throw new Error(
                `cannot acquire webgl2 context (connected=${isConnected}, ` +
                    `rect=${rect.width}x${rect.height}, ` +
                    `owner=${container.ownerDocument === document ? 'document' : 'detached'})`,
            )
        }
        this.gl = gl
        try {
            const info = gl.getExtension('WEBGL_debug_renderer_info')
            log(`WebGL: ${info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER)}`)
        } catch {
            // только диагностика
        }

        if (initialSettings) {
            this.settings = { ...DEFAULT_RUNTIME_SETTINGS, ...initialSettings }
        }

        if (!this.settings.enabled) {
            this.disabled = true
            log('background disabled by setting')
            return
        }

        this.insertLayers()
        this.container.classList.add('canvas-mode')

        this.initGL()
        this.compiledFilter = compileFilter(this.settings.filter)
        this.applyCanvasFilter(this.compiledFilter.css)
        this.createFpsElement()
        this.resize()
        this.startAnimation()

        if (typeof ResizeObserver !== 'undefined') {
            this.resizeObserver = new ResizeObserver(() => this.resize())
            this.resizeObserver.observe(this.container)
        } else {
            window.addEventListener('resize', this.onWindowResize)
        }

        this.applyPalette(FALLBACK_PALETTE)

        this.applyPaletteFromSource()
        window.addEventListener('focus', this.onWindowFocus)
        window.addEventListener('blur', this.onWindowBlur)

        log('background attached to', container)
        this.currentSpeed = this.settings.blobSpeed
        this.subscribePlayer()

        this.isAttached = true
    }

    // Play/pause: на паузе ткань плавно замедляется до BLOB_PAUSE_SPEED,
    // при воспроизведении возвращаются к скорости из настроек.
    private subscribePlayer(): void {
        const onPlaying = (isPlaying: boolean): void => {
            if (isPlaying === this.wasPlaying) return
            this.wasPlaying = isPlaying
            this.rescaleBlobSpeed(isPlaying ? this.settings.blobSpeed : BLOB_PAUSE_SPEED)
        }
        this.unsubscribePlayer = player.onChange(snapshot => onPlaying(snapshot.isPlaying))
        player
            .getSnapshot()
            .then(snapshot => {
                if (this.unsubscribePlayer) onPlaying(snapshot.isPlaying)
            })
            .catch(err => log('subscribePlayer: снимок плеера пока недоступен', err))
    }

    // Последнее известное состояние воспроизведения (неизвестно — считаем, что играет).
    private isPlayerPlaying(): boolean {
        return this.wasPlaying !== false
    }

    // -------------------------------------------------------------------------
    // Инициализация WebGL2
    // -------------------------------------------------------------------------

    private initGL(): void {
        const gl = this.gl
        // Двухпроходный режим требует рендера во float32-текстуру и её
        // линейной фильтрации. В 16 битах ступеньки значений полей видны в
        // освещении складок, поэтому без float32 — однопроходный шейдер.
        const twoPass = gl.getExtension('EXT_color_buffer_float') !== null && gl.getExtension('OES_texture_float_linear') !== null
        if (twoPass) {
            this.silkProgram = this.linkProgram(SILK_VERT_SRC, SILK_SHADE_FRAG_SRC)
            this.fieldProgram = this.linkProgram(SILK_VERT_SRC, SILK_FIELD_FRAG_SRC)
            this.fieldU = this.uniformsOf(this.fieldProgram)
            this.fieldTexture = gl.createTexture()
            this.fieldFramebuffer = gl.createFramebuffer()
            gl.bindTexture(gl.TEXTURE_2D, this.fieldTexture)
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
            gl.bindTexture(gl.TEXTURE_2D, null)
            log(`initGL: двухпроходный режим (поля шума в текстуре 1/${FIELD_DOWNSCALE})`)
        } else {
            this.silkProgram = this.linkProgram(SILK_VERT_SRC, SILK_FRAG_SRC)
            log('initGL: float32-текстуры недоступны — однопроходный режим')
        }
        this.silkU = this.uniformsOf(this.silkProgram)
        this.gpuTimer = gl.getExtension('EXT_disjoint_timer_query_webgl2') as typeof this.gpuTimer

        // Один треугольник, перекрывающий весь экран (дешевле двух треугольников quad'а).
        // a_pos во всех программах привязан к локации 0 (см. linkProgram).
        const buf = gl.createBuffer()
        if (!buf) throw new Error('gl.createBuffer() returned null')
        this.silkBuffer = buf
        const vao = gl.createVertexArray()
        if (!vao) throw new Error('gl.createVertexArray() returned null')
        this.silkVao = vao

        gl.bindVertexArray(vao)
        gl.bindBuffer(gl.ARRAY_BUFFER, buf)
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW)
        gl.enableVertexAttribArray(0)
        gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0)
        gl.bindVertexArray(null)
        gl.bindBuffer(gl.ARRAY_BUFFER, null)
    }

    private uniformsOf(program: WebGLProgram): SilkUniforms {
        const gl = this.gl
        const result = {} as SilkUniforms
        for (const key of Object.keys(SILK_UNIFORMS) as (keyof typeof SILK_UNIFORMS)[]) {
            result[key] = gl.getUniformLocation(program, SILK_UNIFORMS[key])
        }
        return result
    }

    // Пересоздаёт текстуру полей под размер буфера рендера. Если видеокарта
    // всё же не может рисовать в неё, переходит в однопроходный режим.
    private resizeFieldTexture(physW: number, physH: number): void {
        if (!this.fieldProgram || !this.fieldTexture || !this.fieldFramebuffer) return
        const gl = this.gl
        this.fieldWidth = Math.max(1, Math.ceil(physW / FIELD_DOWNSCALE))
        this.fieldHeight = Math.max(1, Math.ceil(physH / FIELD_DOWNSCALE))
        gl.bindTexture(gl.TEXTURE_2D, this.fieldTexture)
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, this.fieldWidth, this.fieldHeight, 0, gl.RGBA, gl.FLOAT, null)
        gl.bindTexture(gl.TEXTURE_2D, null)
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.fieldFramebuffer)
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.fieldTexture, 0)
        const complete = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE
        gl.bindFramebuffer(gl.FRAMEBUFFER, null)
        if (complete) return
        log('resizeFieldTexture: framebuffer полей неполный — переходим в однопроходный режим')
        this.disposeFieldPass()
        gl.deleteProgram(this.silkProgram)
        this.silkProgram = this.linkProgram(SILK_VERT_SRC, SILK_FRAG_SRC)
        this.silkU = this.uniformsOf(this.silkProgram)
        this.paletteDirty = true
    }

    private disposeFieldPass(): void {
        const gl = this.gl
        if (this.fieldProgram) gl.deleteProgram(this.fieldProgram)
        if (this.fieldTexture) gl.deleteTexture(this.fieldTexture)
        if (this.fieldFramebuffer) gl.deleteFramebuffer(this.fieldFramebuffer)
        this.fieldProgram = null
        this.fieldTexture = null
        this.fieldFramebuffer = null
        this.fieldU = null
    }

    private linkProgram(vertSrc: string, fragSrc: string): WebGLProgram {
        const gl = this.gl
        const vert = this.compileShader(gl.VERTEX_SHADER, vertSrc)
        const frag = this.compileShader(gl.FRAGMENT_SHADER, fragSrc)
        const program = gl.createProgram()
        if (!program) throw new Error('gl.createProgram() returned null')
        gl.attachShader(program, vert)
        gl.attachShader(program, frag)
        // Общий VAO для всех программ: вершины всегда в локации 0.
        gl.bindAttribLocation(program, 0, 'a_pos')
        gl.linkProgram(program)
        gl.deleteShader(vert)
        gl.deleteShader(frag)
        if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
            const info = gl.getProgramInfoLog(program)
            gl.deleteProgram(program)
            throw new Error(`Shader link failed: ${info}`)
        }
        return program
    }

    // Вставляет холст в начало контейнера, под содержимое плеера.
    private insertLayers(): void {
        this.container.insertBefore(this.canvas, this.container.firstChild)
    }

    private compileShader(type: number, src: string): WebGLShader {
        const gl = this.gl
        const shader = gl.createShader(type)
        if (!shader) throw new Error('gl.createShader() returned null')
        gl.shaderSource(shader, src)
        gl.compileShader(shader)
        if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
            const info = gl.getShaderInfoLog(shader)
            gl.deleteShader(shader)
            throw new Error(`Shader compile failed (${type === gl.VERTEX_SHADER ? 'vert' : 'frag'}): ${info}`)
        }
        return shader
    }

    // -------------------------------------------------------------------------
    // Жизненный цикл
    // -------------------------------------------------------------------------

    destroy(): void {
        this.stopAnimation()

        if (this.coverDebounceTimer !== null) {
            window.clearTimeout(this.coverDebounceTimer)
            this.coverDebounceTimer = null
            log('cover debounce timer stopped')
        }
        this.jsonPoller?.stop()
        this.resizeObserver?.disconnect()
        this.coverObserver?.disconnect()
        window.removeEventListener('resize', this.onWindowResize)
        window.removeEventListener('focus', this.onWindowFocus)
        window.removeEventListener('blur', this.onWindowBlur)
        this.container.classList.remove('canvas-mode')
        this.unsubscribePlayer?.()
        this.unsubscribePlayer = null
        this.rhythm.destroy()

        // Освобождаем WebGL-ресурсы (одного удаления canvas недостаточно, чтобы освободить память GPU).
        if (!this.disabled) {
            const gl = this.gl
            gl.deleteProgram(this.silkProgram)
            this.disposeFieldPass()
            for (const { q } of this.gpuQueries) gl.deleteQuery(q)
            this.gpuQueries = []
            gl.deleteVertexArray(this.silkVao)
            gl.deleteBuffer(this.silkBuffer)
            // Явно теряем контекст — гарантирует очистку со стороны GPU.
            gl.getExtension('WEBGL_lose_context')?.loseContext()
        }

        this.canvas.remove()

        if (this.fpsElement) {
            this.fpsElement.remove()
            this.fpsElement = null
            this.fpsText = null
            log('fps element removed')
        }

        this.fpsFrames = 0
        this.fpsLastSampleTime = 0
        this.isAttached = false
    }

    // Прикреплён ли сейчас фон к живой модалке fullscreen-плеера (canvas в DOM,
    // rAF-цикл активен). Используется bootstrap'ом (ensureBackground/reconcileBackground),
    // чтобы решить: создавать ли новый экземпляр, переприкрепить существующий (attach())
    // или открепить его (detach()) — вместо разрушения/пересоздания WebGL-контекста
    // на каждое открытие/закрытие плеера.
    isCurrentlyAttached(): boolean {
        return this.isAttached
    }

    // Текущий DOM-узел модалки, к которому прикреплён фон (актуален только пока
    // isCurrentlyAttached() === true). Нужен bootstrap'у, чтобы отличить «модалка та
    // же самая» от «модалка пересоздана под тем же селектором» (тогда нужен reattach).
    currentContainer(): HTMLElement | null {
        return this.isAttached ? this.container : null
    }

    // Открепляет фон от DOM полноэкранного плеера БЕЗ уничтожения WebGL-контекста,
    // шейдера и палитры. Останавливает rAF-цикл (главная экономия ресурсов —
    // без него не тратится время ни на update(), ни на draw()), останавливает
    // JSON-поллер и cover-observer (не нужны, пока фон не виден), но оставляет
    // canvas/fpsElement в памяти (просто вынутыми из DOM), чтобы attach()
    // мог мгновенно вернуть их обратно без повторной инициализации WebGL2.
    detach(): void {
        if (this.disabled) return
        if (!this.isAttached) return

        this.stopAnimation()
        // Плеер закрыт: снимаем заявку на CSS-переменные Rhythm, чтобы он не
        // пересчитывал стили страницы впустую. Первый кадр после attach() включит её снова.
        this.rhythm.setEnabled(false)

        this.jsonPoller?.stop()
        this.coverObserver?.disconnect()
        this.coverObserver = null
        this.observedPosterRoot = null
        if (this.coverDebounceTimer !== null) {
            window.clearTimeout(this.coverDebounceTimer)
            this.coverDebounceTimer = null
        }

        this.resizeObserver?.disconnect()
        this.resizeObserver = null
        window.removeEventListener('resize', this.onWindowResize)

        this.container.classList.remove('canvas-mode')
        this.canvas.remove()
        this.fpsElement?.remove()

        // Форсируем реальный resize() при следующем attach() — физический размер
        // нового контейнера модалки может отличаться от прежнего.
        this.lastPhysWidth = -1
        this.lastPhysHeight = -1

        this.isAttached = false
        log('background detached (canvas kept in memory, animation paused)')
    }

    // Возвращает ранее откреплённый фон в DOM новой модалки fullscreen-плеера,
    // переиспользуя уже созданные canvas/WebGL-контекст/шейдер — без единого
    // gl.createProgram()/gl.createBuffer(). Возобновляет rAF-цикл
    // и перепривязывает поллер/observer палитры к новому DOM (старый poster-content
    // узел уничтожен вместе со старой модалкой).
    attach(container: HTMLElement): void {
        if (this.disabled) {
            this.container = container
            return
        }
        if (this.isAttached && this.container === container) return

        this.container = container

        this.insertLayers()
        this.container.classList.add('canvas-mode')

        if (this.fpsElement) {
            this.container.appendChild(this.fpsElement)
            this.fpsFrames = 0
            this.fpsLastSampleTime = 0
        }

        if (typeof ResizeObserver !== 'undefined') {
            this.resizeObserver = new ResizeObserver(() => this.resize())
            this.resizeObserver.observe(this.container)
        } else {
            window.addEventListener('resize', this.onWindowResize)
        }

        this.resize()
        this.startAnimation()

        // force=true: старый observedPosterRoot/поллер были привязаны к DOM прежней
        // модалки, который уже уничтожен — нужен полный, а не «ленивый», ресинк.
        this.applyPaletteFromSource(true)

        this.isAttached = true
        log('background reattached to', container)
    }

    requestPaletteRefresh(): void {
        this.applyPaletteFromSource()
    }

    // Запускает нужный режим получения палитры в зависимости от settings.paletteSource.
    // Вызывается из конструктора и из applySettings при смене источника.
    //   - cover:      подгрузить обложку + запустить observer src.
    //   - derivedColors: запустить JSON-поллер, observer обложки не нужен.
    //   - mixed:      запустить поллер + подгрузить обложку + observer (нужен для coverTopPalette).
    private applyPaletteFromSource(force: boolean = false): void {
        const source = String(this.settings.paletteSource)
        log(`applyPaletteFromSource: текущий источник палитры = "${source}" (force=${force})`)

        // requestPaletteRefresh() вызывается на КАЖДОЕ релевантное изменение DOM
        // (не только на смену трека — modal watcher реагирует на любые мутации
        // модалки/обложки), и при смене трека таких вызовов обычно 2-3 подряд.
        // Если источник палитры не менялся и это не принудительный пересчёт
        // (смена настройки paletteSource) — поллер и dedupe-состояние уже
        // корректны, полный сброс не нужен. Раньше он выполнялся безусловно,
        // из-за чего lastJsonTrackId сбрасывался на каждый
        // такой вызов, и один и тот же трек применялся заново несколько раз —
        // отсюда резкий «скачок» цвета вместо одного плавного перехода.
        if (!force && this.activePaletteSource === source) {
            log(`applyPaletteFromSource: источник "${source}" не менялся — пропускаем сброс поллера/observer'а`)
            if (source === PALETTE_SOURCE_COVER || source === PALETTE_SOURCE_MIXED) {
                // Обложка привязана к конкретному DOM-узлу poster-content, который
                // мог быть пересоздан (например, модалка переоткрылась) — на этот
                // случай освежаем привязку. observeCover() идемпотентен: если узел
                // не менялся, он не пересоздаёт MutationObserver.
                const current = this.findCover()
                if (current) this.applyCover(current, false)
                this.observeCover()
            }
            return
        }
        this.activePaletteSource = source

        // По умолчанию отключаем поллер — он будет включён только для не-cover режимов.
        this.jsonPoller?.stop()
        this.jsonPoller = null
        this.lastJsonTrackId = null
        // Отключаем предыдущий observer обложки (если был из другого режима) и
        // инвалидируем debounce/in-flight загрузку обложки, чтобы устаревший
        // результат не перезаписал палитру нового режима после переключения.
        this.coverObserver?.disconnect()
        this.coverObserver = null
        this.observedPosterRoot = null
        if (this.coverDebounceTimer !== null) {
            window.clearTimeout(this.coverDebounceTimer)
            this.coverDebounceTimer = null
        }
        this.pendingCoverSrc = null
        this.coverRequestId += 1

        // derivedColors — единственный режим, где обложка не участвует в палитре вовсе,
        // поэтому applyCover/loadCover должны полностью игнорироваться (guard в applyCover).
        this.usingJsonPalette = source === PALETTE_SOURCE_DERIVED
        if (source === PALETTE_SOURCE_DERIVED) {
            this.startJsonPoller()
            log('applyPaletteFromSource: режим "derivedColors" — observer обложки не активен')
            return
        }

        if (source === PALETTE_SOURCE_MIXED) {
            this.startJsonPoller()
            // mixed-режим нуждается в coverTopPalette — обложка подгружается параллельно.
            const initial = this.findCover()
            if (initial) this.applyCover(initial, force)
            this.observeCover()
            log('applyPaletteFromSource: режим "mixed" — поллер + observer обложки активны')
            return
        }

        // source === PALETTE_SOURCE_COVER (или дефолт)
        const initial = this.findCover()
        if (initial) this.applyCover(initial, force)
        this.observeCover()
        log('applyPaletteFromSource: режим "cover" — observer обложки активен')
    }

    // Создаёт и стартует TrackColorsWatcher с колбэком applyTrackUpdate.
    private startJsonPoller(): void {
        if (this.jsonPoller) {
            log('startJsonPoller: наблюдатель цветов трека уже запущен')
            return
        }
        this.jsonPoller = new TrackColorsWatcher(update => this.applyTrackUpdate(update))
        this.jsonPoller.start()
    }

    // Колбэк поллера: обновление трека → применяем derived-палитру.
    // В mixed-режиме — HSL-блендинг с топовыми цветами обложки.
    private applyTrackUpdate(update: TrackUpdate): void {
        const source = String(this.settings.paletteSource)
        if (source !== PALETTE_SOURCE_DERIVED && source !== PALETTE_SOURCE_MIXED) {
            log('applyTrackUpdate: источник палитры не derived/mixed, обновление игнорируется')
            return
        }
        if (update.id === this.lastJsonTrackId) {
            log(`applyTrackUpdate: track.id="${update.id}" не изменился, пропуск`)
            return
        }
        if (this.lastJsonTrackId !== null) this.startSwirl()
        this.lastJsonTrackId = update.id
        log(`applyTrackUpdate: новый track.id="${update.id}", применяем палитру (source=${source})`)
        const palette =
            source === PALETTE_SOURCE_MIXED ? mixDerivedWithCover(update.colors, this.coverTopPalette) : expandDerivedPalette(update.colors)
        this.basePalette = palette
        this.applyPalette(palette)
    }

    // -------------------------------------------------------------------------
    // Resize
    // -------------------------------------------------------------------------

    private onWindowResize = (): void => {
        this.resize()
    }

    private resize(): void {
        const gl = this.gl
        const width = this.container.clientWidth || window.innerWidth
        const height = this.container.clientHeight || window.innerHeight

        // Размер буфера рендера. Дробное растяжение маленького буфера даёт на
        // ткани ступеньки, поэтому буфер в родном разрешении экрана, а на
        // экранах ≥1.5× — ровно вдвое меньше, чтобы растяжение было целым.
        // Половинное разрешение делит ещё на 2 (в 4 раза меньше пикселей),
        // четвертное — на 4; растяжение остаётся целым.
        const dpr = window.devicePixelRatio || 1
        const scale = (dpr < 1.5 ? dpr : dpr / 2) * this.resolutionFactor
        const physW = Math.max(1, Math.round(width * scale))
        const physH = Math.max(1, Math.round(height * scale))

        // CSS-размеры (style.width/height) дешёвые и не влияют на WebGL-буфер —
        // обновляем их всегда, безусловно.
        this.canvas.style.width = width + 'px'
        this.canvas.style.height = height + 'px'

        // А вот canvas.width/height — дорогая операция: ЛЮБОЕ присвоение (даже
        // того же самого значения) немедленно очищает буфер отрисовки WebGL в
        // прозрачный. ResizeObserver во время перетаскивания угла окна может
        // сработать десятки раз с физически одинаковым (округлённым) размером —
        // раньше мы всё равно каждый раз чистили canvas и ждали следующего кадра
        // rAF, а браузер иногда успевал отрисовать этот пустой кадр — отсюда
        // мерцание. Теперь реально трогаем буфер только при настоящем изменении.
        if (physW !== this.lastPhysWidth || physH !== this.lastPhysHeight) {
            this.canvas.width = physW
            this.canvas.height = physH
            this.lastPhysWidth = physW
            this.lastPhysHeight = physH
            this.trace?.mark(`буфер ${physW}×${physH}`)

            this.resizeFieldTexture(physW, physH)

            // Сразу перерисовываем кадр синхронно, не дожидаясь следующего тика
            // requestAnimationFrame — иначе между очисткой буфера выше и следующим
            // draw() браузер может отрисовать полностью прозрачный канвас, что и
            // выглядит как мерцание при resize.
            if (!this.disabled) {
                this.draw()
            }
        }

        // Обновляем CSS-фильтр только если он реально изменился (см. applyCanvasFilter).
        this.applyCanvasFilter(this.compiledFilter.css)
        // Обложка могла сместиться вместе с раскладкой — перечитаем центр.
        this.coverRectElapsed = Infinity
    }

    // -------------------------------------------------------------------------
    // Цикл анимации
    // -------------------------------------------------------------------------

    private startAnimation(): void {
        if (this.rafId !== 0) return // цикл уже крутится — не плодим второй rAF-loop
        // lastTime обнуляем, чтобы первый dt после (пере)запуска не оказался огромным
        // (время, прошедшее, пока фон был откреплён/на паузе, не должно «прыгнуть» в анимацию).
        this.lastTime = 0
        this.lastFrameTime = 0
        this.lastRafTime = 0
        this.lastRafGap = 0
        // Оценка частоты — заново при каждом открытии плеера (окно могли
        // перенести на другой монитор).
        this.refreshHz = 0
        this.rafIntervalCount = 0
        this.rafIntervalPos = 0
        this.autoWindowStart = 0
        this.inactiveWindowStart = 0
        // Таймер диагностики: isAttached на этот момент может быть ещё false
        // (конструктор, attach) — включаем его с первого кадра.
        let probeChecked = false
        const loop = (time: number): void => {
            if (!probeChecked) {
                probeChecked = true
                this.updateTimerProbe()
            }
            this.rafId = requestAnimationFrame(loop)
            const trace = this.trace
            trace?.rafTick(time)
            this.trackRefresh(time)
            // Пауза из консоли (c2a.pause()); c2a.step() рисует кадры сам.
            if (this.debugPaused) {
                this.lastTime = 0
                return
            }
            // Ограничение FPS: rAF вызывается на частоте монитора, лишние тики
            // пропускаем без рендера. Допуск (до 1 мс, но не больше 6% интервала) —
            // чтобы на 60 Гц при лимите 60 не терять кадры из-за дрожания
            // таймстемпов rAF. Целая миллисекунда при высоких лимитах пропускала
            // бы каждый vsync: на 165 Гц при лимите 144 выходило 165 FPS.
            const maxFps = this.effectiveCap
            if (maxFps > 0 && this.lastFrameTime !== 0) {
                const minInterval = 1000 / maxFps
                const elapsed = time - this.lastFrameTime
                const tolerance = Math.min(1, minInterval * FRAME_TOLERANCE_SHARE)
                if (elapsed < minInterval - tolerance) {
                    trace?.skip()
                    return
                }
                // Привязываемся к сетке интервалов, чтобы не накапливать дрейф:
                // кадр, опоздавший из-за того, что vsync не совпал с интервалом,
                // отдаёт опоздание следующему. Но если браузер пропустил vsync
                // (интервал rAF больше полутора периодов монитора: неактивное
                // окно, нагрузка), отсчёт идёт от этого кадра. Иначе ограничитель
                // «догонял» бы сетку, и следующий кадр шёл бы через 1 vsync:
                // вместо одной заминки — две (22 мс, затем 11; 28, затем 5,6).
                // А если кадр прошёл только благодаря допуску (elapsed чуть
                // меньше интервала), остаток брать нельзя: elapsed % interval =
                // elapsed, и точка отсчёта не сдвинулась бы вовсе.
                const vsyncDropped = this.refreshHz > 0 && this.lastRafGap > (1000 / this.refreshHz) * 1.5
                this.lastFrameTime = elapsed >= minInterval && !vsyncDropped ? time - (elapsed % minInterval) : time
            } else {
                this.lastFrameTime = time
            }
            // Ограничение шага: после долгой паузы rAF ткань не должна «прыгать».
            const dt = this.lastTime === 0 ? 16 : Math.min(time - this.lastTime, MAX_FRAME_DT_MS)
            this.lastTime = time
            if (!trace) {
                this.update(dt)
                this.draw()
            } else {
                const t0 = performance.now()
                this.update(dt)
                const t1 = performance.now()
                this.traceRec = this.traceFrame(trace, time, t1 - t0)
                this.draw()
                const rec = this.traceRec
                rec.field = Math.round(this.lastFieldMs * 100) / 100
                rec.shade = Math.round(this.lastShadeMs * 100) / 100
                rec.cpu = Math.round((performance.now() - t0) * 100) / 100
                this.traceRec = null
            }
            this.tickFps(time)
            this.tickInactive(time)
            this.tickAutoResolution(time)
            if (trace?.done) this.finishTrace()
        }
        this.rafId = requestAnimationFrame(loop)
    }

    // Останавливает rAF-цикл, не трогая WebGL-ресурсы/палитру — используется
    // при detach(), чтобы не тратить CPU/GPU на рендер, пока полноэкранный
    // плеер закрыт. startAnimation() позже продолжит с того же состояния.
    private stopAnimation(): void {
        if (this.timerProbe !== 0) {
            window.clearInterval(this.timerProbe)
            this.timerProbe = 0
            this.timerRate = 0
        }
        if (this.rafId !== 0) {
            cancelAnimationFrame(this.rafId)
            this.rafId = 0
        }
    }

    // -------------------------------------------------------------------------
    // FPS-оверлей
    // -------------------------------------------------------------------------

    private createFpsElement(): void {
        const el = document.createElement('div')
        el.className = 'c2a-fps'
        const text = document.createTextNode('— FPS')
        el.appendChild(text)
        el.style.display = this.settings.showFps ? 'block' : 'none'
        this.container.appendChild(el)
        this.fpsElement = el
        this.fpsText = text
        this.fpsFrames = 0
        this.fpsLastSampleTime = 0
    }

    private tickFps(time: number): void {
        if (!this.fpsElement || !this.settings.showFps) return
        this.fpsFrames += 1
        if (this.fpsLastSampleTime === 0) {
            this.fpsLastSampleTime = time
            return
        }
        const elapsed = time - this.fpsLastSampleTime
        if (elapsed < FPS_UPDATE_INTERVAL_MS) return
        const fps = (this.fpsFrames * 1000) / elapsed
        // Разрешение ткани и время кадра на видеокарте: по ним видно, во что
        // упирается FPS — в видеокарту (GPU мс близко к интервалу кадра) или
        // в то, как часто браузер вообще даёт рисовать.
        const factor = this.resolutionFactor
        const res = this.inactiveHalf ? '½ (окно не активно)' : factor === 1 ? '1×' : factor === 0.5 ? '½' : '¼'
        // Время двух проходов фона на видеокарте. Композитинг окна сюда не входит.
        const gpu = this.gpuCount > 0 ? ` · GPU фона ${(this.gpuSumMs / this.gpuCount).toFixed(1)} мс` : ''
        // В неактивном окне — частота таймеров: по ней видно, кто режет кадры.
        const timers = !this.windowFocused && this.timerRate > 0 ? ` · таймеры ${Math.round(this.timerRate)}/с` : ''
        const why = !this.windowFocused && this.inactiveNotGpu ? ' · упор не в видеокарту' : ''
        const hz = this.refreshHz > 0 ? ` · ${Math.round(this.refreshHz)} Гц` : ''
        const line = `${Math.round(fps)} FPS${hz} · ${res}${gpu}${timers}${why}`
        if (this.fpsText && this.fpsText.data !== line) this.fpsText.data = line
        this.gpuSumMs = 0
        this.gpuCount = 0
        this.fpsFrames = 0
        this.fpsLastSampleTime = time
    }

    // Доля разрешения ткани: по пресету или, в режиме «Авто», по FPS и фокусу окна.
    private get resolutionFactor(): number {
        switch (this.debugRes ?? this.settings.silkResolution) {
            case 'quarter':
                return 0.25
            case 'half':
                return 0.5
            case 'auto':
                return this.autoHalf || this.inactiveHalf ? 0.5 : 1
            default:
                return 1
        }
    }

    private onWindowFocus = (): void => {
        this.windowFocused = true
        this.trace?.mark('окно получило фокус')
        this.inactiveNotGpu = false
        this.updateTimerProbe()
        if (!this.inactiveHalf) return
        this.inactiveHalf = false
        // Авто-режим начинает заново: замеры в фоне к активному окну не относятся.
        this.autoProbe = null
        this.autoWindowStart = 0
        this.autoLowWindows = this.autoGoodWindows = 0
        if (!this.disabled) this.resize()
        log('неактивное окно: фокус вернулся — разрешение снова по режиму «Авто»')
    }

    private onWindowBlur = (): void => {
        this.windowFocused = false
        this.trace?.mark('окно потеряло фокус')
        this.inactiveWindowStart = 0
        this.inactiveNotGpu = false
        this.updateTimerProbe()
    }

    // Счётчик таймеров для диагностики неактивного окна (только при видимом
    // счётчике FPS и окне не в фокусе: в активном окне он не нужен, а таймер
    // на 10 мс сам по себе будит процесс 100 раз в секунду).
    private updateTimerProbe(): void {
        const want = this.settings.showFps && this.isAttached && !this.windowFocused
        if (want && this.timerProbe === 0) {
            this.timerTicks = 0
            this.timerProbeStart = performance.now()
            this.timerProbe = window.setInterval(() => {
                this.timerTicks += 1
                const now = performance.now()
                const elapsed = now - this.timerProbeStart
                if (elapsed < 1000) return
                this.timerRate = (this.timerTicks * 1000) / elapsed
                this.timerTicks = 0
                this.timerProbeStart = now
            }, 10)
        } else if (!want && this.timerProbe !== 0) {
            window.clearInterval(this.timerProbe)
            this.timerProbe = 0
            this.timerRate = 0
        }
    }

    // Окно не в фокусе и FPS за секунду ниже порога — сразу половинное
    // разрешение, без проверки «помогло ли» (её делает обычный авто-режим).
    // Действует в режиме «Авто» (пресет «Баланс»).
    private tickInactive(time: number): void {
        if (this.windowFocused || this.inactiveHalf || this.settings.silkResolution !== 'auto') return
        if (this.inactiveWindowStart === 0) {
            this.inactiveWindowStart = time
            this.inactiveFrames = 0
            return
        }
        this.inactiveFrames += 1
        const elapsed = time - this.inactiveWindowStart
        if (elapsed < INACTIVE_WINDOW_MS) return
        const fps = (this.inactiveFrames * 1000) / elapsed
        this.inactiveWindowStart = time
        this.inactiveFrames = 0
        const cap = this.effectiveCap
        const threshold = cap > 0 && cap < 50 ? cap * AUTO_RES_DOWN_RATIO : INACTIVE_FPS_THRESHOLD
        if (fps >= threshold) return
        // Видеокарта занята малую долю кадра — кадры режет не она (например,
        // ограничение FPS фоновых приложений в драйвере), и половинное
        // разрешение ничего не даст, только сделает ткань мягче.
        if (this.gpuRecentMs > 0 && this.gpuRecentMs < INACTIVE_GPU_BOUND_SHARE * (1000 / fps)) {
            if (!this.inactiveNotGpu) {
                this.inactiveNotGpu = true
                log(
                    `неактивное окно: FPS ${fps.toFixed(0)}, но видеокарта занята ${this.gpuRecentMs.toFixed(1)} мс из ${(1000 / fps).toFixed(0)} — разрешение не снижаем, кадры ограничивает не фон`,
                )
            }
            return
        }
        this.inactiveNotGpu = false
        this.inactiveHalf = true
        this.autoProbe = null
        this.resize()
        log(`неактивное окно: FPS ${fps.toFixed(0)} < ${threshold.toFixed(0)} — половинное разрешение до возвращения фокуса`)
        this.trace?.mark(`неактивное окно: ½ (FPS ${fps.toFixed(0)})`)
    }

    // Ограничение FPS с учётом переопределения из консоли (c2a.cap).
    private get effectiveCap(): number {
        return this.debugCap ?? this.settings.maxFps
    }

    // Цель FPS для авто-разрешения: ограничение (или AUTO_RES_UNLIMITED_TARGET
    // без него), но не выше того, что монитор способен показать.
    private get autoTarget(): number {
        const cap = this.effectiveCap
        const base = cap > 0 ? cap : AUTO_RES_UNLIMITED_TARGET
        return this.refreshHz > 0 ? Math.min(base, this.refreshHz * REFRESH_TARGET_RATIO) : base
    }

    // Копит интервалы rAF, раз в секунду оценивает частоту монитора
    // и замечает долгие паузы rAF (свёрнутое окно, отладчик, перегрузка):
    // окна замеров FPS после паузы начинаются заново, иначе первый замер
    // покажет FPS около нуля и включит ½ без причины.
    private trackRefresh(time: number): void {
        const prev = this.lastRafTime
        this.lastRafTime = time
        this.lastRafGap = prev === 0 ? 0 : time - prev
        if (prev === 0) return
        const gap = this.lastRafGap
        if (gap > RAF_PAUSE_MS) {
            this.autoWindowStart = 0
            this.inactiveWindowStart = 0
            this.fpsLastSampleTime = 0
            this.autoProbe = null
            this.lastTime = 0
            this.lastFrameTime = 0
            return
        }
        if (gap <= 0 || gap > 100) return
        this.rafIntervals[this.rafIntervalPos] = gap
        this.rafIntervalPos = (this.rafIntervalPos + 1) % REFRESH_SAMPLES
        this.rafIntervalCount = Math.min(this.rafIntervalCount + 1, REFRESH_SAMPLES)
        if (this.rafIntervalCount < REFRESH_SAMPLES || time - this.refreshEstimateAt < 1000) return
        this.refreshEstimateAt = time
        // Быстрые интервалы (10-й перцентиль), а не медиана, и только рост
        // оценки: при перегруженной видеокарте rAF сам замедляется, и медиана
        // показала бы достигнутый FPS вместо частоты монитора — тогда цель
        // опустилась бы до него, и авто-разрешение не снижало бы качество.
        const sorted = Array.from(this.rafIntervals).sort((a, b) => a - b)
        const fast = sorted[Math.floor(REFRESH_SAMPLES * 0.1)]
        if (fast > 0) this.refreshHz = Math.max(this.refreshHz, 1000 / fast)
    }

    private setAutoHalf(half: boolean, reason: string): void {
        this.autoHalf = half
        this.autoLowWindows = this.autoGoodWindows = 0
        this.resize()
        log(`авто-разрешение: ${half ? 'половинное' : 'полное'} — ${reason}`)
        this.trace?.mark(`авто-разрешение: ${half ? '½' : '1×'} — ${reason}`)
    }

    // Режим «Авто»: раз в AUTO_RES_WINDOW_MS сравнивает FPS с целью (ограничение
    // FPS или AUTO_RES_UNLIMITED_TARGET) и переключает разрешение с гистерезисом.
    private tickAutoResolution(time: number): void {
        if (this.settings.silkResolution !== 'auto' || this.inactiveHalf) return
        if (this.autoWindowStart === 0) {
            this.autoWindowStart = time
            this.autoFrames = 0
            return
        }
        this.autoFrames += 1
        const elapsed = time - this.autoWindowStart
        if (elapsed < AUTO_RES_WINDOW_MS) return
        const fps = (this.autoFrames * 1000) / elapsed
        this.autoWindowStart = time
        this.autoFrames = 0
        const target = this.autoTarget

        const probe = this.autoProbe
        if (probe) {
            this.autoProbe = null
            if (probe.toHalf && fps < probe.fpsBefore * AUTO_RES_MIN_GAIN) {
                // Половинное не помогло: кадры режет не видеокарта.
                this.autoCooldownUntil = time + AUTO_RES_COOLDOWN_MS
                this.setAutoHalf(false, `половинное не подняло FPS (${probe.fpsBefore.toFixed(0)} → ${fps.toFixed(0)}), дело не в видеокарте`)
            } else if (!probe.toHalf && fps < target * AUTO_RES_DOWN_RATIO) {
                // В полном снова не хватает — назад, следующую попытку отложим.
                this.autoUpWindows = Math.min(this.autoUpWindows * 2, 64)
                this.setAutoHalf(true, `в полном FPS снова ${fps.toFixed(0)} из ${target.toFixed(0)}`)
            } else if (!probe.toHalf) {
                this.autoUpWindows = AUTO_RES_UP_WINDOWS
            }
            return
        }

        if (!this.autoHalf) {
            if (fps < target * AUTO_RES_DOWN_RATIO) {
                this.autoLowWindows += 1
                // Во время паузы после неудачной попытки низкие окна не копим:
                // иначе по её окончании ½ включилась бы по старым замерам.
                if (time < this.autoCooldownUntil) this.autoLowWindows = 0
                else if (this.autoLowWindows >= 2) {
                    this.autoProbe = { fpsBefore: fps, toHalf: true }
                    this.setAutoHalf(true, `FPS ${fps.toFixed(0)} из ${target.toFixed(0)}`)
                }
            } else {
                this.autoLowWindows = 0
            }
        } else if (fps >= target * AUTO_RES_UP_RATIO) {
            this.autoGoodWindows += 1
            if (this.autoGoodWindows >= this.autoUpWindows) {
                this.autoProbe = { fpsBefore: fps, toHalf: false }
                this.setAutoHalf(false, `запас есть (FPS ${fps.toFixed(0)}), пробуем полное`)
            }
        } else {
            this.autoGoodWindows = 0
        }
    }

    // Начинает замер времени кадра на видеокарте (только при включённом счётчике FPS).
    private beginGpuTimer(): WebGLQuery | null {
        const timer = this.gpuTimer
        // Замер идёт при видимом счётчике FPS, в неактивном окне (для tickInactive)
        // и во время трассировки — тогда на каждый кадр.
        const tracing = this.trace !== null
        if (!timer || (!this.settings.showFps && this.windowFocused && !tracing) || this.gpuQueries.length >= (tracing ? 8 : 3)) return null
        const query = this.gl.createQuery()
        if (!query) return null
        this.gl.beginQuery(timer.TIME_ELAPSED_EXT, query)
        return query
    }

    private endGpuTimer(query: WebGLQuery | null): void {
        const gl = this.gl
        const timer = this.gpuTimer
        if (!timer) return
        if (query) {
            gl.endQuery(timer.TIME_ELAPSED_EXT)
            this.gpuQueries.push({ q: query, rec: this.traceRec })
        }
        // Результаты приходят с задержкой в кадр-два — забираем готовые.
        const disjoint = gl.getParameter(timer.GPU_DISJOINT_EXT) as boolean
        while (this.gpuQueries.length > 0) {
            const { q, rec } = this.gpuQueries[0]
            if (!disjoint && !(gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE) as boolean)) break
            if (!disjoint) {
                const ms = (gl.getQueryParameter(q, gl.QUERY_RESULT) as number) / 1e6
                if (rec) rec.gpu = Math.round(ms * 100) / 100
                this.gpuSumMs += ms
                this.gpuCount += 1
                this.gpuRecentMs = this.gpuRecentMs === 0 ? ms : this.gpuRecentMs + (ms - this.gpuRecentMs) * 0.1
            }
            gl.deleteQuery(q)
            this.gpuQueries.shift()
        }
    }

    // -------------------------------------------------------------------------
    // Скорость анимации
    // -------------------------------------------------------------------------

    // Публичный API (вынесен также в window.rescaleBlobSpeed(), см. main.tsx; имя
    // сохранено ради совместимости). Плавно переводит скорость анимации ткани
    // от текущего значения к newSpeedScale за durationMs миллисекунд. Время
    // ткани копится с учётом скорости, поэтому рисунок не прыгает.
    //
    // durationMs необязателен — по умолчанию DEFAULT_SPEED_TRANSITION_MS.
    // durationMs=0 (или отрицательное) применяет новую скорость мгновенно, как
    // раньше делала эта функция.
    public rescaleBlobSpeed(newSpeedScale: number, durationMs: number = DEFAULT_SPEED_TRANSITION_MS): void {
        if (!Number.isFinite(newSpeedScale) || newSpeedScale <= 0) {
            log(`rescaleBlobSpeed: некорректное значение newSpeedScale=${newSpeedScale}, отмена`)
            return
        }
        const safeDuration = Number.isFinite(durationMs) ? Math.max(0, durationMs) : DEFAULT_SPEED_TRANSITION_MS
        const fromSpeed = this.currentSpeed > 0 ? this.currentSpeed : newSpeedScale

        if (fromSpeed === newSpeedScale) {
            this.speedTransitionActive = false
            return
        }

        if (safeDuration === 0) {
            this.currentSpeed = newSpeedScale
            this.speedTransitionActive = false
            log(`rescaleBlobSpeed: мгновенно (${fromSpeed} → ${newSpeedScale})`)
            return
        }

        // Стартуем переход от реального текущего значения — если предыдущий переход
        // ещё не завершился, продолжаем плавно из его промежуточной точки, без скачка.
        this.speedTransitionActive = true
        this.speedTransitionFrom = fromSpeed
        this.speedTransitionTo = newSpeedScale
        this.speedTransitionElapsedMs = 0
        this.speedTransitionDurationMs = safeDuration
        log(`rescaleBlobSpeed: плавный переход (${fromSpeed} → ${newSpeedScale}, duration=${safeDuration}мс)`)
    }

    // Прогрессирует активный плавный переход скорости на dt миллисекунд. Вызывается
    // из update() каждый кадр. На каждом шаге вычисляет промежуточную скорость
    // по smoothstep-кривой — плавное ускорение/замедление без скачков между кадрами.
    private advanceSpeedTransition(dt: number): void {
        if (!this.speedTransitionActive) return

        this.speedTransitionElapsedMs += dt
        const t = clampNumber(this.speedTransitionElapsedMs / this.speedTransitionDurationMs, 0, 1)
        const eased = t * t * (3 - 2 * t) // smoothstep
        this.currentSpeed = lerp(this.speedTransitionFrom, this.speedTransitionTo, eased)

        if (t >= 1) {
            this.speedTransitionActive = false
        }
    }

    // -------------------------------------------------------------------------
    // Цветовая математика (без изменений относительно 2D-версии)
    // -------------------------------------------------------------------------

    private get effectiveFadeMs(): number {
        if (this.fadeOverrideMs !== null) return this.fadeOverrideMs
        const fade = this.settings.paletteFadeMs
        if (fade <= 0) return 0.001
        return fade / Math.max(0.01, this.settings.paletteBlendSpeed)
    }

    // -------------------------------------------------------------------------
    // Извлечение цветов (2D-canvas для чтения пикселей, алгоритм — в palette.ts)
    // -------------------------------------------------------------------------

    // Два главных цвета обложки (алгоритм — в palette.ts).
    private extractColors(source: HTMLImageElement | ImageBitmap): CoverPalette {
        return extractAccentPalette(source)
    }

    // -------------------------------------------------------------------------
    // Применение палитры
    // -------------------------------------------------------------------------

    private applyPalette(rawColors: string[], weights: number[] = []): void {
        this.paletteWeights = weights
        const colors = rawColors
        this.basePalette = colors
        // Водоворот ещё закручивается в цветах прежнего трека — новая палитра
        // подождёт пика (см. advanceSwirl).
        if (this.hasPalette && this.swirlT < 1 && !this.swirlPeakDone) {
            this.swirlPending = { colors, weights }
            log('palette ждёт пика водоворота', colors)
            return
        }
        // Первая палитра применяется мгновенно, следующие — плавным переходом.
        this.setSilkPalette(colors, weights, !this.hasPalette)
        this.hasPalette = true
        this.trace?.mark(`палитра: ${colors.join(' ')}`)
        log('palette updated', colors)
    }

    // Готовит палитру для «Шёлка» (порядок цветов и их доли — в silkPalette.ts).
    // Текущий видимый цвет становится «предыдущей» палитрой, и переход идёт
    // от него — без скачка, даже если прошлый переход ещё не закончился.
    private setSilkPalette(colors: string[], weights: readonly number[], instant: boolean): void {
        if (colors.length === 0) return
        const { lab: next, stops } = prepareSilkPalette(colors, weights, {
            areaMix: this.settings.silkDominance,
            minLightness: this.settings.silkShadowLift,
        })

        if (instant) {
            this.silkPal.set(next)
            this.silkPrev.set(next)
            this.silkStops.set(stops)
            this.silkPrevStops.set(stops)
            this.silkMix = 1
            this.paletteDirty = true
            return
        }
        if (next.every((v, i) => v === this.silkPal[i]) && stops.every((v, i) => v === this.silkStops[i])) return

        const m = this.silkMix * this.silkMix * (3 - 2 * this.silkMix)
        for (let i = 0; i < this.silkPrev.length; i++) this.silkPrev[i] = lerp(this.silkPrev[i], this.silkPal[i], m)
        for (let i = 0; i < this.silkPrevStops.length; i++) this.silkPrevStops[i] = lerp(this.silkPrevStops[i], this.silkStops[i], m)
        this.silkPal.set(next)
        this.silkStops.set(stops)
        this.silkMix = 0
        this.paletteDirty = true
    }

    // -------------------------------------------------------------------------
    // Загрузка обложки
    // -------------------------------------------------------------------------

    private applyCover(img: HTMLImageElement, force: boolean = false): void {
        const src = this.pickCoverUrl(img)
        if (force === false) {
            if (this.usingJsonPalette) {
                log('applyCover: источник палитры = "derivedColors", изменение обложки игнорируется')
                return
            }
            if (!src) {
                log('applyCover: cover image has no src, skipping')
                return
            }
            if (src === this.pendingCoverSrc) {
                log(`applyCover: src=${src} уже в очереди на дебаунс, повтор игнорируется`)
                return
            }
            if (src === this.lastAppliedSrc) {
                log(`applyCover: src=${src} совпадает с уже применённым, пропуск`)
                return
            }
        }
        log(`applyCover: получен новый запрос (src=${src}, force=${force}), запускаем дебаунс на ${COVER_DEBOUNCE_MS}мс`)

        this.pendingCoverSrc = src
        if (this.coverDebounceTimer !== null) window.clearTimeout(this.coverDebounceTimer)
        this.coverDebounceTimer = window.setTimeout(() => {
            this.coverDebounceTimer = null
            const pending = this.pendingCoverSrc
            this.pendingCoverSrc = null
            if (!pending) return
            log(`applyCover: дебаунс завершён, загружаем обложку src=${pending}`)
            this.loadCover(pending)
        }, COVER_DEBOUNCE_MS)
    }

    private loadCover(src: string): void {
        const requestId = ++this.coverRequestId
        log(`loadCover: начало загрузки изображения (requestId=${requestId}) src=${src}`)
        const corsImage = new Image()
        corsImage.crossOrigin = 'anonymous'
        corsImage.referrerPolicy = 'no-referrer'
        corsImage.onload = () => {
            if (requestId !== this.coverRequestId) {
                log(`loadCover.onload: requestId=${requestId} устарел (текущий=${this.coverRequestId}), результат игнорируется`)
                return
            }
            log(`loadCover.onload: изображение загружено успешно, извлекаем палитру (src=${src})`)
            // Декодирование и уменьшение большой обложки — вне главного потока
            // (createImageBitmap): синхронный drawImage полноразмерного JPEG
            // занимал до сотен миллисекунд и давал рывок фона при смене трека.
            const apply = (source: HTMLImageElement | ImageBitmap): void => {
                if (requestId !== this.coverRequestId) return
                const { colors: base, weights } = this.extractColors(source)
                this.basePalette = base
                this.coverTopPalette = base.slice(0, 2)
                if (this.lastAppliedSrc !== null && this.lastAppliedSrc !== src) this.startSwirl()
                this.applyPalette(base, weights)
                this.lastAppliedSrc = src
            }
            const w = corsImage.naturalWidth
            const h = corsImage.naturalHeight
            if (typeof createImageBitmap !== 'function' || w === 0 || h === 0) {
                apply(corsImage)
                return
            }
            const scale = Math.min(1, COVER_SAMPLE_SIDE / Math.max(w, h))
            createImageBitmap(corsImage, {
                resizeWidth: Math.max(1, Math.round(w * scale)),
                resizeHeight: Math.max(1, Math.round(h * scale)),
                resizeQuality: 'high',
            })
                .then(bitmap => {
                    apply(bitmap)
                    bitmap.close()
                })
                .catch(err => {
                    log('loadCover: createImageBitmap не сработал, читаем обложку напрямую', err)
                    apply(corsImage)
                })
        }
        corsImage.onerror = () => {
            if (requestId !== this.coverRequestId) {
                log(`loadCover.onerror: requestId=${requestId} устарел (текущий=${this.coverRequestId}), ошибка игнорируется`)
                return
            }
            log(`applyCover: CORS load failed for ${src}, using fallback palette`)
            this.basePalette = [...FALLBACK_PALETTE]
            this.coverTopPalette = FALLBACK_PALETTE.slice(0, 2)
            this.applyPalette(FALLBACK_PALETTE)
            this.lastAppliedSrc = src
        }
        corsImage.src = src
    }

    private findCover(): HTMLImageElement | null {
        const modal = this.container.matches(MODAL_SELECTOR) ? this.container : this.container.querySelector(MODAL_SELECTOR)
        if (!modal) {
            log('findCover: модальное окно плеера не найдено в DOM')
            return null
        }
        const poster = modal.querySelector(POSTER_CONTENT_SELECTOR)
        if (!poster) {
            log('findCover: контейнер обложки (poster content) не найден внутри модального окна')
            return null
        }
        const img = poster.querySelector(COVER_SELECTOR)
        if (!(img instanceof HTMLImageElement)) {
            log('findCover: элемент обложки не найден или не является <img>')
            return null
        }
        return img
    }

    private pickCoverUrl(img: HTMLImageElement): string {
        const srcset = img.srcset || img.getAttribute('srcset') || ''
        if (srcset) {
            const candidates = srcset
                .split(',')
                .map(p => p.trim())
                .filter(Boolean)
                .map(p => {
                    const [url, descriptor] = p.split(/\s+/, 2)
                    return { url, descriptor: descriptor ?? '' }
                })
                .filter(c => c.url)
            log(`pickCoverUrl: найден srcset с ${candidates.length} кандидатами`)

            const byPixels = candidates
                .map(c => {
                    const m = /(\d+)w/.exec(c.descriptor)
                    return { url: c.url, pixels: m ? Number(m[1]) : 0 }
                })
                .filter(c => c.pixels > 0)
                .sort((a, b) => b.pixels - a.pixels)
            if (byPixels.length > 0) {
                log(`pickCoverUrl: выбран вариант по ширине (${byPixels[0].pixels}w): ${byPixels[0].url}`)
                return byPixels[0].url
            }

            const byDensity = candidates
                .map(c => {
                    const m = /^([\d.]+)x$/.exec(c.descriptor)
                    return { url: c.url, density: m ? Number(m[1]) : 1 }
                })
                .sort((a, b) => b.density - a.density)
            if (byDensity.length > 0 && byDensity[0].density > 1) {
                log(`pickCoverUrl: выбран вариант по плотности (${byDensity[0].density}x): ${byDensity[0].url}`)
                return byDensity[0].url
            }

            log(`pickCoverUrl: ни ширина, ни плотность не определились, берём последний кандидат из srcset`)
            return candidates[candidates.length - 1].url
        }
        const fallback = img.currentSrc || img.src || ''
        log(`pickCoverUrl: srcset отсутствует, используем currentSrc/src="${fallback}"`)
        return fallback
    }

    // -------------------------------------------------------------------------
    // Настройки
    // -------------------------------------------------------------------------

    applySettings(settings: Partial<AddonRuntimeSettings>): void {
        log('applySettings: получены новые настройки от PulseSync', settings)
        const next: AddonRuntimeSettings = { ...DEFAULT_RUNTIME_SETTINGS, ...settings }
        const prev = this.settings

        if (this.fpsElement && next.showFps !== prev.showFps) {
            this.fpsElement.style.display = next.showFps ? 'block' : 'none'
            this.fpsFrames = 0
            this.fpsLastSampleTime = 0
            this.settings = { ...this.settings, showFps: next.showFps }
            this.updateTimerProbe()
            log(`applySettings: fps counter ${next.showFps ? 'shown' : 'hidden'}`)
        }

        if (next.filter !== prev.filter) {
            this.compiledFilter = compileFilter(next.filter)
            this.applyCanvasFilter(this.compiledFilter.css)
            log(`applySettings: filter changed → ${next.filter || '(нет)'} (в CSS: ${this.compiledFilter.css || 'ничего'})`)
        }

        if (this.disabled && next.enabled) {
            log('applySettings: addon re-enabled; reopen player to apply')
            return
        }

        if (!next.enabled && !this.disabled) {
            this.disabled = true
            log('applySettings: addon disabled by user')
            return
        }

        const blobSpeedChanged = next.blobSpeed !== prev.blobSpeed
        const paletteSourceChanged = next.paletteSource !== prev.paletteSource
        const silkPaletteChanged = next.silkDominance !== prev.silkDominance || next.silkShadowLift !== prev.silkShadowLift

        // blobSpeed меняем «на лету» через rescaleBlobSpeed — ДО перезаписи
        // this.settings, т.к. методу нужны и старое, и новое значение.

        if (blobSpeedChanged && this.isPlayerPlaying()) {
            this.rescaleBlobSpeed(next.blobSpeed)
        }

        this.settings = next

        if (next.silkResolution !== prev.silkResolution && !this.disabled) {
            this.autoHalf = false
            this.inactiveHalf = false
            this.autoProbe = null
            this.autoLowWindows = this.autoGoodWindows = 0
            this.autoWindowStart = 0
            // resize() читает this.settings, поэтому вызывается после сохранения next.
            this.resize()
            log(`applySettings: пресет ${next.perfPreset} — разрешение ${next.silkResolution} (буфер ${this.lastPhysWidth}x${this.lastPhysHeight})`)
        }

        // Смена источника палитры — переключаем режим: останавливаем поллер/observer
        // (где не нужно) и запускаем заново под новый режим. Палитра подгружается
        // сразу же, без ожидания следующего события.
        if (paletteSourceChanged && !this.disabled) {
            log(`applySettings: paletteSource changed: "${prev.paletteSource}" → "${next.paletteSource}", переключаем режим`)
            this.applyPaletteFromSource(true)
        } else if (silkPaletteChanged && this.basePalette.length > 0 && !this.disabled) {
            // Доли цветов и подъём тёмных влияют только на палитру «Шёлка»: плавно переходим к новой.
            log(`applySettings: silkDominance → ${next.silkDominance}, silkShadowLift → ${next.silkShadowLift}, пересчитываем палитру «Шёлка»`)
            this.setSilkPalette(this.basePalette, this.paletteWeights, false)
        }
    }

    // Остаток пользовательского фильтра, который нельзя посчитать в шейдере
    // (см. compileFilter). Обычно пусто — тогда у холста нет CSS-фильтра вовсе.
    private applyCanvasFilter(userFilter: string): void {
        const userPart = userFilter && userFilter !== 'none' ? ` ${userFilter}` : ''
        if (this.lastAppliedFilter === userPart) {
            return
        }
        this.lastAppliedFilter = userPart
        this.canvas.style.setProperty('filter', userPart, 'important')
        this.canvas.style.setProperty('opacity', '1', 'important')
        log(`applyCanvasFilter: итоговый CSS-фильтр канваса = "${this.canvas.style.filter || '(пусто)'}"`)
    }

    // -------------------------------------------------------------------------
    // Обновление состояния за кадр
    // -------------------------------------------------------------------------
    // Данные Rhythm для этого кадра. Связь включена, только если хоть один
    // источник что-то делает; иначе Rhythm не пишет переменные зря.
    private musicDrive(dt: number): MusicDrive {
        const fx = this.settings.fx
        const wanted = this.settings.rhythmEnabled && FX_SOURCES.some(src => fx[src].amount > 0)
        this.rhythm.setEnabled(wanted)
        const drive = this.rhythm.advance(dt)
        return wanted ? drive : this.silentDrive
    }

    // Смена трека: запускает водоворот. Если он ещё закручивается — просто
    // продолжается (новая палитра заменит отложенную); если уже раскручивается
    // — начинается заново от текущих цветов.
    private startSwirl(): void {
        if (!this.settings.swirlEnabled || !this.hasPalette) return
        if (this.swirlT < 1 && !this.swirlPeakDone) return
        this.swirlT = 0
        this.swirlPeakDone = false
        this.trace?.mark('водоворот: старт')
    }

    // Огибающая водоворота 0..1..0: плавный старт, пик в середине, плавная остановка.
    private get swirlEnvelope(): number {
        return this.swirlT >= 1 ? 0 : 0.5 - 0.5 * Math.cos(2 * Math.PI * this.swirlT)
    }

    // Угол закрутки в центре: до settings.swirlTurns оборотов на пике.
    private get swirlAngle(): number {
        return this.swirlTurns * 2 * Math.PI * this.swirlEnvelope
    }

    private get swirlTurns(): number {
        return this.settings.swirlEnabled ? this.settings.swirlTurns : 0
    }

    private advanceSwirl(dt: number): void {
        if (this.swirlT >= 1) return
        if (!this.settings.swirlEnabled) {
            // Выключили посреди водоворота — сразу применяем отложенную палитру.
            this.swirlT = 1
        } else {
            this.swirlT = Math.min(1, this.swirlT + dt / (this.settings.swirlSeconds * 1000))
        }
        if (!this.swirlPeakDone && (this.swirlT >= 0.5 || this.swirlT >= 1)) {
            this.swirlPeakDone = true
            const pending = this.swirlPending
            this.swirlPending = null
            if (pending) {
                // Новые цвета проступают, пока водоворот раскручивается.
                this.fadeOverrideMs = this.settings.swirlSeconds * 1000 * SWIRL_FADE_SHARE
                this.setSilkPalette(pending.colors, pending.weights, false)
                log('водоворот: пик — палитра нового трека', pending.colors)
            }
        }
    }

    // Центр обложки на экране — центр всех эффектов. Положение читается не
    // чаще раза в COVER_RECT_INTERVAL_MS, между чтениями центр плавно догоняет цель.
    //
    // getBoundingClientRect, вызванный посреди кадра, заставляет браузер сразу
    // пересчитать стили и раскладку, если DOM успел измениться (в Яндекс Музыке
    // он меняется постоянно: прогресс-бар, тексты, другие аддоны). На огромном
    // DOM плеера это миллисекунды, и раз в полсекунды кадр опаздывал. Поэтому
    // чтение отложено в простой главного потока (requestIdleCallback): там
    // раскладка обычно уже посчитана, а если нет — пересчёт не задерживает кадр.
    private advanceCenter(dt: number): void {
        this.coverRectElapsed += dt
        if (this.coverRectElapsed >= COVER_RECT_INTERVAL_MS && !this.coverRectPending) {
            this.coverRectElapsed = 0
            this.coverRectPending = true
            const read = (): void => {
                this.coverRectPending = false
                if (this.isAttached) this.readCoverRect()
            }
            if (typeof requestIdleCallback === 'function') requestIdleCallback(read, { timeout: COVER_RECT_INTERVAL_MS * 2 })
            else window.setTimeout(read, 0)
        }
        const k = 1 - Math.exp(-dt / CENTER_SMOOTH_MS)
        this.centerX += (this.centerTargetX - this.centerX) * k
        this.centerY += (this.centerTargetY - this.centerY) * k
    }

    private readCoverRect(): void {
        if (!this.coverElement?.isConnected) this.coverElement = this.findCover()
        const box = this.container.getBoundingClientRect()
        const cover = this.coverElement?.getBoundingClientRect()
        if (cover && cover.width > 0 && box.width > 0 && box.height > 0) {
            this.centerTargetX = (cover.left + cover.width / 2 - box.left) / box.width
            // В буфере WebGL ось y направлена вверх.
            this.centerTargetY = 1 - (cover.top + cover.height / 2 - box.top) / box.height
        } else {
            this.centerTargetX = 0.5
            this.centerTargetY = 0.5
        }
    }

    // Раскладывает источники звука по выбранным эффектам и продвигает
    // ударные эффекты на dt мс.
    private advanceMusicFx(dt: number, drive: MusicDrive): void {
        const acc = this.fxLevel
        for (const key of Object.keys(acc) as FxLevelEffect[]) acc[key] = 0
        // Старение волн.
        for (const r of this.ripples) r.age += dt / 1000
        if (this.ripples.length > 0 && this.ripples[0].age >= RHYTHM_RIPPLE_LIFE) this.ripples = this.ripples.filter(r => r.age < RHYTHM_RIPPLE_LIFE)
        this.hat *= Math.exp(-dt / RHYTHM_HAT_DECAY_MS)

        const fx = this.settings.fx
        for (const src of FX_SOURCES) {
            const { effect, amount } = fx[src]
            if (amount <= 0) continue
            const level = drive.level[src]
            const hits = drive.hits[src]
            switch (effect) {
                case 'ripple':
                    // Несколько ударов за кадр — одна волна.
                    if (hits > 0) {
                        if (this.ripples.length >= RIPPLE_SLOTS) this.ripples.shift()
                        this.ripples.push({ age: 0, amp: amount })
                    }
                    break
                case 'jitter':
                    if (hits > 0) {
                        this.hat = Math.max(this.hat, amount)
                        this.hatSeed = Math.random() * 1000
                    }
                    break
                case 'shift':
                    this.colorShiftTarget += hits * RHYTHM_ONSET_SHIFT * amount
                    break
                case 'melt':
                case 'surge':
                    // Только «больше обычного»: тишина не делает ткань жёстче и не тормозит.
                    acc[effect] += Math.max(0, level) * amount
                    break
                case 'none':
                    break
                default:
                    acc[effect] += level * amount
            }
        }
        // Сдвиг цветов держим в пределах [0, 2): шейдер всё равно берёт его по
        // модулю 2, а точность float не теряется.
        if (this.colorShiftTarget >= 2) {
            this.colorShiftTarget -= 2
            this.colorShift -= 2
        }
        this.colorShift += (this.colorShiftTarget - this.colorShift) * (1 - Math.exp(-dt / RHYTHM_SHIFT_MS))
        this.toneSat = clampNumber(1 + RHYTHM_TONE_SAT * acc.saturation, 0.6, 1.5)
        this.lumBoost = clampNumber(1 + FX_BRIGHTNESS_GAIN * acc.brightness, 0.6, 1.5)
    }

    private update(dt: number): void {
        const drive = this.musicDrive(dt)
        this.lastDrive = drive
        this.advanceMusicFx(dt, drive)
        this.advanceSwirl(dt)
        this.advanceCenter(dt)
        // Громче обычного — течение быстрее, тише — медленнее; кик даёт короткий
        // рывок вперёд. Меняется скорость накопления времени, поэтому без рывков.
        const d = this.fxLevel.speed
        const flowDt = dt * Math.max(0.2, 1 + (d > 0 ? RHYTHM_FLOW_UP : RHYTHM_FLOW_DOWN) * d) * (1 + RHYTHM_KICK_SURGE * this.fxLevel.surge)
        this.advanceSpeedTransition(dt)
        this.silkTime += (flowDt / 1000) * this.currentSpeed * SILK_TIME_SCALE
        if (this.silkMix < 1) {
            this.silkMix = Math.min(1, this.silkMix + dt / this.effectiveFadeMs)
            if (this.silkMix >= 1) this.fadeOverrideMs = null
        }
    }

    // -------------------------------------------------------------------------
    // WebGL2-рендер
    // -------------------------------------------------------------------------

    // Юниформы, нужные и для расчёта полей, и для основного прохода.
    private setFieldUniforms(u: SilkUniforms, spread: number): void {
        const gl = this.gl
        const s = this.settings
        gl.uniform2f(u.res, this.canvas.width, this.canvas.height)
        gl.uniform2f(u.fieldRes, this.fieldWidth, this.fieldHeight)
        gl.uniform1f(u.time, this.silkTime)
        gl.uniform1f(u.flow, s.silkFlow)
        gl.uniform1f(u.scale, s.silkScale)
        gl.uniform1f(u.spread, spread)
        gl.uniform2fv(u.ripples, this.rippleUniform)
        gl.uniform1f(u.swirl, this.swirlAngle + FX_TWIST_GAIN * this.fxLevel.twist)
        gl.uniform2f(u.center, this.centerX, this.centerY)
    }

    // Кадр «Шёлка». В двухпроходном режиме сначала поля шума в уменьшенную
    // текстуру, затем полноэкранный проход с освещением; иначе — один проход.
    private draw(): void {
        const gl = this.gl
        const s = this.settings
        const lv = this.fxLevel
        // «Расплывание»: складки сглаживаются, цвета перетекают шире.
        const spread = Math.min(1, lv.melt)
        // Волны: (радиус кольца в долях высоты, сила), пустые слоты — сила 0.
        const rip = this.rippleUniform
        rip.fill(0)
        this.ripples.forEach((r, i) => {
            const fade = 1 - r.age / RHYTHM_RIPPLE_LIFE
            rip[i * 2] = r.age * RHYTHM_RIPPLE_SPEED
            rip[i * 2 + 1] = RHYTHM_RIPPLE_AMP * r.amp * fade * fade
        })

        gl.disable(gl.BLEND)
        gl.bindVertexArray(this.silkVao)
        const gpuQuery = this.beginGpuTimer()
        const tracing = this.trace !== null
        const tField = tracing ? performance.now() : 0

        if (this.fieldProgram && this.fieldU) {
            gl.bindFramebuffer(gl.FRAMEBUFFER, this.fieldFramebuffer)
            gl.viewport(0, 0, this.fieldWidth, this.fieldHeight)
            gl.useProgram(this.fieldProgram)
            this.setFieldUniforms(this.fieldU, spread)
            gl.drawArrays(gl.TRIANGLES, 0, 3)
            gl.bindFramebuffer(gl.FRAMEBUFFER, null)
            gl.activeTexture(gl.TEXTURE0)
            gl.bindTexture(gl.TEXTURE_2D, this.fieldTexture)
        }

        const tShade = tracing ? performance.now() : 0
        if (tracing) this.lastFieldMs = tShade - tField
        const u = this.silkU
        gl.viewport(0, 0, this.canvas.width, this.canvas.height)
        gl.useProgram(this.silkProgram)
        this.setFieldUniforms(u, spread)
        gl.uniform1f(u.mix, this.silkMix)
        // Складки сглаживаются на басах и во время водоворота: туго закрученные
        // полосы складок иначе рябили бы.
        const folds = clampNumber(s.silkFolds * (1 + FX_FOLDS_GAIN * lv.folds), 0, 1)
        gl.uniform1f(u.fold, folds * (1 - RHYTHM_SILK_SPREAD_FOLD * spread) * (1 - 0.7 * this.swirlEnvelope))
        gl.uniform1f(u.sat, s.silkSaturation * this.toneSat)
        gl.uniform1f(u.lum, s.silkBrightness * this.lumBoost)
        gl.uniform1f(u.gloss, s.silkGloss * Math.max(0, 1 + FX_GLOSS_GAIN * lv.gloss))
        gl.uniform2f(u.hat, RHYTHM_HAT_FOLD * this.hat, this.hatSeed % 100)
        // Сдвиг оттенка: поворот цвета в плоскости a/b OKLab (светлота не меняется).
        const hue = FX_HUE_GAIN * lv.hue
        gl.uniform2f(u.hue, Math.cos(hue), Math.sin(hue))
        // Насыщенность/контраст/яркость из фильтра настроек — одной матрицей.
        gl.uniformMatrix3fv(u.post, false, this.compiledFilter.matrix)
        gl.uniform3fv(u.postOffset, this.compiledFilter.offset)
        gl.uniform1f(u.shift, this.colorShift)
        // Направление складок и сдвиг дизеринга одинаковы для всех пикселей —
        // считаем их здесь один раз, а не в шейдере на каждый пиксель.
        const ang = 0.6 + 0.25 * Math.sin(this.silkTime * (0.04 + 0.12 * s.silkFlow) * 0.7)
        gl.uniform2f(u.dir, Math.cos(ang), Math.sin(ang))
        const ditherStep = (Math.floor(this.silkTime * 60) % 64) * 5.588238
        gl.uniform2f(u.dither, ditherStep, ditherStep)
        if (this.paletteDirty) {
            gl.uniform3fv(u.pal, this.silkPal)
            gl.uniform3fv(u.prev, this.silkPrev)
            gl.uniform2fv(u.stops, this.silkStops)
            gl.uniform2fv(u.prevStops, this.silkPrevStops)
            this.paletteDirty = false
        }
        gl.drawArrays(gl.TRIANGLES, 0, 3)
        if (tracing) this.lastShadeMs = performance.now() - tShade
        this.endGpuTimer(gpuQuery)
        gl.bindVertexArray(null)
        gl.useProgram(null)
    }

    // -------------------------------------------------------------------------
    // Консольная отладка (команды c2a.* — см. debug.ts)
    // -------------------------------------------------------------------------

    private traceFrame(trace: RenderTrace, time: number, updMs: number): TraceFrame {
        const lv = this.fxLevel
        const fx = this.settings.fx
        const hits = this.lastDrive
            ? FX_SOURCES.filter(src => this.lastDrive!.hits[src] > 0 && fx[src].amount > 0)
                  .map(src => `${src}→${fx[src].effect}`)
                  .join(' ')
            : ''
        const r2 = (v: number): number => Math.round(v * 100) / 100
        return trace.frame(time, {
            upd: r2(updMs),
            field: 0,
            shade: 0,
            cpu: 0,
            gpu: null,
            res: `${this.canvas.width}×${this.canvas.height}`,
            focused: this.windowFocused,
            melt: r2(lv.melt),
            speed: r2(lv.speed),
            surge: r2(lv.surge),
            hits,
            swirl: r2(this.swirlT),
            ripples: this.ripples.length,
            mix: r2(this.silkMix),
        })
    }

    private finishTrace(): void {
        const trace = this.trace
        const done = this.traceDone
        this.trace = null
        this.traceDone = null
        if (!trace) return
        const report = trace.finish({
            разрешение: `${this.canvas.width}×${this.canvas.height} (${this.resolutionFactor === 1 ? '1×' : this.resolutionFactor === 0.5 ? '½' : '¼'})`,
            'ограничение FPS': this.debugCap ?? this.settings.maxFps,
            'окно в фокусе': this.windowFocused ? 'да' : 'нет',
            'таймеры/с': this.timerRate > 0 ? Math.round(this.timerRate) : 'не замерялось',
            'режим рендера': this.fieldProgram ? 'два прохода (поля 1/4)' : 'один проход',
            'замер GPU': this.gpuTimer ? 'есть' : 'драйвер не даёт',
        })
        done?.(report)
    }

    // Объект для debug.ts: всё, что нужно консольным командам, без доступа
    // к приватным полям снаружи.
    debugApi(): BackgroundDebugApi {
        return {
            state: () => this.debugState(),
            gl: () => this.debugGl(),
            palette: () => ({
                источник: this.settings.paletteSource,
                обложка: this.lastAppliedSrc,
                цвета: [...this.basePalette],
                доли: this.paletteWeights.map(w => +w.toFixed(3)),
                'топ-2 для смеси': [...this.coverTopPalette],
                'переход 0..1': +this.silkMix.toFixed(3),
                'длительность перехода, мс': Math.round(this.effectiveFadeMs),
                'ждёт пика водоворота': this.swirlPending?.colors ?? null,
                'шейдер OKLab (6 слотов)': Array.from({ length: SILK_PALETTE_SIZE }, (_, i) =>
                    Array.from(this.silkPal.slice(i * 3, i * 3 + 3)).map(v => +v.toFixed(3)),
                ),
                'границы полос': Array.from({ length: SILK_PALETTE_SIZE }, (_, i) => [
                    +this.silkStops[i * 2].toFixed(3),
                    +this.silkStops[i * 2 + 1].toFixed(3),
                ]),
            }),
            cover: () => this.debugCover(),
            rhythm: () => ({
                связь: this.rhythm.debugState(),
                маршруты: Object.fromEntries(FX_SOURCES.map(src => [src, `${this.settings.fx[src].effect} × ${this.settings.fx[src].amount}`])),
                'уровневые эффекты сейчас': Object.fromEntries(Object.entries(this.fxLevel).map(([k, v]) => [k, +v.toFixed(3)])),
                'волн в полёте': this.ripples.length,
                дрожь: +this.hat.toFixed(3),
                'сдвиг цветов': +this.colorShift.toFixed(3),
            }),
            trace: (seconds, onDone) => {
                if (this.trace) return false
                this.trace = new RenderTrace(seconds * 1000)
                this.traceDone = onDone
                // Трассировка без рисования бессмысленна — снимаем паузу.
                this.debugPaused = false
                return true
            },
            isTracing: () => this.trace !== null,
            setResolution: mode => {
                this.debugRes = mode
                this.resize()
                return `${this.canvas.width}×${this.canvas.height}`
            },
            setCap: fps => {
                this.debugCap = fps
            },
            setFpsOverlay: on => {
                this.applySettings({ ...this.settings, showFps: on })
            },
            pause: () => {
                this.debugPaused = true
            },
            resume: () => {
                this.debugPaused = false
            },
            // Кадры рисуются сразу, без rAF: на паузе браузер может почти не
            // вызывать rAF, раз холст не меняется.
            step: frames => {
                this.debugPaused = true
                for (let i = 0; i < frames; i++) {
                    this.update(1000 / 60)
                    this.draw()
                }
            },
            swirl: () => {
                const wasT = this.swirlT
                this.startSwirl()
                // Палитра «нового трека» — та же, чтобы видеть саму закрутку.
                if (this.swirlT === 0 && wasT >= 1) this.swirlPending = { colors: [...this.basePalette], weights: [...this.paletteWeights] }
                return this.settings.swirlEnabled ? 'водоворот запущен' : 'водоворот выключен в настройках'
            },
            ripple: amp => {
                if (this.ripples.length >= RIPPLE_SLOTS) this.ripples.shift()
                this.ripples.push({ age: 0, amp })
            },
            jitter: amp => {
                this.hat = amp
                this.hatSeed = Math.random() * 1000
            },
            shift: amount => {
                this.colorShiftTarget += amount
            },
            resetAuto: () => {
                this.autoHalf = false
                this.inactiveHalf = false
                this.inactiveNotGpu = false
                this.autoProbe = null
                this.autoCooldownUntil = 0
                this.autoUpWindows = AUTO_RES_UP_WINDOWS
                this.autoLowWindows = this.autoGoodWindows = 0
                this.autoWindowStart = 0
                this.debugRes = null
                this.debugCap = null
                this.resize()
            },
            reloadPalette: () => this.applyPaletteFromSource(true),
        }
    }

    private debugState(): Record<string, unknown> {
        const s = this.settings
        return {
            аддон: { включён: s.enabled && !this.disabled, прикреплён: this.isAttached, пауза: this.debugPaused, трассировка: this.trace !== null },
            окно: {
                фокус: this.windowFocused,
                'document.hasFocus()': typeof document.hasFocus === 'function' ? document.hasFocus() : null,
                visibility: document.visibilityState,
                devicePixelRatio: window.devicePixelRatio,
                контейнер: `${this.container.clientWidth}×${this.container.clientHeight}`,
            },
            рендер: {
                буфер: `${this.canvas.width}×${this.canvas.height}`,
                'текстура полей': this.fieldProgram ? `${this.fieldWidth}×${this.fieldHeight} RGBA32F` : 'однопроходный режим',
                'доля разрешения': this.resolutionFactor,
                пресет: s.perfPreset,
                'режим разрешения': s.silkResolution,
                'переопределено из консоли': { разрешение: this.debugRes, 'ограничение FPS': this.debugCap },
                'ограничение FPS': s.maxFps,
                'CSS-фильтр холста': this.compiledFilter.css || '(нет, фильтр в шейдере)',
            },
            'авто-разрешение': {
                autoHalf: this.autoHalf,
                'неактивное окно → ½': this.inactiveHalf,
                'неактивное, упор не в GPU': this.inactiveNotGpu,
                проверка: this.autoProbe,
                'пауза попыток до, с': this.autoCooldownUntil > 0 ? +((this.autoCooldownUntil - performance.now()) / 1000).toFixed(1) : 0,
                'окон до попытки полного': this.autoUpWindows,
            },
            замеры: {
                'GPU сглаженное, мс': +this.gpuRecentMs.toFixed(2),
                'таймеры/с': Math.round(this.timerRate),
                счётчик: this.fpsElement?.textContent ?? null,
            },
            анимация: {
                скорость: +this.currentSpeed.toFixed(3),
                'время ткани': +this.silkTime.toFixed(2),
                играет: this.isPlayerPlaying(),
                водоворот: { t: +this.swirlT.toFixed(3), пикПройден: this.swirlPeakDone, угол: +this.swirlAngle.toFixed(2) },
                'центр (обложка)': [+this.centerX.toFixed(3), +this.centerY.toFixed(3)],
            },
            настройки: { ...s },
        }
    }

    private debugGl(): Record<string, unknown> {
        const gl = this.gl
        const info = gl.getExtension('WEBGL_debug_renderer_info')
        const attrs = gl.getContextAttributes()
        return {
            renderer: info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER),
            vendor: info ? gl.getParameter(info.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR),
            version: gl.getParameter(gl.VERSION),
            glsl: gl.getParameter(gl.SHADING_LANGUAGE_VERSION),
            'контекст потерян': gl.isContextLost(),
            'атрибуты контекста': attrs,
            MAX_TEXTURE_SIZE: gl.getParameter(gl.MAX_TEXTURE_SIZE),
            MAX_VIEWPORT_DIMS: Array.from(gl.getParameter(gl.MAX_VIEWPORT_DIMS) as Int32Array),
            'двухпроходный режим': this.fieldProgram !== null,
            'замер времени GPU': this.gpuTimer !== null,
            'ошибка GL сейчас': gl.getError(),
            расширения: gl.getSupportedExtensions(),
        }
    }

    // Подбор цветов текущей обложки заново, с подробностями (семейства, оценки).
    private async debugCover(): Promise<{ url: string; palette: CoverPalette; info: AccentDebug | null; ms: number } | string> {
        const img = this.coverElement?.isConnected ? this.coverElement : this.findCover()
        const url = this.lastAppliedSrc ?? (img ? this.pickCoverUrl(img) : '')
        if (!url) return 'обложка не найдена'
        const cors = new Image()
        cors.crossOrigin = 'anonymous'
        cors.referrerPolicy = 'no-referrer'
        await new Promise<void>((resolve, reject) => {
            cors.onload = () => resolve()
            cors.onerror = () => reject(new Error('обложка не загрузилась (CORS?)'))
            cors.src = url
        })
        const scale = Math.min(1, COVER_SAMPLE_SIDE / Math.max(cors.naturalWidth, cors.naturalHeight, 1))
        const bitmap = await createImageBitmap(cors, {
            resizeWidth: Math.max(1, Math.round(cors.naturalWidth * scale)),
            resizeHeight: Math.max(1, Math.round(cors.naturalHeight * scale)),
            resizeQuality: 'high',
        })
        let info: AccentDebug | null = null
        const t0 = performance.now()
        const palette = extractAccentPalette(bitmap, d => (info = d))
        const ms = performance.now() - t0
        bitmap.close()
        return { url, palette, info, ms: +ms.toFixed(2) }
    }

    // -------------------------------------------------------------------------
    // MutationObserver на обложку
    // -------------------------------------------------------------------------

    private observeCover(): void {
        if (typeof MutationObserver !== 'undefined') {
            const modal = this.container.matches(MODAL_SELECTOR) ? this.container : this.container.querySelector(MODAL_SELECTOR)
            if (!modal) {
                log('observeCover: modal not found, skipping observer (will retry via reconcileBackground)')
            } else {
                const root = modal.querySelector(POSTER_CONTENT_SELECTOR)
                if (!root) {
                    log('observeCover: poster content not found in modal, skipping observer')
                } else if (root === this.observedPosterRoot && this.coverObserver) {
                    log('observeCover: poster-content узел не изменился, observer уже активен — пропуск')
                } else {
                    this.coverObserver?.disconnect()
                    this.coverObserver = new MutationObserver(records => {
                        log(`coverObserver: получено ${records.length} записей мутаций`)
                        for (const record of records) {
                            if (record.type !== 'attributes' || record.attributeName !== 'src') continue
                            const target = record.target
                            if (target instanceof HTMLImageElement && target.matches(COVER_SELECTOR)) {
                                log('cover image src changed', target.src)
                                this.applyCover(target)
                            }
                        }
                    })
                    this.coverObserver.observe(root, {
                        subtree: true,
                        attributes: true,
                        attributeFilter: ['src', 'srcset'],
                        childList: true,
                    })
                    this.observedPosterRoot = root
                    log('cover observer started')
                }
            }
        } else {
            log('observeCover: MutationObserver unavailable')
        }
    }
}

export type BackgroundDebugApi = {
    state(): Record<string, unknown>
    gl(): Record<string, unknown>
    palette(): Record<string, unknown>
    cover(): Promise<{ url: string; palette: CoverPalette; info: AccentDebug | null; ms: number } | string>
    rhythm(): Record<string, unknown>
    trace(seconds: number, onDone: (report: TraceReport) => void): boolean
    isTracing(): boolean
    setResolution(mode: SilkResolution | null): string
    setCap(fps: number | null): void
    setFpsOverlay(on: boolean): void
    pause(): void
    resume(): void
    step(frames: number): void
    swirl(): string
    ripple(amp: number): void
    jitter(amp: number): void
    shift(amount: number): void
    resetAuto(): void
    reloadPalette(): void
}

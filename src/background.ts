import { player } from '@pulsesync/addon-sdk'

import {
    blendHex,
    computeBgColorOffset,
    dominantBgFromPalette,
    expandDerivedPalette,
    hexToRgb,
    hexToRgbFloat,
    lerp,
    liftSilkPalette,
    mixDerivedWithCover,
    rgbToHex,
} from './colors'
import {
    BLOB_COUNT_DIVISOR_PX,
    BLOB_FLOW_DEFAULT,
    BLOB_HIGHLIGHT_DEFAULT,
    BLOB_ORBIT_MAX,
    BLOB_ORBIT_MIN,
    BLOB_PAUSE_SPEED,
    BLOB_PULSE_AMPLITUDE,
    BLOB_RADIUS_INITIAL,
    BLOB_RADIUS_MAX,
    BLOB_RADIUS_MIN,
    BLOB_SATURATION_DEFAULT,
    BLOB_SPEED_DRIFT_MAX,
    BLOB_SPEED_DRIFT_MIN,
    BLOB_SPEED_PULSE_MAX,
    BLOB_SPEED_PULSE_MIN,
    BLOB_WARP_DEFAULT,
    CANVAS_ROTATION_RAD_PER_MS,
    CLUSTER_MERGE_RGB_DIST,
    COVER_DEBOUNCE_MS,
    COVER_DEFAULT_SIZE_PX,
    COVER_SAMPLE_TARGET_COUNT,
    COVER_SELECTOR,
    EXTRACTED_PALETTE_SIZE,
    FALLBACK_PALETTE,
    FPS_UPDATE_INTERVAL_MS,
    INITIAL_BACKGROUND_COLOR,
    INITIAL_FRAME_DELTA_MS,
    MOBILE_BREAKPOINT_PX,
    MODAL_SELECTOR,
    PALETTE_SOURCE_COVER,
    PALETTE_SOURCE_DERIVED,
    PALETTE_SOURCE_MIXED,
    PALETTE_WAVE_SPREAD,
    POSTER_CONTENT_SELECTOR,
    RENDER_MODE_SILK,
    SILK_MIN_LIGHTNESS,
    SILK_PALETTE_SIZE,
    SILK_TIME_SCALE,
} from './constants'
import { debug, log } from './log'
import { clampNumber, DEFAULT_RUNTIME_SETTINGS, type AddonRuntimeSettings } from './runtimeSettings'
import { FRAG_SRC, SILK_FRAG_SRC, SILK_VERT_SRC, VERT_SRC } from './shaders'
import { TrackColorsWatcher, type TrackUpdate } from './trackColors'

// Длительность плавного перехода скорости блобов «по умолчанию», если вызывающий
// код (в т.ч. window.rescaleBlobSpeed()) не указал свою durationMs.
const DEFAULT_BLOB_SPEED_TRANSITION_MS = 1000

// Blob больше не хранит canvas-текстуры — смешивание цветов выполняется
// полностью во фрагментном шейдере через u_prevColor / u_color / u_blendT.
type Blob = {
    color: string // текущий «от»-цвет (hex) — начало перехода
    targetColor: string // «к»-цвет (hex) — конец перехода
    baseX: number
    baseY: number
    radius: number
    currentRadius: number
    orbitX: number
    orbitY: number
    phaseX: number
    phaseY: number
    speedX: number
    speedY: number
    pulsePhase: number
    pulseSpeed: number
    colorMix: number // 0→1, прогресс текущего перехода цвета
    colorOffset: number // сдвиг фазы для волнового перехода
}

// ---------------------------------------------------------------------------
// CanvasBackground
// ---------------------------------------------------------------------------

export class CanvasBackground {
    private container: HTMLElement
    private readonly canvas: HTMLCanvasElement
    private readonly gl: WebGL2RenderingContext

    // WebGL-ресурсы — инициализируются в initGL(), освобождаются в destroy().
    private program!: WebGLProgram
    private vao!: WebGLVertexArrayObject
    private positionBuffer!: WebGLBuffer

    // Локации юниформов (кэшируются после линковки программы).
    // «Шейдерные» юниформы (uWarp / uFlow / uSaturation / uHighlight) обновляются
    // «на лету» из applySettings() — без перекомпиляции шейдера и без recreateBlobs().
    private uResolution!: WebGLUniformLocation
    private uRotation!: WebGLUniformLocation
    private uBlobCenter!: WebGLUniformLocation
    private uBlobRadius!: WebGLUniformLocation
    private uColor!: WebGLUniformLocation
    private uPrevColor!: WebGLUniformLocation
    private uBlendT!: WebGLUniformLocation
    private uTime!: WebGLUniformLocation
    private uAspect!: WebGLUniformLocation
    private uWarp!: WebGLUniformLocation
    private uFlow!: WebGLUniformLocation
    private uSaturation!: WebGLUniformLocation
    private uHighlight!: WebGLUniformLocation

    // Режим «Шёлк»: отдельная программа с полноэкранным треугольником.
    // Блобы при этом продолжают считаться на CPU (это дёшево), чтобы при
    // переключении обратно на кружки фон продолжился с того же состояния.
    private silkProgram!: WebGLProgram
    private silkVao!: WebGLVertexArrayObject
    private silkBuffer!: WebGLBuffer
    private silkU!: Record<'res' | 'time' | 'mix' | 'flow' | 'fold' | 'sat' | 'lum' | 'pal' | 'prev', WebGLUniformLocation>
    // Палитры шейдера: 6 цветов × RGB, от тёмного к светлому.
    private silkPal = new Float32Array(SILK_PALETTE_SIZE * 3)
    private silkPrev = new Float32Array(SILK_PALETTE_SIZE * 3)
    private silkMix = 1
    // Время ткани в секундах: копится с учётом скорости и паузы, поэтому
    // замедление на паузе не даёт рывка, в отличие от умножения общего времени.
    private silkTime = 0

    // Фоновый <div>, рендерящийся ПОД прозрачным WebGL-канвасом.
    // Переходы цвета фона применяются здесь, чтобы CSS-blur на canvas
    // размывал только блобы, но не фоновую заливку.
    private bgDiv: HTMLDivElement

    private blobs: Blob[] = []
    private currentBlobSpeed = 0

    // Состояние плавного перехода currentBlobSpeed → speedTransitionTo, запущенного
    // публичным rescaleBlobSpeed(). Прогрессируется каждый кадр в updateBlobs().
    private speedTransitionActive = false
    private speedTransitionFrom = 0
    private speedTransitionTo = 0
    private speedTransitionElapsedMs = 0
    private speedTransitionDurationMs = 0

    // Отписка от снимков плеера (play/pause → скорость блобов).
    private unsubscribePlayer: (() => void) | null = null
    private wasPlaying: boolean | null = null
    private animationTime = 0
    private lastTime = 0
    // Время последнего отрисованного кадра — для ограничения FPS (settings.maxFps).
    private lastFrameTime = 0
    private lastDt = INITIAL_FRAME_DELTA_MS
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
    private basePalette: string[] = []
    // Топ-2 цвета обложки (по убыванию веса кластера). Нужны для mixed-режима,
    // где 4 derived-цвета HSL-блендятся с 2 топовыми цветами обложки.
    private coverTopPalette: string[] = []
    private disabled = false
    // Живёт ли сейчас canvas/bgDiv в DOM полноэкранного плеера и крутится ли rAF-цикл.
    // false — фон открепллён (плеер свёрнут из fullscreen), но экземпляр, WebGL-контекст,
    // шейдеры и блобы НЕ уничтожены — см. detach()/attach().
    private isAttached = false

    private fpsElement: HTMLDivElement | null = null
    private fpsFrames = 0
    private fpsLastSampleTime = 0

    private backgroundColor: string = INITIAL_BACKGROUND_COLOR
    private targetBackgroundColor: string = INITIAL_BACKGROUND_COLOR
    private backgroundMix: number = 1
    // Сдвиг фазы для фона — повторяет формулу блобов (i / count) * PALETTE_WAVE_SPREAD.
    // Фон не имеет индекса i, поэтому берём середину волны (медиану colorOffset блобов).
    // Благодаря этому кривая бленда фона — одна из семейства кривых блобов:
    // общий старт (colorMix=0), общий финиш (colorMix=1), одна и та же smoothstep-форма.
    private backgroundColorOffset: number = 0

    private coverRequestId = 0
    private lastAppliedSrc: string | null = null
    private coverDebounceTimer: number | null = null
    private pendingCoverSrc: string | null = null
    private lastAppliedTrackId: string | null = null

    // Источник палитры: 'cover' (обложка) / 'derivedColors' (акцентные цвета трека из player API).
    // Если usingJsonPalette=true — applyCover/loadCover игнорируются,
    // TrackColorsWatcher применяет палитру от derivedColors при смене track.id.
    private usingJsonPalette = false
    private jsonPoller: TrackColorsWatcher | null = null
    private lastJsonTrackId: string | null = null
    private lastPaletteUpdateTime: number = 0

    // Источник, для которого сейчас реально запущены поллер/observer (см.
    // applyPaletteFromSource). Нужен, чтобы отличить настоящую смену режима
    // от повторного вызова requestPaletteRefresh() без смены источника —
    // иначе каждый такой вызов сбрасывал бы lastJsonTrackId/lastAppliedTrackId
    // и палитра переприменялась бы по несколько раз на одну смену трека.
    private activePaletteSource: string | null = null

    // Последний узел poster-content, на который навешан coverObserver.
    // Позволяет делать observeCover() идемпотентным: повторный вызов с тем же
    // узлом ничего не пересоздаёт.
    private observedPosterRoot: Element | null = null

    constructor(container: HTMLElement, initialSettings?: Partial<AddonRuntimeSettings>) {
        this.container = container

        // --- Фоновый div (должен идти первым в DOM, чтобы canvas рендерился поверх) ---
        this.bgDiv = document.createElement('div')
        this.bgDiv.className = 'c2a-bg-div'
        // Инлайн-стили, чтобы div заполнял контейнер независимо от состояния styles.css.
        Object.assign(this.bgDiv.style, {
            position: 'absolute',
            inset: '0',
            pointerEvents: 'none',
        } satisfies Partial<CSSStyleDeclaration>)

        // --- WebGL2 canvas ---
        this.canvas = document.createElement('canvas')
        this.canvas.className = 'c2a-canvas-bg'
        // Инлайн-позиционирование, как у bgDiv: холст должен лежать поверх
        // подложки, даже если CSS аддона не применился.
        Object.assign(this.canvas.style, {
            position: 'absolute',
            inset: '0',
            pointerEvents: 'none',
        } satisfies Partial<CSSStyleDeclaration>)
        // alpha:true → прозрачный очищающий цвет, чтобы фон bgDiv просвечивал;
        // premultipliedAlpha:false → straight alpha — проще математика смешивания.
        const gl = this.canvas.getContext('webgl2', {
            alpha: true,
            premultipliedAlpha: false,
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

        if (initialSettings) {
            this.settings = { ...DEFAULT_RUNTIME_SETTINGS, ...initialSettings }
        }

        if (!this.settings.enabled) {
            this.disabled = true
            log('background disabled by setting')
            return
        }

        // Сначала bgDiv, сразу за ним — canvas: при равных z-index холст
        // оказывается поверх подложки даже без styles.css.
        this.insertLayers()
        this.container.classList.add('canvas-mode')

        this.initGL()
        this.applyCanvasFilter(this.effectiveFilter(this.settings))
        this.createFpsElement()
        this.resize()
        this.startAnimation()

        if (typeof ResizeObserver !== 'undefined') {
            this.resizeObserver = new ResizeObserver(() => this.resize())
            this.resizeObserver.observe(this.container)
        } else {
            window.addEventListener('resize', this.onWindowResize)
        }

        const initialDominant = dominantBgFromPalette(FALLBACK_PALETTE, this.settings.bgLightness)
        this.applyPalette(FALLBACK_PALETTE, initialDominant)

        this.applyPaletteFromSource()

        log('background attached to', container)
        this.currentBlobSpeed = this.settings.blobSpeed
        this.subscribePlayer()

        this.isAttached = true
    }

    // Play/pause: на паузе блобы плавно замедляются до BLOB_PAUSE_SPEED,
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

        const vert = this.compileShader(gl.VERTEX_SHADER, VERT_SRC)
        const frag = this.compileShader(gl.FRAGMENT_SHADER, FRAG_SRC)

        const program = gl.createProgram()
        if (!program) throw new Error('gl.createProgram() returned null')
        gl.attachShader(program, vert)
        gl.attachShader(program, frag)
        gl.linkProgram(program)

        if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
            const info = gl.getProgramInfoLog(program)
            gl.deleteProgram(program)
            throw new Error(`Shader link failed: ${info}`)
        }

        // Шейдеры уже вкомпилированы в программу; держать их отдельно не нужно.
        gl.deleteShader(vert)
        gl.deleteShader(frag)

        this.program = program

        // --- Геометрия единичного квадрата (triangle-strip quad, 4 вершины) ---
        //   (-1,-1)  (1,-1)
        //   (-1, 1)  (1, 1)
        const positions = new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1])

        const buf = gl.createBuffer()
        if (!buf) throw new Error('gl.createBuffer() returned null')
        this.positionBuffer = buf

        const vao = gl.createVertexArray()
        if (!vao) throw new Error('gl.createVertexArray() returned null')
        this.vao = vao

        gl.bindVertexArray(vao)
        gl.bindBuffer(gl.ARRAY_BUFFER, buf)
        gl.bufferData(gl.ARRAY_BUFFER, positions, gl.STATIC_DRAW)

        const aUnitPos = gl.getAttribLocation(program, 'a_unitPos')
        gl.enableVertexAttribArray(aUnitPos)
        gl.vertexAttribPointer(aUnitPos, 2, gl.FLOAT, false, 0, 0)

        gl.bindVertexArray(null)
        gl.bindBuffer(gl.ARRAY_BUFFER, null)

        // --- Кэшируем локации юниформов ---
        const loc = (name: string): WebGLUniformLocation => {
            const l = gl.getUniformLocation(program, name)
            if (!l) log(`initGL: юниформ "${name}" не найден — возможно, шейдер его оптимизировал`)
            return l!
        }
        this.uResolution = loc('u_resolution')
        this.uRotation = loc('u_rotation')
        this.uBlobCenter = loc('u_blobCenter')
        this.uBlobRadius = loc('u_blobRadius')
        this.uColor = loc('u_color')
        this.uPrevColor = loc('u_prevColor')
        this.uBlendT = loc('u_blendT')
        this.uTime = loc('u_time')
        this.uAspect = loc('u_aspect')
        this.uWarp = loc('u_warp')
        this.uFlow = loc('u_flow')
        this.uSaturation = loc('u_saturation')
        this.uHighlight = loc('u_highlight')

        // Один раз задаём дефолтные значения «шейдерных» юниформов.
        // u_time/u_aspect обновляются каждый кадр; остальные — на лету из applySettings(),
        // но начальные значения нужны на первом кадре до applySettings().
        gl.useProgram(program)
        gl.uniform1f(this.uTime, 0)
        gl.uniform1f(this.uAspect, 1)
        gl.uniform1f(this.uWarp, BLOB_WARP_DEFAULT)
        gl.uniform1f(this.uFlow, BLOB_FLOW_DEFAULT)
        gl.uniform1f(this.uSaturation, BLOB_SATURATION_DEFAULT)
        gl.uniform1f(this.uHighlight, BLOB_HIGHLIGHT_DEFAULT)
        gl.useProgram(null)

        this.initSilkGL()
    }

    // Программа режима «Шёлк». Собирается всегда, чтобы режим можно было
    // переключать в настройках без пересоздания WebGL-контекста.
    private initSilkGL(): void {
        const gl = this.gl
        const program = this.linkProgram(SILK_VERT_SRC, SILK_FRAG_SRC)
        this.silkProgram = program

        // Один треугольник, перекрывающий весь экран (дешевле двух треугольников quad'а).
        const buf = gl.createBuffer()
        if (!buf) throw new Error('gl.createBuffer() returned null')
        this.silkBuffer = buf
        const vao = gl.createVertexArray()
        if (!vao) throw new Error('gl.createVertexArray() returned null')
        this.silkVao = vao

        gl.bindVertexArray(vao)
        gl.bindBuffer(gl.ARRAY_BUFFER, buf)
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW)
        const aPos = gl.getAttribLocation(program, 'a_pos')
        gl.enableVertexAttribArray(aPos)
        gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0)
        gl.bindVertexArray(null)
        gl.bindBuffer(gl.ARRAY_BUFFER, null)

        const loc = (name: string): WebGLUniformLocation => {
            const l = gl.getUniformLocation(program, name)
            if (!l) log(`initSilkGL: юниформ "${name}" не найден — возможно, шейдер его оптимизировал`)
            return l!
        }
        this.silkU = {
            res: loc('u_res'),
            time: loc('u_time'),
            mix: loc('u_mix'),
            flow: loc('u_flow'),
            fold: loc('u_fold'),
            sat: loc('u_sat'),
            lum: loc('u_lum'),
            pal: loc('u_pal'),
            prev: loc('u_prev'),
        }
    }

    private linkProgram(vertSrc: string, fragSrc: string): WebGLProgram {
        const gl = this.gl
        const vert = this.compileShader(gl.VERTEX_SHADER, vertSrc)
        const frag = this.compileShader(gl.FRAGMENT_SHADER, fragSrc)
        const program = gl.createProgram()
        if (!program) throw new Error('gl.createProgram() returned null')
        gl.attachShader(program, vert)
        gl.attachShader(program, frag)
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

    // Вставляет подложку и холст в начало контейнера в порядке bgDiv → canvas.
    private insertLayers(): void {
        this.container.insertBefore(this.bgDiv, this.container.firstChild)
        this.container.insertBefore(this.canvas, this.bgDiv.nextSibling)
    }

    private get isSilk(): boolean {
        return this.settings.renderMode === RENDER_MODE_SILK
    }

    // Итоговый CSS-фильтр холста. «Кружки» размываются на blobBlur px,
    // «Шёлк» не размывается: blur() стёр бы складки. Пользовательский фильтр
    // (уже без blur) добавляется в обоих режимах.
    private effectiveFilter(settings: AddonRuntimeSettings): string {
        const blur = settings.renderMode === RENDER_MODE_SILK || settings.blobBlur <= 0 ? '' : `blur(${settings.blobBlur}px)`
        return [blur, settings.filter].filter(Boolean).join(' ')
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
        this.container.classList.remove('canvas-mode')
        this.unsubscribePlayer?.()
        this.unsubscribePlayer = null

        // Освобождаем WebGL-ресурсы (одного удаления canvas недостаточно, чтобы освободить память GPU).
        if (!this.disabled) {
            const gl = this.gl
            gl.deleteProgram(this.program)
            gl.deleteVertexArray(this.vao)
            gl.deleteBuffer(this.positionBuffer)
            gl.deleteProgram(this.silkProgram)
            gl.deleteVertexArray(this.silkVao)
            gl.deleteBuffer(this.silkBuffer)
            // Явно теряем контекст — гарантирует очистку со стороны GPU.
            gl.getExtension('WEBGL_lose_context')?.loseContext()
        }

        this.bgDiv.remove()
        this.canvas.remove()

        if (this.fpsElement) {
            this.fpsElement.remove()
            this.fpsElement = null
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
    // шейдеров, блобов и палитры. Останавливает rAF-цикл (главная экономия ресурсов —
    // без него не тратится время ни на updateBlobs(), ни на draw()), останавливает
    // JSON-поллер и cover-observer (не нужны, пока фон не виден), но оставляет
    // canvas/bgDiv/fpsElement в памяти (просто вынутыми из DOM), чтобы attach()
    // мог мгновенно вернуть их обратно без повторной инициализации WebGL2.
    detach(): void {
        if (this.disabled) return
        if (!this.isAttached) return

        this.stopAnimation()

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
        this.bgDiv.remove()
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
    // переиспользуя уже созданные canvas/WebGL-контекст/шейдеры/блобы — без единого
    // gl.createProgram()/gl.createBuffer() и без recreateBlobs(). Возобновляет rAF-цикл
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
        // из-за чего lastJsonTrackId/lastAppliedTrackId сбрасывались на каждый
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
        this.lastAppliedTrackId = null
        this.lastPaletteUpdateTime = 0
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
        this.lastJsonTrackId = update.id
        log(`applyTrackUpdate: новый track.id="${update.id}", применяем палитру (source=${source})`)
        const palette =
            source === PALETTE_SOURCE_MIXED ? mixDerivedWithCover(update.colors, this.coverTopPalette) : expandDerivedPalette(update.colors)
        const dominant = dominantBgFromPalette(palette, this.settings.bgLightness)
        this.basePalette = palette
        this.applyPalette(palette, dominant, update.id)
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

        // Размер буфера рендера: CSS-размер × renderScale. DPR не учитываем —
        // картинка всё равно размыта CSS-фильтром, а браузер растягивает маленький
        // буфер до CSS-размера с билинейной фильтрацией. Это главная экономия GPU:
        // при renderScale=0.35 шейдер считает ~8× меньше пикселей, чем при 1,
        // и ~30× меньше, чем при прежнем рендере в физическом разрешении на DPR 2.
        // «Шёлк» не размывается фильтром, и дробное растяжение маленького буфера
        // даёт на нём ступеньки. Поэтому буфер в родном разрешении экрана, а на
        // экранах ≥1.5× — ровно вдвое меньше, чтобы растяжение было целым.
        const dpr = window.devicePixelRatio || 1
        const scale = this.isSilk ? (dpr < 1.5 ? dpr : dpr / 2) : this.settings.renderScale
        const physW = Math.max(1, Math.round(width * scale))
        const physH = Math.max(1, Math.round(height * scale))

        // CSS-размеры (style.width/height) дешёвые и не влияют на WebGL-буфер —
        // обновляем их всегда, безусловно.
        this.canvas.style.width = width + 'px'
        this.canvas.style.height = height + 'px'
        this.bgDiv.style.width = width + 'px'
        this.bgDiv.style.height = height + 'px'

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

            // Viewport WebGL в физических пикселях; шейдер оперирует CSS-пикселями
            // (u_resolution задаётся в CSS-пикселях), так что DPR прозрачен для логики блобов.
            gl.viewport(0, 0, physW, physH)

            // Сразу перерисовываем кадр синхронно, не дожидаясь следующего тика
            // requestAnimationFrame — иначе между очисткой буфера выше и следующим
            // draw() браузер может отрисовать полностью прозрачный канвас, что и
            // выглядит как мерцание при resize.
            if (!this.disabled) {
                this.draw(this.lastTime || performance.now())
            }
        }

        // Обновляем CSS-фильтр только если он реально изменился (см. applyCanvasFilter).
        this.applyCanvasFilter(this.effectiveFilter(this.settings))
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
        const loop = (time: number): void => {
            this.rafId = requestAnimationFrame(loop)
            // Ограничение FPS: rAF вызывается на частоте монитора, лишние тики
            // пропускаем без рендера. Допуск 1 мс — чтобы на 60 Гц при лимите 60
            // не терять кадры из-за дрожания таймстемпов rAF.
            const maxFps = this.settings.maxFps
            if (maxFps > 0 && this.lastFrameTime !== 0) {
                const minInterval = 1000 / maxFps
                const elapsed = time - this.lastFrameTime
                if (elapsed < minInterval - 1) return
                // Привязываемся к сетке интервалов, чтобы не накапливать дрейф.
                this.lastFrameTime = time - (elapsed % minInterval)
            } else {
                this.lastFrameTime = time
            }
            const dt = this.lastTime === 0 ? 16 : time - this.lastTime
            this.lastTime = time
            this.lastDt = dt
            this.updateBlobs(dt)
            this.draw(time)
            this.tickFps(time)
        }
        this.rafId = requestAnimationFrame(loop)
    }

    // Останавливает rAF-цикл, не трогая WebGL-ресурсы/блобы/палитру — используется
    // при detach(), чтобы не тратить CPU/GPU на рендер блобов, пока полноэкранный
    // плеер закрыт. startAnimation() позже продолжит с того же состояния.
    private stopAnimation(): void {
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
        el.textContent = '— FPS'
        el.style.display = this.settings.showFps ? 'block' : 'none'
        this.container.appendChild(el)
        this.fpsElement = el
        this.fpsFrames = 0
        this.fpsLastSampleTime = 0
    }

    private tickFps(time: number): void {
        if (!this.fpsElement) return
        this.fpsFrames += 1
        if (this.fpsLastSampleTime === 0) {
            this.fpsLastSampleTime = time
            return
        }
        const elapsed = time - this.fpsLastSampleTime
        if (elapsed < FPS_UPDATE_INTERVAL_MS) return
        const fps = (this.fpsFrames * 1000) / elapsed
        this.fpsElement.textContent = `${Math.round(fps)} FPS`
        this.fpsFrames = 0
        this.fpsLastSampleTime = time
    }

    // -------------------------------------------------------------------------
    // Управление блобами
    // -------------------------------------------------------------------------

    private createBlobs(colors: string[]): void {
        this.blobs = []
        const isMobile = window.innerWidth < MOBILE_BREAKPOINT_PX
        const minCount = this.settings.blobCountMin
        const maxCount = minCount * 2
        const count = isMobile ? minCount : Math.max(minCount, Math.min(maxCount, Math.floor(window.innerWidth / BLOB_COUNT_DIVISOR_PX)))

        const width = this.container.clientWidth || window.innerWidth
        const height = this.container.clientHeight || window.innerHeight

        const radiusRange = BLOB_RADIUS_MAX - BLOB_RADIUS_MIN
        const orbitRange = BLOB_ORBIT_MAX - BLOB_ORBIT_MIN
        const speedScale = this.settings.blobSpeed
        const driftMin = BLOB_SPEED_DRIFT_MIN * speedScale
        const driftMax = BLOB_SPEED_DRIFT_MAX * speedScale
        const pulseMin = BLOB_SPEED_PULSE_MIN * speedScale
        const pulseMax = BLOB_SPEED_PULSE_MAX * speedScale
        const driftRange = driftMax - driftMin
        const pulseRange = pulseMax - pulseMin

        for (let i = 0; i < count; i++) {
            const color = colors[i % colors.length]
            this.blobs.push({
                color,
                targetColor: color,
                baseX: Math.random() * width,
                baseY: Math.random() * height,
                radius: BLOB_RADIUS_MIN + Math.random() * radiusRange,
                currentRadius: BLOB_RADIUS_INITIAL,
                orbitX: BLOB_ORBIT_MIN + Math.random() * orbitRange,
                orbitY: BLOB_ORBIT_MIN + Math.random() * orbitRange,
                phaseX: Math.random() * Math.PI * 2,
                phaseY: Math.random() * Math.PI * 2,
                speedX: driftMin + Math.random() * driftRange,
                speedY: driftMin + Math.random() * driftRange,
                pulsePhase: Math.random() * Math.PI * 2,
                pulseSpeed: pulseMin + Math.random() * pulseRange,
                colorMix: 1,
                colorOffset: (i / count) * PALETTE_WAVE_SPREAD,
            })
        }
        log(`created ${this.blobs.length} blobs from palette (speedScale=${speedScale})`, colors)
    }

    // Публичный API (вынесен также в window.rescaleBlobSpeed(), см. main.tsx). Плавно переводит скорость дрейфа/пульсации уже существующих блобов
    // от текущего эффективного значения к newSpeedScale за durationMs миллисекунд,
    // БЕЗ пересоздания блобов: позиции, цвета, фазы и радиусы остаются прежними,
    // масштабируются только speedX/speedY/pulseSpeed.
    //
    // durationMs необязателен — по умолчанию DEFAULT_BLOB_SPEED_TRANSITION_MS.
    // durationMs=0 (или отрицательное) применяет новую скорость мгновенно, как
    // раньше делала эта функция.
    public rescaleBlobSpeed(newSpeedScale: number, durationMs: number = DEFAULT_BLOB_SPEED_TRANSITION_MS): void {
        if (!Number.isFinite(newSpeedScale) || newSpeedScale <= 0) {
            log(`rescaleBlobSpeed: некорректное значение newSpeedScale=${newSpeedScale}, отмена`)
            return
        }
        if (this.blobs.length === 0) {
            log('rescaleBlobSpeed: блобов ещё нет, менять нечего')
            return
        }

        const safeDuration = Number.isFinite(durationMs) ? Math.max(0, durationMs) : DEFAULT_BLOB_SPEED_TRANSITION_MS
        const fromSpeed = this.currentBlobSpeed > 0 ? this.currentBlobSpeed : newSpeedScale

        if (fromSpeed === newSpeedScale) {
            this.speedTransitionActive = false
            return
        }

        if (safeDuration === 0) {
            this.applyBlobSpeedScale(fromSpeed, newSpeedScale)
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
    // из updateBlobs() каждый кадр. На каждом шаге вычисляет промежуточную целевую
    // скорость по smoothstep-кривой и применяет её через applyBlobSpeedScale() —
    // это даёт плавное ускорение/замедление без скачков между кадрами.
    private advanceSpeedTransition(dt: number): void {
        if (!this.speedTransitionActive) return

        this.speedTransitionElapsedMs += dt
        const t = clampNumber(this.speedTransitionElapsedMs / this.speedTransitionDurationMs, 0, 1)
        const eased = t * t * (3 - 2 * t) // smoothstep
        const frameTargetSpeed = lerp(this.speedTransitionFrom, this.speedTransitionTo, eased)

        this.applyBlobSpeedScale(this.currentBlobSpeed, frameTargetSpeed)

        if (t >= 1) {
            this.speedTransitionActive = false
        }
    }

    // Собственно масштабирование speedX/speedY/pulseSpeed существующих блобов —
    // пропорционально отношению нового и старого значения speedScale. Не трогает
    // накопленные фазы, позиции, цвета и радиусы блобов.
    private applyBlobSpeedScale(oldSpeedScale: number, newSpeedScale: number): void {
        if (!Number.isFinite(newSpeedScale) || newSpeedScale <= 0) return
        if (!Number.isFinite(oldSpeedScale) || oldSpeedScale <= 0) return
        if (oldSpeedScale === newSpeedScale) return

        const ratio = newSpeedScale / oldSpeedScale
        for (const blob of this.blobs) {
            blob.speedX *= ratio
            blob.speedY *= ratio
            blob.pulseSpeed *= ratio
        }
        this.currentBlobSpeed = newSpeedScale
    }

    private updatePalette(colors: string[], trackId?: string | null): void {
        if (trackId && trackId === this.lastAppliedTrackId) {
            log(`updatePalette: пропуск повторного вызова для trackId="${trackId}" (палитра уже применена)`)
            return
        }
        const now = Date.now()
        if (now - this.lastPaletteUpdateTime < 100) {
            log(`updatePalette: пропуск обновления (прошло ${now - this.lastPaletteUpdateTime}мс < 1000мс)`)
            return
        }
        if (this.blobs.length === 0 || colors.length === 0) return
        // Подбираем для каждого блоба ближайший новый цвет по евклидову расстоянию в RGB
        // (тот же алгоритм, что в исходной 2D-версии).
        const initialTargets = this.blobs.map((_, i) => colors[i % colors.length])
        const initialRgb = initialTargets.map(hex => hexToRgb(hex))
        const newRgb = colors.map(hex => hexToRgb(hex))
        const used = new Array<boolean>(newRgb.length).fill(false)

        this.blobs.forEach((blob, i) => {
            let bestIdx = -1
            let bestDist = Number.POSITIVE_INFINITY

            for (let j = 0; j < newRgb.length; j++) {
                if (used[j]) continue
                const dr = newRgb[j].r - initialRgb[i].r
                const dg = newRgb[j].g - initialRgb[i].g
                const db = newRgb[j].b - initialRgb[i].b
                const dist = dr * dr + dg * dg + db * db
                if (dist < bestDist) {
                    bestDist = dist
                    bestIdx = j
                }
            }

            if (bestIdx === -1) {
                bestIdx = i % newRgb.length
            }
            used[bestIdx] = true

            const newTargetColor = colors[bestIdx]

            // Если переход уже шёл — фиксируем его перед запуском нового,
            // чтобы не хранить «предыдущий предыдущего» цвет.
            if (blob.colorMix < 1) {
                blob.color = blob.targetColor
                blob.colorMix = 1
                if (newTargetColor === blob.color) {
                    blob.targetColor = newTargetColor
                    return
                }
            } else if (newTargetColor === blob.targetColor) {
                return // уже целимся в нужный цвет, делать нечего
            }

            if (newTargetColor === blob.color) {
                blob.targetColor = newTargetColor
                return // цвет уже совпадает, переход не нужен
            }

            // Запускаем новый переход: blob.color — «от», newTargetColor — «к».
            // Объекты текстур не нужны — фрагментный шейдер lerp'ит между двумя цветами.
            blob.targetColor = newTargetColor
            blob.colorMix = 0
        })
        if (trackId) {
            this.lastAppliedTrackId = trackId
        }
        this.lastPaletteUpdateTime = Date.now()
        log('palette updated', colors)
    }

    // -------------------------------------------------------------------------
    // Цветовая математика (без изменений относительно 2D-версии)
    // -------------------------------------------------------------------------

    private get effectiveFadeMs(): number {
        const fade = this.settings.paletteFadeMs
        if (fade <= 0) return 0.001
        return fade / Math.max(0.01, this.settings.paletteBlendSpeed)
    }

    private shuffle<T>(arr: T[]): void {
        for (let i = arr.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1))
            const tmp = arr[i]
            arr[i] = arr[j]
            arr[j] = tmp
        }
    }

    // -------------------------------------------------------------------------
    // Извлечение цветов (без изменений — всё ещё использует 2D-canvas для чтения пикселей)
    // -------------------------------------------------------------------------

    private extractColors(img: HTMLImageElement): string[] {
        const c = document.createElement('canvas')
        const x = c.getContext('2d')
        if (!x) {
            log('extractColors: 2d context unavailable, using fallback palette')
            return FALLBACK_PALETTE
        }
        try {
            const W = img.naturalWidth || COVER_DEFAULT_SIZE_PX
            const H = img.naturalHeight || COVER_DEFAULT_SIZE_PX
            c.width = W
            c.height = H
            x.drawImage(img, 0, 0, W, H)
            const data = x.getImageData(0, 0, W, H).data
            const totalPixels = W * H
            const step = Math.max(1, Math.floor(Math.sqrt(totalPixels / COVER_SAMPLE_TARGET_COUNT)))

            const cells: { r: number; g: number; b: number; weight: number }[] = []
            for (let py = 0; py < H; py += step) {
                for (let px = 0; px < W; px += step) {
                    const idx = (py * W + px) * 4
                    cells.push({ r: data[idx], g: data[idx + 1], b: data[idx + 2], weight: step * step })
                }
            }

            if (cells.length === 0) return FALLBACK_PALETTE

            this.shuffle(cells)

            const MERGE_DIST_SQ = CLUSTER_MERGE_RGB_DIST * CLUSTER_MERGE_RGB_DIST
            type Cluster = { r: number; g: number; b: number; weight: number }
            const clusters: Cluster[] = []

            for (const cell of cells) {
                let bestIdx = -1
                let bestDist = Number.POSITIVE_INFINITY
                for (let i = 0; i < clusters.length; i++) {
                    const dr = clusters[i].r - cell.r
                    const dg = clusters[i].g - cell.g
                    const db = clusters[i].b - cell.b
                    const dist = dr * dr + dg * dg + db * db
                    if (dist < MERGE_DIST_SQ && dist < bestDist) {
                        bestDist = dist
                        bestIdx = i
                    }
                }
                if (bestIdx === -1) {
                    clusters.push({ r: cell.r, g: cell.g, b: cell.b, weight: cell.weight })
                } else {
                    const cl = clusters[bestIdx]
                    const total = cl.weight + cell.weight
                    cl.r = (cl.r * cl.weight + cell.r * cell.weight) / total
                    cl.g = (cl.g * cl.weight + cell.g * cell.weight) / total
                    cl.b = (cl.b * cl.weight + cell.b * cell.weight) / total
                    cl.weight = total
                }
            }

            clusters.sort((a, b) => b.weight - a.weight)

            const colors = clusters.slice(0, EXTRACTED_PALETTE_SIZE).map(cl => rgbToHex(Math.round(cl.r), Math.round(cl.g), Math.round(cl.b)))
            log('extracted colors from cover', colors)
            return colors
        } catch (err) {
            log('extractColors: failed to read pixels (likely cross-origin), using fallback palette', err)
            return FALLBACK_PALETTE
        }
    }

    // -------------------------------------------------------------------------
    // Применение палитры
    // -------------------------------------------------------------------------

    private applyPalette(colors: string[], dominant?: string, trackId?: string | null): void {
        const wasEmpty = this.blobs.length === 0
        this.setSilkPalette(colors, wasEmpty)
        if (wasEmpty) {
            this.createBlobs(colors)
            if (trackId) this.lastAppliedTrackId = trackId
        } else {
            this.updatePalette(colors, trackId)
        }

        if (dominant) {
            if (wasEmpty) {
                this.backgroundColor = dominant
                this.targetBackgroundColor = dominant
                this.backgroundMix = 1
                this.backgroundColorOffset = 0
            } else if (dominant !== this.targetBackgroundColor) {
                this.backgroundColor = this.targetBackgroundColor
                this.targetBackgroundColor = dominant
                this.backgroundMix = 0
                // Синхронизируем кривую фона с волной блобов: фон стартует
                // и финиширует одновременно с ними, по той же smoothstep-форме.
                this.backgroundColorOffset = computeBgColorOffset(colors.length)
            }
        }
    }

    // Готовит палитру для «Шёлка»: 6 цветов, отсортированных от тёмного к светлому
    // (шейдер проходит их как градиент). Текущий видимый цвет становится
    // «предыдущей» палитрой, и переход идёт от него — без скачка, даже если
    // прошлый переход ещё не закончился.
    private setSilkPalette(colors: string[], instant: boolean): void {
        if (colors.length === 0) return
        const rgb: [number, number, number][] = []
        const lifted = liftSilkPalette(colors, SILK_MIN_LIGHTNESS)
        for (let i = 0; i < SILK_PALETTE_SIZE; i++) rgb.push(hexToRgbFloat(lifted[i % lifted.length]))
        const luma = (c: [number, number, number]): number => c[0] * 0.2126 + c[1] * 0.7152 + c[2] * 0.0722
        rgb.sort((a, b) => luma(a) - luma(b))
        const next = new Float32Array(rgb.flat())

        if (instant) {
            this.silkPal.set(next)
            this.silkPrev.set(next)
            this.silkMix = 1
            return
        }
        if (next.every((v, i) => v === this.silkPal[i])) return

        const m = this.silkMix * this.silkMix * (3 - 2 * this.silkMix)
        for (let i = 0; i < this.silkPrev.length; i++) {
            this.silkPrev[i] = lerp(this.silkPrev[i], this.silkPal[i], m)
        }
        this.silkPal.set(next)
        this.silkMix = 0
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
            const base = this.extractColors(corsImage)
            this.basePalette = base
            this.coverTopPalette = base.slice(0, 2)
            const dominant = dominantBgFromPalette(base, this.settings.bgLightness)
            this.applyPalette(base, dominant)
            this.lastAppliedSrc = src
        }
        corsImage.onerror = () => {
            if (requestId !== this.coverRequestId) {
                log(`loadCover.onerror: requestId=${requestId} устарел (текущий=${this.coverRequestId}), ошибка игнорируется`)
                return
            }
            log(`applyCover: CORS load failed for ${src}, using fallback palette`)
            this.basePalette = [...FALLBACK_PALETTE]
            this.coverTopPalette = FALLBACK_PALETTE.slice(0, 2)
            const dominant = dominantBgFromPalette(FALLBACK_PALETTE, this.settings.bgLightness)
            this.applyPalette(FALLBACK_PALETTE, dominant)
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
            log(`applySettings: fps counter ${next.showFps ? 'shown' : 'hidden'}`)
        }

        if (this.effectiveFilter(next) !== this.effectiveFilter(prev)) {
            this.applyCanvasFilter(this.effectiveFilter(next))
            log(`applySettings: filter changed → ${this.effectiveFilter(next) || '(нет)'}`)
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

        const bgChanged = next.bgLightness !== prev.bgLightness
        if (bgChanged && this.basePalette.length > 0) {
            // Пересчитываем доминирующий цвет от той же палитры — пользователь меняет
            // только интенсивность приглушения, оттенок должен сохраниться.
            const currentHex = this.targetBackgroundColor
            const currentPalette = this.basePalette
            const recomputed = dominantBgFromPalette(currentPalette, next.bgLightness)
            this.backgroundColor = currentHex
            this.targetBackgroundColor = recomputed
            this.backgroundMix = 0
            // Та же синхронизация с волной блобов, что и в applyPalette.
            this.backgroundColorOffset = computeBgColorOffset(currentPalette.length)
            log(`applySettings: bgLightness changed → ${next.bgLightness} (new bg=${recomputed})`)
        }

        const blobCountChanged = next.blobCountMin !== prev.blobCountMin
        const blobSpeedChanged = next.blobSpeed !== prev.blobSpeed
        const paletteSourceChanged = next.paletteSource !== prev.paletteSource

        // Шейдерные эффекты (warp/flow/saturation/highlight) обновляются «на лету»
        // через uniform1f — никакой recompile шейдера и recreateBlobs() не нужен.
        if (this.program && !this.disabled) {
            const gl = this.gl
            gl.useProgram(this.program)
            if (next.warp !== prev.warp) {
                gl.uniform1f(this.uWarp, next.warp)
                log(`applySettings: warp → ${next.warp}`)
            }
            if (next.flow !== prev.flow) {
                gl.uniform1f(this.uFlow, next.flow)
                log(`applySettings: flow → ${next.flow}`)
            }
            if (next.saturation !== prev.saturation) {
                gl.uniform1f(this.uSaturation, next.saturation)
                log(`applySettings: saturation → ${next.saturation}`)
            }
            if (next.highlight !== prev.highlight) {
                gl.uniform1f(this.uHighlight, next.highlight)
                log(`applySettings: highlight → ${next.highlight}`)
            }
            gl.useProgram(null)
        }

        // blobSpeed меняем «на лету» через rescaleBlobSpeed — ДО перезаписи
        // this.settings, т.к. методу нужны и старое, и новое значение.

        if (blobSpeedChanged && !blobCountChanged && this.blobs.length > 0 && this.isPlayerPlaying()) {
            this.rescaleBlobSpeed(next.blobSpeed)
        }

        this.settings = next

        if ((next.renderScale !== prev.renderScale || next.renderMode !== prev.renderMode) && !this.disabled) {
            // resize() читает this.settings.renderScale, поэтому вызывается после
            // сохранения next. Буфер пересоздаётся только при смене физического размера.
            this.resize()
            log(`applySettings: renderMode=${next.renderMode}, renderScale → ${next.renderScale} (буфер ${this.lastPhysWidth}x${this.lastPhysHeight})`)
        }

        if (blobCountChanged && this.blobs.length > 0) {
            this.recreateBlobs()
            log(`applySettings: blobs recreated (countMin=${next.blobCountMin}, speed=${next.blobSpeed})`)
        }

        // Смена источника палитры — переключаем режим: останавливаем поллер/observer
        // (где не нужно) и запускаем заново под новый режим. Палитра подгружается
        // сразу же, без ожидания следующего события.
        if (paletteSourceChanged && !this.disabled) {
            log(`applySettings: paletteSource changed: "${prev.paletteSource}" → "${next.paletteSource}", переключаем режим`)
            this.applyPaletteFromSource(true)
        }
    }

    // Объединяет внутренний blur для смягчения блобов и опциональный CSS-фильтр,
    // заданный пользователем, в одно значение `filter` на элементе canvas.
    //
    // Заменяет исходный подход с ctx.filter:
    //   - Канвас имеет ПРОЗРАЧНЫЙ фон (WebGL очищается в α=0).
    //   - Цвет фона хранится в bgDiv позади canvas и не подвержен blur'у.
    //   - CSS-blur на canvas визуально смягчает только пиксели блобов.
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

    // Пересоздаёт блобы с новыми настройками числа/скорости, сохраняя текущую палитру.
    private recreateBlobs(): void {
        const palette = this.basePalette.length > 0 ? this.basePalette : FALLBACK_PALETTE
        log(`recreateBlobs: пересоздаём блобы, используем ${this.basePalette.length > 0 ? 'сохранённую basePalette' : 'FALLBACK_PALETTE'}`)
        this.createBlobs(palette)
        // Все блобы стартуют в стабильном состоянии (без незавершённых переходов).
        for (const blob of this.blobs) {
            blob.colorMix = 1
            blob.color = blob.targetColor
        }
    }

    // -------------------------------------------------------------------------
    // Обновление состояния за кадр
    // -------------------------------------------------------------------------
    private updateBlobs(dt: number): void {
        this.animationTime += dt
        this.advanceSpeedTransition(dt)
        this.silkTime += (dt / 1000) * this.currentBlobSpeed * SILK_TIME_SCALE
        if (this.silkMix < 1) this.silkMix = Math.min(1, this.silkMix + dt / this.effectiveFadeMs)
        const width = this.container.clientWidth || window.innerWidth
        const height = this.container.clientHeight || window.innerHeight
        const fadeMs = this.effectiveFadeMs

        for (const blob of this.blobs) {
            blob.baseX = Math.min(Math.max(blob.baseX, 0), width)
            blob.baseY = Math.min(Math.max(blob.baseY, 0), height)

            // Фазы дрейфа/пульсации — накопительные (растут на dt*speed каждый кадр),
            // а НЕ пересчитываются от абсолютного this.animationTime. Это критично
            // для rescaleBlobSpeed(): при изменении speedX/speedY/pulseSpeed «на лету»
            // накопленное значение фазы не трогается — меняется только скорость её
            // дальнейшего роста, поэтому блоб плавно ускоряется/замедляется, а не
            // «телепортируется» в другую точку орбиты.
            blob.phaseX += dt * blob.speedX
            blob.phaseY += dt * blob.speedY
            blob.pulsePhase += dt * blob.pulseSpeed

            blob.currentRadius = blob.radius + Math.sin(blob.pulsePhase) * BLOB_PULSE_AMPLITUDE

            if (blob.color !== blob.targetColor) {
                blob.colorMix = Math.min(1, blob.colorMix + dt / fadeMs)
                if (blob.colorMix >= 1) {
                    debug(`updateBlobs: переход цвета блоба завершён (${blob.color} → ${blob.targetColor})`)
                    blob.color = blob.targetColor
                }
            }
        }
    }

    // -------------------------------------------------------------------------
    // WebGL2-рендер
    // -------------------------------------------------------------------------
    private draw(time: number): void {
        const gl = this.gl
        const width = this.container.clientWidth || window.innerWidth
        const height = this.container.clientHeight || window.innerHeight

        // --- Цвет фона (рисуется на bgDiv, не на WebGL-канвасе) ---
        // Кривая бленда фона — одна из семейства кривых блобов:
        // rawT = clamp(backgroundMix - backgroundColorOffset), затем smoothstep.
        // Пока backgroundMix < backgroundColorOffset, фон держит предыдущий цвет
        // (rawT <= 0 → blendHex = a). Это и есть синхронизация с волной блобов:
        // фон «просыпается» в середине волны и финиширует одновременно со всеми.
        if (this.backgroundColor !== this.targetBackgroundColor) {
            this.backgroundMix = Math.min(1, this.backgroundMix + this.lastDt / this.effectiveFadeMs)
            const shifted = this.backgroundMix - this.backgroundColorOffset
            const clamped = shifted < 0 ? 0 : shifted > 1 ? 1 : shifted
            const rawT = clamped * clamped * (3 - 2 * clamped) // smoothstep
            if (clamped > 0) {
                this.backgroundColor = blendHex(this.backgroundColor, this.targetBackgroundColor, rawT)
            }
            if (this.backgroundMix >= 1) this.backgroundColor = this.targetBackgroundColor
        }
        this.bgDiv.style.backgroundColor = this.backgroundColor

        if (this.isSilk) {
            this.drawSilk()
            return
        }
        // --- Очищаем WebGL-канвас в полностью прозрачный ---
        gl.clearColor(0, 0, 0, 0)
        gl.clear(gl.COLOR_BUFFER_BIT)

        // --- Смешивание: source-over (соответствует исходному ctx.globalCompositeOperation) ---
        gl.enable(gl.BLEND)
        gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA)

        gl.useProgram(this.program)
        gl.bindVertexArray(this.vao)

        // Глобальные юниформы
        gl.uniform2f(this.uResolution, width, height)
        // u_time — секунды от старта анимации, используется для анимации FBM в шейдере.
        gl.uniform1f(this.uTime, this.animationTime / 1000)
        // u_aspect — отношение сторон, чтобы круглые блобы оставались круглыми
        // на широких экранах (без этого радиальная маска вытягивается в эллипс).
        gl.uniform1f(this.uAspect, height > 0 ? width / height : 1)

        // Матрица поворота (column-major для uniformMatrix2fv):
        //   [ cos  -sin ]     col-major → [cos, sin, -sin, cos]
        //   [ sin   cos ]
        const angle = time * CANVAS_ROTATION_RAD_PER_MS
        const cos = Math.cos(angle)
        const sin = Math.sin(angle)
        gl.uniformMatrix2fv(this.uRotation, false, [cos, sin, -sin, cos])

        for (const blob of this.blobs) {
            // blob.phaseX/blob.phaseY уже накоплены с учётом dt*speed в updateBlobs() —
            // абсолютное время здесь больше не участвует (см. комментарий в updateBlobs).
            const x = blob.baseX + Math.sin(blob.phaseX) * blob.orbitX
            const y = blob.baseY + Math.cos(blob.phaseY) * blob.orbitY
            const r = blob.currentRadius

            gl.uniform2f(this.uBlobCenter, x, y)
            gl.uniform1f(this.uBlobRadius, r)

            // Смешивание цвета — повторяет исходный подход с двумя текстурами и globalAlpha:
            // u_prevColor = старый цвет (blob.color, начало перехода)
            // u_color     = новый цвет (blob.targetColor, конец перехода)
            // u_blendT    = фактор смешивания до smoothstep (0 = старый, 1 = новый)
            let blendT: number
            if (blob.color !== blob.targetColor) {
                const rawT = Math.max(0, Math.min(1, blob.colorMix - blob.colorOffset))
                blendT = rawT * rawT * (3 - 2 * rawT) // smoothstep
            } else {
                blendT = 1.0
            }

            const [pr, pg, pb] = hexToRgbFloat(blob.color)
            const [cr, cg, cb] = hexToRgbFloat(blob.targetColor)
            gl.uniform3f(this.uPrevColor, pr, pg, pb)
            gl.uniform3f(this.uColor, cr, cg, cb)
            gl.uniform1f(this.uBlendT, blendT)

            // Рисуем один quad (TRIANGLE_STRIP, 4 вершины)
            gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
        }

        gl.bindVertexArray(null)
        gl.useProgram(null)
    }

    // -------------------------------------------------------------------------
    // MutationObserver на обложку
    // -------------------------------------------------------------------------

    // Кадр «Шёлка»: один полноэкранный треугольник, непрозрачный, без смешивания.
    private drawSilk(): void {
        const gl = this.gl
        const u = this.silkU
        const s = this.settings
        gl.disable(gl.BLEND)
        gl.useProgram(this.silkProgram)
        gl.bindVertexArray(this.silkVao)
        gl.uniform2f(u.res, this.canvas.width, this.canvas.height)
        gl.uniform1f(u.time, this.silkTime)
        gl.uniform1f(u.mix, this.silkMix)
        gl.uniform1f(u.flow, s.silkFlow)
        gl.uniform1f(u.fold, s.silkFolds)
        gl.uniform1f(u.sat, s.silkSaturation)
        gl.uniform1f(u.lum, s.silkBrightness)
        gl.uniform3fv(u.pal, this.silkPal)
        gl.uniform3fv(u.prev, this.silkPrev)
        gl.drawArrays(gl.TRIANGLES, 0, 3)
        gl.bindVertexArray(null)
        gl.useProgram(null)
    }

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

// ---------------------------------------------------------------------------
// Отладка из консоли DevTools: команды c2a.*
// ---------------------------------------------------------------------------
// PulseSync запускает аддон в изолированном мире и блокирует аддоны, которые
// создают элементы <script>, поэтому функцию в основной мир страницы не
// подложить. Команды приходят через общий DOM — атрибут data-c2a-cmd на <html>:
//   document.documentElement.dataset.c2aCmd = 'trace 5'
// или JSON: {"cmd":"trace","args":[5]}. Аддон следит за атрибутом, выполняет
// команду и печатает ответ строками [Cover2Anim]. Удобную обёртку c2a
// пользователь вставляет в консоль сам (её текст печатает c2a.help и сообщение
// при запуске). Последний результат лежит JSON-ом в скрытом
// <div id="c2a-debug-result"> — обёртка отдаёт его как c2a.last.
// ---------------------------------------------------------------------------

import type { BackgroundDebugApi, CanvasBackground } from './background'
import { LOG_PREFIX } from './constants'
import { report, setLogOverride } from './log'
import type { SilkResolution } from './runtimeSettings'
import type { TraceReport } from './trace'

const QUEUE_ID = 'c2a-debug-queue'
const RESULT_ID = 'c2a-debug-result'
const MANUAL_ATTR = 'data-c2a-cmd'

type Command = {
    args: string
    help: string
    run: (bg: BackgroundDebugApi | null, args: unknown[]) => unknown
}

const num = (value: unknown, fallback: number): number => {
    const n = typeof value === 'number' ? value : parseFloat(String(value ?? ''))
    return Number.isFinite(n) ? n : fallback
}

const onOff = (value: unknown): boolean | null => {
    if (value === undefined || value === null || value === '') return null
    if (typeof value === 'boolean') return value
    return !['0', 'false', 'off', 'нет', 'выкл'].includes(String(value).toLowerCase())
}

function needBg(bg: BackgroundDebugApi | null): BackgroundDebugApi {
    if (!bg) throw new Error('фон ещё не создан — открой полноэкранный плеер')
    return bg
}

function saveResult(value: unknown): void {
    const el = document.getElementById(RESULT_ID)
    if (!el) return
    try {
        el.textContent = JSON.stringify(value)
    } catch {
        el.textContent = 'null'
    }
}

function printTrace(r: TraceReport): void {
    console.group(`${LOG_PREFIX} трассировка рендера: ${r.frames.length} кадров за ${r.seconds.toFixed(1)} с`)
    console.table(r.summary)
    if (r.marks.length > 0) {
        console.log('События во время трассировки:')
        console.table(r.marks)
    }
    console.log('10 худших кадров (по интервалу):')
    console.table(r.worst)
    if (r.longFrames.length > 0) {
        console.log('Долгие кадры главного потока и чьи скрипты их держали (Long Animation Frames):')
        console.table(
            r.longFrames.map(l => ({
                t: l.t,
                'длительность, мс': l.duration,
                'блокировка, мс': l.blocking,
                'стили+раскладка, мс': l.styleLayout,
                скрипты: l.scripts.map(s => `${s.duration}мс ${s.fn || '(анонимная)'} @ ${s.source || s.invoker}`).join(' | '),
            })),
        )
    } else console.log('Долгих кадров главного потока (>50 мс) не было.')
    console.log('Все кадры (разверни массив):', r.frames)
    console.log('Скопировать отчёт целиком: copy(c2a.last)')
    console.groupEnd()
}

function printPalette(p: Record<string, unknown>): void {
    const colors = (p['цвета'] as string[]) ?? []
    const weights = (p['доли'] as number[]) ?? []
    console.group(`${LOG_PREFIX} палитра`)
    colors.forEach((c, i) => console.log(`%c      %c ${c}  доля ${weights[i] ?? '?'}`, `background:${c}`, ''))
    console.log(p)
    console.groupEnd()
}

const COMMANDS: Record<string, Command> = {
    help: { args: '', help: 'список команд', run: () => printHelp() },
    state: { args: '', help: 'полное состояние фона: окно, буфер, авто-разрешение, замеры, анимация, настройки', run: bg => needBg(bg).state() },
    gl: { args: '', help: 'видеокарта и WebGL: renderer, версия, расширения, режим рендера, ошибки GL', run: bg => needBg(bg).gl() },
    trace: {
        args: '(секунды = 5)',
        help: 'трассировка рендера по кадрам: интервалы, CPU (поля/освещение), GPU на каждый кадр, рывки, долгие кадры главного потока с виновными скриптами',
        run: (bg, [sec]) => {
            const api = needBg(bg)
            const seconds = Math.min(60, Math.max(1, num(sec, 5)))
            const started = api.trace(seconds, r => {
                printTrace(r)
                saveResult(r)
            })
            return started ? `трассировка ${seconds} с запущена — отчёт появится здесь` : 'трассировка уже идёт'
        },
    },
    bench: {
        args: '(секунды = 5)',
        help: 'замер без ограничения FPS (потолок производительности), затем возврат ограничения',
        run: (bg, [sec]) => {
            const api = needBg(bg)
            const seconds = Math.min(60, Math.max(1, num(sec, 5)))
            api.setCap(0)
            const started = api.trace(seconds, r => {
                api.setCap(null)
                printTrace(r)
                saveResult(r)
            })
            if (!started) api.setCap(null)
            return started ? `бенчмарк ${seconds} с без ограничения FPS запущен` : 'трассировка уже идёт'
        },
    },
    palette: {
        args: '',
        help: 'текущая палитра: цвета с образцами, доли, слоты шейдера, переход',
        run: bg => {
            const p = needBg(bg).palette()
            printPalette(p)
            saveResult(p)
            return undefined
        },
    },
    cover: {
        args: '',
        help: 'заново подобрать 2 цвета текущей обложки с подробностями: семейства цветов, доли, оценки, почему выбран второй',
        run: async bg => {
            const res = await needBg(bg).cover()
            if (typeof res === 'string') return res
            if (res.info) {
                console.group(`${LOG_PREFIX} подбор цветов обложки (${res.info.size}, ${res.ms} мс)`)
                console.log(`%c      %c ${res.info.first} — первый`, `background:${res.info.first}`, '')
                console.log(`%c      %c ${res.info.second} — второй: ${res.info.secondReason}`, `background:${res.info.second}`, '')
                console.table(res.info.families)
                console.log('обложка:', res.url)
                console.groupEnd()
            }
            return res
        },
    },
    rhythm: {
        args: '(секунды = 0)',
        help: 'связь с Yandex Rhythm: источник данных, переменные --yr-*, уровни, удары, маршруты эффектов; с секундами — живая запись каждые 100 мс',
        run: async (bg, [sec]) => {
            const api = needBg(bg)
            const seconds = Math.min(30, Math.max(0, num(sec, 0)))
            if (seconds === 0) return api.rhythm()
            const rows: Record<string, unknown>[] = []
            const start = performance.now()
            await new Promise<void>(resolve => {
                const timer = window.setInterval(() => {
                    const r = api.rhythm() as {
                        связь: { out: { level: Record<string, number>; hits: Record<string, number> } }
                        'уровневые эффекты сейчас': Record<string, number>
                    }
                    const out = r['связь'].out
                    rows.push({
                        t: Math.round(performance.now() - start),
                        ...Object.fromEntries(Object.entries(out.level).map(([k, v]) => [k, +v.toFixed(2)])),
                        удары: Object.entries(out.hits)
                            .filter(([, v]) => v > 0)
                            .map(([k]) => k)
                            .join(' '),
                    })
                    if (performance.now() - start >= seconds * 1000) {
                        window.clearInterval(timer)
                        resolve()
                    }
                }, 100)
            })
            console.group(`${LOG_PREFIX} Rhythm: запись ${seconds} с`)
            console.table(rows)
            console.log('итог:', api.rhythm())
            console.groupEnd()
            return { rows, итог: api.rhythm() }
        },
    },
    res: {
        args: "('auto' | 'full' | 'half' | 'quarter' | 'off')",
        help: "временно задать разрешение ткани поверх пресета; 'off' — снова по пресету",
        run: (bg, [mode]) => {
            const m = String(mode ?? 'off')
            const value: SilkResolution | null = ['auto', 'full', 'half', 'quarter'].includes(m) ? (m as SilkResolution) : null
            return `буфер ${needBg(bg).setResolution(value)}${value ? '' : ' (по пресету)'}`
        },
    },
    cap: {
        args: "(fps | 'off')",
        help: "временно задать ограничение FPS (0 — без ограничения); 'off' — снова по настройке",
        run: (bg, [fps]) => {
            const v = fps === undefined || String(fps) === 'off' ? null : Math.max(0, num(fps, 0))
            needBg(bg).setCap(v)
            return v === null ? 'ограничение FPS — по настройке' : `ограничение FPS: ${v || 'нет'}`
        },
    },
    fps: {
        args: '(true | false)',
        help: 'показать или скрыть счётчик FPS (до перезапуска)',
        run: (bg, [on]) => {
            const v = onOff(on) ?? true
            needBg(bg).setFpsOverlay(v)
            return `счётчик FPS ${v ? 'показан' : 'скрыт'}`
        },
    },
    log: {
        args: "(true | false | 'auto')",
        help: "подробные логи в консоль независимо от настройки; 'auto' — по настройке",
        run: (_bg, [on]) => {
            const v = String(on) === 'auto' ? null : (onOff(on) ?? true)
            setLogOverride(v)
            return v === null ? 'логи — по настройке' : `логи ${v ? 'включены' : 'выключены'}`
        },
    },
    pause: {
        args: '',
        help: 'остановить отрисовку (кадр замирает)',
        run: bg => (needBg(bg).pause(), 'отрисовка на паузе — c2a.resume() или c2a.step()'),
    },
    resume: { args: '', help: 'продолжить отрисовку', run: bg => (needBg(bg).resume(), 'отрисовка продолжена') },
    step: {
        args: '(кадров = 1)',
        help: 'нарисовать N кадров и снова встать на паузу',
        run: (bg, [n]) => (needBg(bg).step(Math.max(1, Math.round(num(n, 1)))), 'шаг'),
    },
    swirl: { args: '', help: 'запустить водоворот (как при смене трека)', run: bg => needBg(bg).swirl() },
    ripple: { args: '(сила = 1)', help: 'пустить волну от обложки', run: (bg, [a]) => (needBg(bg).ripple(num(a, 1)), 'волна') },
    jitter: { args: '(сила = 1)', help: 'дрожь складок', run: (bg, [a]) => (needBg(bg).jitter(num(a, 1)), 'дрожь') },
    shift: { args: '(сдвиг = 0.25)', help: 'сдвинуть цвета по градиенту', run: (bg, [a]) => (needBg(bg).shift(num(a, 0.25)), 'сдвиг') },
    reload: { args: '', help: 'заново взять палитру из текущего источника', run: bg => (needBg(bg).reloadPalette(), 'палитра перезапрошена') },
    reset: { args: '', help: 'сбросить авто-разрешение и все переопределения из консоли', run: bg => (needBg(bg).resetAuto(), 'сброшено') },
}

// Обёртка для консоли: пользователь вставляет её сам, один раз за сеанс.
const CONSOLE_SNIPPET =
    "c2a = new Proxy({}, { get: (_, k) => k === 'last' ? JSON.parse(document.getElementById('c2a-debug-result')?.textContent || 'null') : (...a) => { document.documentElement.dataset.c2aCmd = JSON.stringify({ cmd: k, args: a }); return '→ ответ ниже' } })"

function printHelp(): string {
    console.group(`${LOG_PREFIX} отладка из консоли`)
    console.log('1. Вставь в консоль один раз (создаёт c2a):')
    console.log(CONSOLE_SNIPPET)
    console.log("2. Команды: c2a.trace(5), c2a.state() и т. д. Без обёртки: document.documentElement.dataset.c2aCmd = 'trace 5'")
    console.table(Object.fromEntries(Object.entries(COMMANDS).map(([name, c]) => [`c2a.${name}${c.args}`, c.help])))
    console.log('Результат последней команды объектом: c2a.last (скопировать: copy(c2a.last))')
    console.groupEnd()
    return 'команды — в таблице выше'
}

// Разбирает команду: JSON {"cmd","args"} или строка «команда арг арг».
function parseCommand(raw: string): { cmd: string; args: unknown[] } | null {
    const text = raw.trim()
    if (!text) return null
    if (text.startsWith('{')) {
        try {
            const parsed = JSON.parse(text) as { cmd?: unknown; args?: unknown }
            if (typeof parsed.cmd !== 'string') return null
            return { cmd: parsed.cmd, args: Array.isArray(parsed.args) ? parsed.args : [] }
        } catch {
            return null
        }
    }
    const [cmd, ...args] = text.split(/\s+/)
    return { cmd: cmd.replace(/^c2a\./, '').replace(/\(\)$/, ''), args }
}

// Подключает команды. getBackground отдаёт текущий фон (или null, если
// полноэкранный плеер ещё не открывался). Возвращает функцию отключения.
export function installDebugConsole(getBackground: () => CanvasBackground | null): () => void {
    const root = document.documentElement
    const result = document.createElement('div')
    result.id = RESULT_ID
    result.hidden = true
    result.textContent = 'null'
    ;(document.body ?? root).append(result)

    const execute = (cmd: string, args: unknown[]): void => {
        const command = COMMANDS[cmd]
        if (!command) {
            report(`неизвестная команда «${cmd}» — c2a.help()`)
            return
        }
        const bg = getBackground()
        Promise.resolve()
            .then(() => command.run(bg ? bg.debugApi() : null, args))
            .then(value => {
                if (value === undefined) return
                if (typeof value === 'string') report(`c2a.${cmd}: ${value}`)
                else {
                    report(`c2a.${cmd}:`, value)
                    saveResult(value)
                }
            })
            .catch((err: unknown) => report(`c2a.${cmd}: ошибка — ${err instanceof Error ? err.message : String(err)}`))
    }

    const take = (): void => {
        const raw = root.getAttribute(MANUAL_ATTR)
        if (raw === null) return
        root.removeAttribute(MANUAL_ATTR)
        const parsed = parseCommand(raw)
        if (parsed) execute(parsed.cmd, parsed.args)
        else report('не удалось разобрать команду — c2a.help()')
    }

    const observer = new MutationObserver(take)
    observer.observe(root, { attributes: true, attributeFilter: [MANUAL_ATTR] })
    take()

    report("отладка: document.documentElement.dataset.c2aCmd = 'help' — список команд и обёртка c2a для консоли")

    return () => {
        observer.disconnect()
        result.remove()
    }
}

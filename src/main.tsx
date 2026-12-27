import './styles.css'

import { defineAddon, type AddonApi } from '@pulsesync/addon-sdk'

import addonConfig from '../addon.config.mjs'
import { CanvasBackground } from './background'
import { installDebugConsole } from './debug'
import { MAX_RETRIES, MODAL_SELECTOR, RECONCILE_THROTTLE_MS, RETRY_DELAY_MS } from './constants'
import { debug, error, log } from './log'
import { describeRuntimeSettings, readRuntimeSettings } from './runtimeSettings'
import { settings } from './settings'

declare global {
    interface Window {
        // Публичный API: плавно меняет скорость анимации текущего фона.
        // durationMs необязателен, 0 — мгновенно.
        rescaleBlobSpeed?: (newSpeedScale: number, durationMs?: number) => void
    }
}

// Следит за модалкой полноэкранного плеера и держит в ней фон.
// Фон создаётся один раз за включение аддона: при закрытии плеера он
// открепляется (detach), а при открытии возвращается (attach) без пересоздания
// WebGL-контекста. Всё, что здесь подписано, снимается в api.onCleanup.
function startBackground(api: AddonApi): void {
    let background: CanvasBackground | null = null
    let cancelRetry: (() => void) | null = null
    let retriesLeft = MAX_RETRIES
    let failedContainer: HTMLElement | null = null

    const clearRetry = (): void => {
        cancelRetry?.()
        cancelRetry = null
    }

    const ensureBackground = (): void => {
        const container = document.querySelector<HTMLElement>(MODAL_SELECTOR)
        if (!container) {
            if (retriesLeft <= 0) {
                log(`ensureBackground: модалка не найдена после ${MAX_RETRIES} попыток, ждём изменений DOM`)
                return
            }
            retriesLeft -= 1
            debug(`ensureBackground: модалка не найдена, повтор через ${RETRY_DELAY_MS}мс (осталось ${retriesLeft})`)
            clearRetry()
            cancelRetry = api.setTimeout(() => {
                cancelRetry = null
                ensureBackground()
            }, RETRY_DELAY_MS)
            return
        }
        if (container === failedContainer) return
        try {
            if (!background) {
                const runtime = readRuntimeSettings()
                log(`ensureBackground: первичная инициализация фона (${describeRuntimeSettings(runtime)})`)
                background = new CanvasBackground(container, runtime)
            } else if (background.currentContainer() !== container) {
                log('ensureBackground: фон уже создан — переприкрепляем через attach()')
                background.attach(container)
            }
            clearRetry()
            retriesLeft = MAX_RETRIES
        } catch (err) {
            failedContainer = container
            error('не удалось запустить фон', err)
        }
    }

    const reconcileBackground = (): void => {
        const container = document.querySelector<HTMLElement>(MODAL_SELECTOR)
        if (!container) {
            // Плеер закрыт: открепляем фон, но сохраняем WebGL-ресурсы и палитру.
            if (background?.isCurrentlyAttached()) {
                log('reconcileBackground: модалка закрыта — detach()')
                background.detach()
            }
            return
        }
        if (!background || !background.isCurrentlyAttached() || background.currentContainer() !== container) {
            ensureBackground()
            return
        }
        background.requestPaletteRefresh()
    }

    // Хранилище настроек SDK подписывается на изменения раньше нас, но порядок
    // слушателей не гарантирован — читаем значения в микротаске, когда
    // settings.store точно обновлён.
    api.onCleanup(
        api.settings.onChange(() => {
            queueMicrotask(() => {
                if (!background) return
                const runtime = readRuntimeSettings()
                log(`настройки изменены: ${describeRuntimeSettings(runtime)}`)
                background.applySettings(runtime)
            })
        }),
    )

    window.rescaleBlobSpeed = (newSpeedScale: number, durationMs?: number): void => {
        if (!background) {
            log('window.rescaleBlobSpeed: фон ещё не создан, вызов проигнорирован')
            return
        }
        background.rescaleBlobSpeed(newSpeedScale, durationMs)
    }

    // Яндекс Музыка меняет DOM постоянно (таймеры, тексты песен, списки), и
    // мутаций бывает много за кадр. Раньше на каждую запись делался
    // querySelector по поддереву — это заметно ело кадры. Теперь записи
    // только отмечаются, а одна проверка модалки и обложки выполняется не
    // чаще раза в RECONCILE_THROTTLE_MS. Исключение — появление модалки, пока
    // фона в плеере нет: он ставится сразу, до первой отрисовки, иначе мелькает
    // стандартный фон.
    const addsModal = (records: MutationRecord[]): boolean =>
        records.some(record =>
            Array.from(record.addedNodes).some(
                node => node instanceof Element && (node.matches(MODAL_SELECTOR) || node.querySelector(MODAL_SELECTOR) !== null),
            ),
        )
    let reconcileTimer: number | null = null
    const observer = new MutationObserver(records => {
        if (!background?.currentContainer()?.isConnected && addsModal(records)) {
            reconcileBackground()
            return
        }
        if (reconcileTimer !== null) return
        let structural = false
        for (const record of records) {
            if (record.addedNodes.length > 0 || record.removedNodes.length > 0) {
                structural = true
                break
            }
        }
        if (!structural) return
        reconcileTimer = window.setTimeout(() => {
            reconcileTimer = null
            if (cancelRetry === null) reconcileBackground()
        }, RECONCILE_THROTTLE_MS)
    })
    observer.observe(document.body ?? document.documentElement, { childList: true, subtree: true })
    log('слежение за полноэкранным плеером запущено')

    // Команды отладки в консоли DevTools: c2a.help(), c2a.trace() и др.
    const removeDebugConsole = installDebugConsole(() => background)

    ensureBackground()

    api.onCleanup(() => {
        observer.disconnect()
        removeDebugConsole()
        if (reconcileTimer !== null) window.clearTimeout(reconcileTimer)
        clearRetry()
        background?.destroy()
        background = null
        delete window.rescaleBlobSpeed
        log('аддон остановлен, фон удалён')
    })
}

export default defineAddon({
    id: addonConfig.id,
    name: addonConfig.name,
    settings,
    start: api => {
        startBackground(api)
    },
})

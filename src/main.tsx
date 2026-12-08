import './styles.css'

import { defineAddon, type AddonApi } from '@pulsesync/addon-sdk'

import addonConfig from '../addon.config.mjs'
import { CanvasBackground } from './background'
import { COVER_SELECTOR, MAX_RETRIES, MODAL_SELECTOR, RETRY_DELAY_MS } from './constants'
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

function thisOrDescendantMatches(node: Node, selector: string): boolean {
    if (!(node instanceof Element)) return false
    return node.matches(selector) || node.querySelector(selector) !== null
}

function anyAddedNodeMatches(nodes: NodeList, selector: string): boolean {
    for (const node of Array.from(nodes)) {
        if (node instanceof Element && node.matches(selector)) return true
    }
    return false
}

// Следит за модалкой полноэкранного плеера и держит в ней фон.
// Фон создаётся один раз за включение аддона: при закрытии плеера он
// открепляется (detach), а при открытии возвращается (attach) без пересоздания
// WebGL-контекста. Всё, что здесь подписано, снимается в api.onCleanup.
function startBackground(api: AddonApi): void {
    let background: CanvasBackground | null = null
    let cancelRetry: (() => void) | null = null
    let retriesLeft = MAX_RETRIES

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

    const observer = new MutationObserver(records => {
        for (const record of records) {
            if (record.type !== 'childList') continue
            const relevant =
                thisOrDescendantMatches(record.target, MODAL_SELECTOR) ||
                thisOrDescendantMatches(record.target, COVER_SELECTOR) ||
                anyAddedNodeMatches(record.addedNodes, MODAL_SELECTOR) ||
                anyAddedNodeMatches(record.addedNodes, COVER_SELECTOR) ||
                // Модалку убрали из DOM — нужно открепить фон.
                (background?.isCurrentlyAttached() === true && !document.querySelector(MODAL_SELECTOR))
            if (relevant) {
                if (cancelRetry === null) reconcileBackground()
                return
            }
        }
    })
    observer.observe(document.body ?? document.documentElement, { childList: true, subtree: true })
    log('слежение за полноэкранным плеером запущено')

    ensureBackground()

    api.onCleanup(() => {
        observer.disconnect()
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

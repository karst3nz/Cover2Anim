import { LOG_PREFIX } from './constants'
import { settings } from './settings'

// Логи пишутся только при включённой настройке enableLogging.
// settings.store бросает исключение, пока аддон не активирован (настройки
// ещё не привязаны к WebHost) — в этом случае считаем логи выключенными.
function loggingEnabled(): boolean {
    try {
        return settings.store.enableLogging
    } catch {
        return false
    }
}

export function log(message: string, ...args: unknown[]): void {
    if (loggingEnabled()) console.log(`${LOG_PREFIX} ${message}`, ...args)
}

export function debug(message: string, ...args: unknown[]): void {
    if (loggingEnabled()) console.debug(`${LOG_PREFIX} ${message}`, ...args)
}

// Ошибки выводятся всегда: без них невозможно разобраться, почему фон не запустился.
export function error(message: string, ...args: unknown[]): void {
    console.error(`${LOG_PREFIX} ${message}`, ...args)
}

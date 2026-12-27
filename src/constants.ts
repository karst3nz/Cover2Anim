// Все настраиваемые параметры аддона собраны здесь.
// Меняйте значения в этом файле, чтобы подстроить поведение canvas-фона
// (скорость анимации, параметры ткани, шаги сэмплирования и т.д.)
// без необходимости лезть в логику CanvasBackground.

// --- DOM-селекторы модалки полноэкранного плеера ---
const MODAL_SELECTOR = 'div[data-test-id="FULLSCREEN_PLAYER_MODAL"]'
const POSTER_CONTENT_SELECTOR = '[data-test-id="FULLSCREEN_PLAYER_POSTER_CONTENT"]'
const COVER_SELECTOR = 'img[data-test-id="ENTITY_COVER_IMAGE"]'

// --- Палитра по умолчанию (применяется до загрузки обложки через CORS). ---
const FALLBACK_PALETTE = ['#000000', '#000000', '#000000', '#000000', '#000000', '#000000']

// --- Тайминги ---
// Время (мс) полного перехода палитры ткани при смене обложки.
const PALETTE_FADE_MS = 2200
// Допустимый диапазон слайдера в настройках (settings.ts → paletteFadeMs).
const PALETTE_FADE_MS_MIN = 0
const PALETTE_FADE_MS_MAX = 5000
// Допустимый диапазон слайдера в настройках (settings.ts → paletteBlendSpeed).
const PALETTE_BLEND_SPEED_MIN = 0.5
const PALETTE_BLEND_SPEED_MAX = 3
const PALETTE_BLEND_SPEED_DEFAULT = 1.3

// Задержка между попытками найти модалку, если её ещё нет в DOM.
const RETRY_DELAY_MS = 1500
const MAX_RETRIES = 100
// Проверка модалки и обложки после изменений DOM — не чаще раза в этот интервал.
const RECONCILE_THROTTLE_MS = 150

// Debounce на смену src обложки: карусели/превью часто дёргают src раз в 50–200 мс,
// ждём «тишины» и грузим только последнюю обложку.
const COVER_DEBOUNCE_MS = 200

// FPS-счётчик обновляет textContent не каждый кадр, а раз в этот интервал —
// иначе reflow DOM съест несколько процентов FPS.
const FPS_UPDATE_INTERVAL_MS = 500

// Скорость анимации ткани на паузе в плеере (множитель)
const BLOB_PAUSE_SPEED = 0.25

// Скорость анимации (настройка blobSpeed; имя сохранено ради сохранённых настроек)
const BLOB_SPEED_MIN = 0.25
const BLOB_SPEED_MAX = 4
const BLOB_SPEED_DEFAULT = 1.25

// --- Производительность ---
// Ограничение частоты кадров. Без лимита rAF крутится на частоте монитора
// (144+ Гц). 60 по умолчанию — плавно; кому нужно экономнее, есть пресеты.
const MAX_FPS_DEFAULT = 60
const MAX_FPS_MIN = 0
const MAX_FPS_MAX = 240

// Дополнительный CSS-фильтр по умолчанию. blur() и drop-shadow() из него
// вырезаются: размытие стёрло бы складки ткани.
const DEFAULT_FILTER = 'saturate(1.2) contrast(1.05)'
const EMPTY_FILTER_FALLBACK = ''

// --- Извлечение палитры из обложки ---
// Если у HTMLImageElement ещё нет naturalWidth/Height (не загрузилась) —
// используем этот размер как fallback для createImageData.
const COVER_DEFAULT_SIZE_PX = 800
// Целевой размер обложки при CORS-загрузке: подменяет финальный сегмент
// `<W>x<H>` в URL (например, `…/400x400` → `…/1000x1000`). CDN Яндекса
// отдаёт нужный размер по этому сегменту пути. Если сегмента в URL нет,
// URL используется как есть.
const COVER_FETCH_SIZE = '1000x1000'
// Палитра шейдера — 6 цветов: два главных цвета обложки повторяются,
// derivedColors (4 цвета) дополняются повтором первых двух.
const PALETTE_SIZE = 6

// --- Источник палитры ---
//   'cover'         — два главных цвета обложки (palette.ts).
//   'derivedColors' — 4 цвета из track.derivedColors (accent, waveText, miniPlayer, average),
//                     дополняются до 6 повтором первых двух.
//   'mixed'         — HSL-блендинг: 4 derived-цвета усредняются с 2 топовыми цветами обложки
//                     (50/50), итого 6 цветов.
const PALETTE_SOURCE_COVER = 'cover' as const
const PALETTE_SOURCE_DERIVED = 'derivedColors' as const
const PALETTE_SOURCE_MIXED = 'mixed' as const

type PaletteSource = typeof PALETTE_SOURCE_COVER | typeof PALETTE_SOURCE_DERIVED | typeof PALETTE_SOURCE_MIXED

// --- Шёлк ---
// Глубина складок: 0 — плоский перелив цветов, 1 — глубокие складки с бликами.
const SILK_FOLDS_DEFAULT = 0.85
const SILK_FOLDS_MIN = 0
const SILK_FOLDS_MAX = 1
// Параметры перенесены из демки: те же диапазоны и значения по умолчанию.
// Течение: скорость, с которой меняется рисунок складок.
const SILK_FLOW_DEFAULT = 0.5
const SILK_FLOW_MIN = 0
const SILK_FLOW_MAX = 1
const SILK_SATURATION_DEFAULT = 1.15
const SILK_SATURATION_MIN = 0.6
const SILK_SATURATION_MAX = 1.6
const SILK_BRIGHTNESS_DEFAULT = 0.8
const SILK_BRIGHTNESS_MIN = 0.3
const SILK_BRIGHTNESS_MAX = 1.1
// Минимальная яркость (HSL L) цветов палитры «Шёлка»: в тенях складок остаётся
// рельеф. Невысокая: чёрный на обложке должен остаться почти чёрным на ткани
// (см. liftSilkPalette).
const SILK_MIN_LIGHTNESS = 0.12
const SILK_MIN_LIGHTNESS_MIN = 0.05
const SILK_MIN_LIGHTNESS_MAX = 0.5
// Масштаб рисунка ткани: больше — крупнее волны и складки.
const SILK_SCALE_DEFAULT = 1
const SILK_SCALE_MIN = 0.5
const SILK_SCALE_MAX = 2
// Сила шёлкового блика на гребнях складок: 0 — матовая ткань.
const SILK_GLOSS_DEFAULT = 0.45
const SILK_GLOSS_MIN = 0
const SILK_GLOSS_MAX = 1.2
// Сколько цветов палитры принимает шейдер (u_pal[6]).
const SILK_PALETTE_SIZE = PALETTE_SIZE
// Минимальная ширина полосы цвета на градиенте «Шёлка» (доля ткани): цвет
// с 1% площади обложки всё равно виден тонкой лентой.
const SILK_MIN_SHARE = 0.03
// Полуширина плавного перехода между соседними цветами (доля градиента).
// Не больше половины узкой полосы, иначе цвет растворяется в соседях.
const SILK_BLEND = 0.05
// Какая часть доли цвета идёт от площади на обложке, остальное — поровну.
// 1 — пропорционально обложке (50% синего на обложке — 50% синей ткани).
const SILK_AREA_MIX = 1
const SILK_AREA_MIX_MIN = 0
const SILK_AREA_MIX_MAX = 1
// Скорость времени шейдера при blobSpeed = 1. Подобрана так, чтобы при скорости
// по умолчанию ткань текла так же спокойно, как в прототипе.
const SILK_TIME_SCALE = 0.8

// --- Авто-разрешение ткани ---
// Когда окно не в фокусе, Windows и драйвер отдают видеокарту в первую очередь
// активному окну (например, игре на другом мониторе), и фону не хватает
// времени на кадр. В режиме «Авто» фон сам переходит на половинное разрешение,
// если FPS заметно ниже цели, и возвращается к полному, когда запас появился.
// Окно замера FPS, мс.
const AUTO_RES_WINDOW_MS = 2000
// Переход на половинное: FPS ниже этой доли цели два окна подряд.
const AUTO_RES_DOWN_RATIO = 0.8
// Возврат к полному: FPS не ниже этой доли цели AUTO_RES_UP_WINDOWS окон подряд
// (после неудачной попытки ожидание удваивается).
const AUTO_RES_UP_RATIO = 0.95
const AUTO_RES_UP_WINDOWS = 5
// Половинное разрешение не подняло FPS хотя бы на эту долю — значит, кадры
// режет не видеокарта; возвращаемся к полному и не пробуем снова этот срок.
const AUTO_RES_MIN_GAIN = 1.15
const AUTO_RES_COOLDOWN_MS = 60000
// Цель FPS, если ограничение FPS выключено (0).
const AUTO_RES_UNLIMITED_TARGET = 55
// Цель авто-разрешения не выше этой доли частоты монитора: на 60 Гц при
// лимите 90 или 120 FPS всегда «ниже цели», и разрешение бы скакало.
const REFRESH_TARGET_RATIO = 0.95
// Сколько интервалов rAF берётся для оценки частоты монитора (медиана).
const REFRESH_SAMPLES = 61
// Пауза rAF дольше этого — окна замеров FPS начинаются заново.
const RAF_PAUSE_MS = 250
// Наибольший шаг анимации за кадр, мс.
const MAX_FRAME_DT_MS = 100
// Допуск ограничителя FPS — доля интервала кадра (но не больше 1 мс).
const FRAME_TOLERANCE_SHARE = 0.06
// Окно не активно (фокус в другом окне, например в игре на соседнем мониторе)
// и FPS за секунду ниже порога — сразу половинное разрешение, без проверок.
// Полное возвращается, когда окно снова получает фокус. При ограничении FPS
// ниже 50 порог — AUTO_RES_DOWN_RATIO от ограничения, чтобы лимит 30 не
// считался просадкой.
const INACTIVE_FPS_THRESHOLD = 40
const INACTIVE_WINDOW_MS = 1000
// Половинное разрешение включается, только если видеокарта занята хотя бы
// такую долю интервала кадра: иначе кадры режет не она (например, ограничение
// FPS фоновых приложений в драйвере), и снижение разрешения бесполезно.
const INACTIVE_GPU_BOUND_SHARE = 0.25

// --- Логирование ---
const LOG_PREFIX = '[Cover2Anim]'

export type { PaletteSource }

export {
    COVER_DEBOUNCE_MS,
    COVER_DEFAULT_SIZE_PX,
    COVER_FETCH_SIZE,
    COVER_SELECTOR,
    PALETTE_SIZE,
    FALLBACK_PALETTE,
    FPS_UPDATE_INTERVAL_MS,
    LOG_PREFIX,
    MAX_RETRIES,
    RECONCILE_THROTTLE_MS,
    MODAL_SELECTOR,
    PALETTE_FADE_MS,
    POSTER_CONTENT_SELECTOR,
    RETRY_DELAY_MS,
    BLOB_SPEED_MAX,
    BLOB_SPEED_MIN,
    PALETTE_BLEND_SPEED_MAX,
    PALETTE_BLEND_SPEED_MIN,
    PALETTE_FADE_MS_MAX,
    PALETTE_FADE_MS_MIN,
    PALETTE_SOURCE_COVER,
    PALETTE_SOURCE_DERIVED,
    PALETTE_SOURCE_MIXED,
    BLOB_PAUSE_SPEED,
    BLOB_SPEED_DEFAULT,
    PALETTE_BLEND_SPEED_DEFAULT,
    DEFAULT_FILTER,
    EMPTY_FILTER_FALLBACK,
    MAX_FPS_DEFAULT,
    MAX_FPS_MIN,
    MAX_FPS_MAX,
    SILK_FOLDS_DEFAULT,
    SILK_FOLDS_MIN,
    SILK_FOLDS_MAX,
    SILK_FLOW_DEFAULT,
    SILK_FLOW_MIN,
    SILK_FLOW_MAX,
    SILK_SATURATION_DEFAULT,
    SILK_SATURATION_MIN,
    SILK_SATURATION_MAX,
    SILK_BRIGHTNESS_DEFAULT,
    SILK_BRIGHTNESS_MIN,
    SILK_BRIGHTNESS_MAX,
    SILK_AREA_MIX,
    SILK_AREA_MIX_MIN,
    SILK_AREA_MIX_MAX,
    SILK_MIN_SHARE,
    SILK_PALETTE_SIZE,
    SILK_BLEND,
    SILK_MIN_LIGHTNESS,
    SILK_MIN_LIGHTNESS_MIN,
    SILK_MIN_LIGHTNESS_MAX,
    SILK_SCALE_DEFAULT,
    SILK_SCALE_MIN,
    SILK_SCALE_MAX,
    SILK_GLOSS_DEFAULT,
    SILK_GLOSS_MIN,
    SILK_GLOSS_MAX,
    SILK_TIME_SCALE,
    AUTO_RES_WINDOW_MS,
    AUTO_RES_DOWN_RATIO,
    AUTO_RES_UP_RATIO,
    AUTO_RES_UP_WINDOWS,
    AUTO_RES_MIN_GAIN,
    AUTO_RES_COOLDOWN_MS,
    AUTO_RES_UNLIMITED_TARGET,
    REFRESH_TARGET_RATIO,
    REFRESH_SAMPLES,
    RAF_PAUSE_MS,
    MAX_FRAME_DT_MS,
    FRAME_TOLERANCE_SHARE,
    INACTIVE_FPS_THRESHOLD,
    INACTIVE_WINDOW_MS,
    INACTIVE_GPU_BOUND_SHARE,
}

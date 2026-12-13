// ---------------------------------------------------------------------------
// Реакция на музыку: источники (что слышит Yandex Rhythm) и эффекты (что
// происходит с тканью). Для каждого источника пользователь выбирает эффект
// из списка и его силу; несколько источников могут вести один эффект —
// их вклады складываются.
// ---------------------------------------------------------------------------

export const FX_SOURCES = ['bass', 'energy', 'tone', 'kick', 'snare', 'hihat', 'onset', 'beat'] as const
export type FxSource = (typeof FX_SOURCES)[number]

// Эффекты двух видов:
// - уровневые (melt…twist) следуют за уровнем источника: держатся, пока звучит;
// - ударные (ripple, jitter, shift) срабатывают на каждом ударе источника.
// У непрерывных источников (басы, громкость, тембр) «удар» — момент, когда
// уровень резко поднимается выше половины.
export const FX_EFFECTS = [
    'none',
    'melt',
    'speed',
    'surge',
    'ripple',
    'jitter',
    'shift',
    'saturation',
    'brightness',
    'folds',
    'gloss',
    'hue',
    'twist',
] as const
export type FxEffect = (typeof FX_EFFECTS)[number]

// Уровневые эффекты: накопители, которые фон читает каждый кадр.
export type FxLevelEffect = 'melt' | 'speed' | 'surge' | 'saturation' | 'brightness' | 'folds' | 'gloss' | 'hue' | 'twist'

export const FX_EFFECT_OPTIONS = [
    { label: 'Ничего', value: 'none' },
    { label: 'Расплывание ткани', value: 'melt' },
    { label: 'Скорость течения', value: 'speed' },
    { label: 'Рывок течения', value: 'surge' },
    { label: 'Волна от обложки', value: 'ripple' },
    { label: 'Дрожь складок', value: 'jitter' },
    { label: 'Перетекание цветов', value: 'shift' },
    { label: 'Насыщенность', value: 'saturation' },
    { label: 'Яркость', value: 'brightness' },
    { label: 'Глубина складок', value: 'folds' },
    { label: 'Блеск', value: 'gloss' },
    { label: 'Сдвиг оттенка', value: 'hue' },
    { label: 'Закрутка вокруг обложки', value: 'twist' },
] satisfies { label: string; value: FxEffect }[]

export function toFxEffect(raw: unknown, fallback: FxEffect): FxEffect {
    return (FX_EFFECTS as readonly unknown[]).includes(raw) ? (raw as FxEffect) : fallback
}

// Что выбрано для источника. amount 0 — источник выключен (в т.ч. главным
// переключателем «Двигаться под музыку»).
export type FxRoute = { effect: FxEffect; amount: number }
export type FxRoutes = Record<FxSource, FxRoute>

// Эффекты по умолчанию — те, что были до появления выбора.
export const FX_DEFAULT_EFFECTS: Record<FxSource, FxEffect> = {
    bass: 'melt',
    energy: 'speed',
    tone: 'saturation',
    kick: 'surge',
    snare: 'ripple',
    hihat: 'jitter',
    onset: 'shift',
    beat: 'none',
}

// Что получает фон от RhythmLink каждый кадр.
export type MusicDrive = {
    // Уровень источника: басы 0..1 (громче обычного), громкость −1..1, тембр
    // −1..1 (звонче/глуше), кик 0..1 (затухающий импульс), у снейра, хэта,
    // атак и долей — затухающая огибающая 0..1 после каждого удара.
    level: Record<FxSource, number>
    // Сколько ударов источника пришло с прошлого кадра.
    hits: Record<FxSource, number>
}

export function emptyFxRecord(): Record<FxSource, number> {
    return { bass: 0, energy: 0, tone: 0, kick: 0, snare: 0, hihat: 0, onset: 0, beat: 0 }
}

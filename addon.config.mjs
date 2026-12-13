const addonConfig = {
    id: 'cover2anim',
    directoryName: 'cover2anim',
    name: 'Cover2Anim',
    description: 'Создает красивый задний фон для полноэкранного плеера',
    version: '0.5.0',
    author: 'karst3nz',
    image: 'logo.png',
    banner: 'banner.png',
    libraryLogo: '',
    tags: ['UI'],
    dependencies: [
        '0a9c9c78-85ec-4d29-b2ce-51bdee762b45'
    ],
    allowedUrls: ['https://avatars.yandex.net'],
    supportedVersions: [],
    requirements: { minHostApi: 1, capabilities: ['lifecycle-v1', 'async-start-v1', 'net-per-addon-v1'] },
    // Стили аддона правят модалку самой Яндекс Музыки, поэтому CSS глобальный:
    // со scoped-CSS (по умолчанию) правила не доходят до плеера и подложка
    // перекрывает холст.
    cssScope: 'global',
    // id этого аддона в магазине PulseSync. Сборка его не использует; по нему
    // yarn sync / yarn dev разрешают обновить установленную из магазина копию,
    // сохранив её поля магазина в metadata.json.
    storeAddonId: '22281ad0-f9ca-4dbf-991b-739a8503f5b3',
}

export default addonConfig

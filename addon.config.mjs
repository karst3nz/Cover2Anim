const addonConfig = {
    id: 'cover2anim',
    directoryName: 'cover2anim',
    name: 'Cover2Anim',
    description: 'Создает красивый задний фон для полноэкранного плеера',
    version: '0.4.0',
    author: 'karst3nz',
    image: 'logo.png',
    banner: 'banner.png',
    libraryLogo: '',
    tags: ['UI'],
    dependencies: [],
    allowedUrls: ['https://avatars.yandex.net'],
    supportedVersions: [],
    requirements: { minHostApi: 1, capabilities: ['lifecycle-v1', 'async-start-v1', 'net-per-addon-v1'] },
    // Стили аддона правят модалку самой Яндекс Музыки, поэтому CSS глобальный:
    // со scoped-CSS (по умолчанию) правила не доходят до плеера и подложка
    // перекрывает холст.
    cssScope: 'global',
}

export default addonConfig

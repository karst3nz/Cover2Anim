// ---------------------------------------------------------------------------
// Шейдеры WebGL2: ткань «Шёлк»
// ---------------------------------------------------------------------------
// Как получается картинка:
// 1. Пространство дважды искривляется FBM-шумом (domain warping) — поля q и r.
// 2. Палитра обложки (6 цветов, от тёмного к светлому) работает как градиент:
//    цвет берётся по значению ещё одного FBM поверх искривлённого поля, поэтому
//    каждая «лента» ткани получает свой цвет и цвета не усредняются в серое.
// 3. Поверх цвета — волны ткани вдоль медленно поворачивающейся оси, искривлённые
//    тем же полем. Наклон волн считается аналитически в каждом пикселе, а не через
//    dFdx(h): та даёт одно значение на блок 2×2 пикселя и рисует лесенки.
// 4. Гребень складки скруглён через sqrt(x²+e): острый abs() давал излом,
//    на котором блик рассыпался в точки.
// 5. Дизеринг interleaved gradient noise убирает полосы градиента без
//    регулярной сетки.
//
// Производительность. Шум (поля q, r, f) — ~75% стоимости кадра, но эти поля
// очень плавные: одна ячейка шума — сотни пикселей. Поэтому рисуем в два прохода:
//   1) SILK_FIELD_FRAG_SRC считает поля в текстуру, в FIELD_DOWNSCALE раз меньшую
//      по каждой стороне (в 16 раз меньше пикселей);
//   2) SILK_SHADE_FRAG_SRC берёт поля из текстуры с билинейной интерполяцией и
//      считает рельеф, свет и цвет в полном разрешении.
// Текстура полей — RGBA32F: в 8 и даже 16 битах ступеньки значений r (× 22 в
// фазе складок) видны в освещении. Если видеокарта не умеет рендерить во
// float32-текстуру, используется однопроходный SILK_FRAG_SRC — та же картинка.

// Во сколько раз текстура полей меньше буфера рендера по каждой стороне.
// Больше нельзя: на билинейной интерполяции полей в освещении проступает сетка.
export const FIELD_DOWNSCALE = 4

export const SILK_VERT_SRC = /* glsl */ `#version 300 es
in vec2 a_pos;
void main() {
    gl_Position = vec4(a_pos, 0.0, 1.0);
}
`

// Юниформы, шум, искажения от событий Rhythm и расчёт полей — общие для всех программ.
const SILK_COMMON = /* glsl */ `#version 300 es
precision highp float;

uniform vec2  u_res;         // размер буфера рендера в пикселях
uniform vec2  u_fieldRes;    // размер текстуры полей (двухпроходный режим)
uniform sampler2D u_fields;  // поля (q.y, r.x, r.y, f) — двухпроходный режим
uniform float u_time;        // время ткани в секундах (уже с учётом скорости и паузы)
uniform float u_mix;         // 0 = u_prev, 1 = u_pal (переход палитры при смене трека)
uniform float u_flow;        // скорость течения [0..1]
uniform float u_fold;        // глубина складок [0..1]
uniform float u_sat;         // насыщенность
uniform float u_lum;         // общая яркость
uniform float u_scale;       // масштаб рисунка: больше — крупнее волны и складки
uniform float u_gloss;       // сила шёлкового блика
uniform float u_spread;      // «расплывание» на басах [0..1]: мягче складки и переходы цветов
uniform vec2  u_ripples[3];  // волны снейра: (радиус кольца в долях высоты, сила); сила 0 — слот пуст
uniform vec2  u_hat;         // дрожь складок на хэте: (сила, случайная фаза удара)
uniform float u_shift;       // сдвиг цветов по градиенту от онсетов (по модулю 2)
uniform float u_swirl;       // угол завихрения в центре при смене трека, рад
uniform vec2  u_dir;         // направление складок (cos, sin) — одно на кадр, считается на CPU
uniform vec2  u_hue;         // сдвиг оттенка от музыки: (cos, sin) угла поворота в плоскости a/b OKLab
uniform vec2  u_dither;      // сдвиг шума дизеринга на этот кадр
uniform vec2  u_center;      // центр эффектов — центр обложки на экране (0..1, y вверх)
uniform mat3  u_post;        // насыщенность/контраст/яркость из фильтра настроек
uniform vec3  u_postOffset;
uniform vec3  u_pal[6];      // новая палитра в OKLab, от тёмного к светлому
uniform vec3  u_prev[6];     // предыдущая палитра в OKLab
uniform vec2  u_stops[6];    // (граница между цветами i и i+1, полуширина перехода)
uniform vec2  u_prevStops[6];

out vec4 outColor;

float hash(vec2 p) {
    p = fract(p * vec2(123.34, 456.21));
    p += dot(p, p + 45.32);
    return fract(p.x * p.y);
}

float noise(vec2 p) {
    vec2 i = floor(p), f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    return mix(mix(hash(i), hash(i + vec2(1, 0)), u.x),
               mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), u.x), u.y);
}

// Хеш 2→2: два независимых значения из одной точки решётки.
vec2 hash2(vec2 p) {
    vec3 p3 = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973));
    p3 += dot(p3, p3.yzx + 33.33);
    return fract((p3.xx + p3.yz) * p3.zy);
}

// Двухканальный value noise: веса интерполяции считаются один раз на оба канала.
vec2 noise2(vec2 p) {
    vec2 i = floor(p), f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    return mix(mix(hash2(i), hash2(i + vec2(1, 0)), u.x),
               mix(hash2(i + vec2(0, 1)), hash2(i + vec2(1, 1)), u.x), u.y);
}

const mat2 R = mat2(0.8, 0.6, -0.6, 0.8);

// 3 октавы, нормировано к ~[0..1]
float fbm(vec2 p) {
    float v = 0.0, a = 0.5;
    for (int i = 0; i < 3; i++) {
        v += a * noise(p);
        p = R * p * 2.03 + vec2(1.7, 9.2);
        a *= 0.5;
    }
    return v / 0.875;
}

// Тот же FBM, но сразу два независимых канала — для полей искривления q и r.
// Вдвое меньше обращений к решётке, чем два отдельных fbm().
vec2 fbm2(vec2 p) {
    vec2 v = vec2(0.0);
    float a = 0.5;
    for (int i = 0; i < 3; i++) {
        v += a * noise2(p);
        p = R * p * 2.03 + vec2(1.7, 9.2);
        a *= 0.5;
    }
    return v / 0.875;
}

// Координаты ткани для точки экрана uv с искажениями от событий музыки.
// Центр искажений — обложка; расстояния — в долях высоты экрана, независимо от u_scale.
vec2 silkCoord(vec2 uv, float asp) {
    vec2 p = vec2(uv.x * asp, uv.y) / u_scale;
    vec2 cen = vec2(u_center.x * asp, u_center.y) / u_scale;
    vec2 dp = (p - cen) * u_scale;
    // Смена трека: водоворот вокруг обложки, к краям закрутка слабеет.
    if (u_swirl != 0.0) {
        float a = u_swirl * exp(-dot(dp, dp) * 4.0);
        float ca = cos(a), sa = sin(a);
        dp = mat2(ca, sa, -sa, ca) * dp;
    }
    // Снейр: кольца-волны бегут от обложки и сдвигают ткань вдоль радиуса.
    float dl = length(dp);
    vec2 dir = dp / max(dl, 1e-4);
    for (int i = 0; i < 3; i++) {
        vec2 rp = u_ripples[i];
        if (rp.y <= 0.0) continue;
        float x = dl - rp.x;
        dp += dir * rp.y * sin(x * 38.0) * exp(-x * x / 0.012);
    }
    return cen + dp / u_scale;
}

// Поля шума в точке ткани p: (q.y, r.x, r.y, f до выравнивания).
// Самая дорогая часть кадра — 9 обращений к решётке шума на точку.
vec4 silkFields(vec2 p) {
    float melt = clamp(u_spread, 0.0, 1.0);
    float s = u_time * (0.04 + 0.12 * u_flow);
    // 1. Двойное искривление пространства. Каналы каждого поля — из одного
    // двухканального FBM; поля сдвигаются по времени в разные стороны.
    vec2 q = fbm2(p * 0.75 + vec2(0.0, s));
    // Искривление почти не меняем на басах: сильный сдвиг перестраивал бы
    // рисунок скачком на каждом ударе вместо мягкого расплывания.
    float wq = 2.2 + 0.12 * melt;
    vec2 r = fbm2(p * 0.75 + wq * q + vec2(1.7, 9.2) + vec2(s * 0.6, -s * 0.5));
    // 2. Значение для цвета из палитры-градиента по искривлённому полю.
    float f = fbm(p * 0.75 + (2.4 + 0.12 * melt) * r + vec2(s * 0.2, -s * 0.15));
    return vec4(q.y, r.x, r.y, f);
}
`

// Цвет, рельеф, свет и дизеринг по уже посчитанным полям — дешёвая часть кадра.
const SILK_SHADE = /* glsl */ `
// «Расплывание» текущего пикселя, задаётся в silkShade() до вызова градиентов.
float g_melt = 0.0;

// Градиент по палитре со своими позициями цветов: до первой позиции — первый
// цвет, между позициями — плавный переход, после последней — последний.
vec3 gradPal(float t) {
    vec3 c = u_pal[0];
    for (int i = 0; i < 5; i++) {
        vec2 e = u_stops[i];
        float w = e.y * (1.0 + 1.5 * g_melt);
        c = mix(c, u_pal[i + 1], smoothstep(e.x - w, e.x + w + 1e-4, t));
    }
    return c;
}

vec3 gradPrev(float t) {
    vec3 c = u_prev[0];
    for (int i = 0; i < 5; i++) {
        vec2 e = u_prevStops[i];
        float w = e.y * (1.0 + 1.5 * g_melt);
        c = mix(c, u_prev[i + 1], smoothstep(e.x - w, e.x + w + 1e-4, t));
    }
    return c;
}

// OKLab → sRGB [0..1].
vec3 oklabToSrgb(vec3 lab) {
    float l = lab.x + 0.3963377774 * lab.y + 0.2158037573 * lab.z;
    float m = lab.x - 0.1055613458 * lab.y - 0.0638541728 * lab.z;
    float s = lab.x - 0.0894841775 * lab.y - 1.2914855480 * lab.z;
    l = l * l * l; m = m * m * m; s = s * s * s;
    vec3 lin = vec3(
         4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
        -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
        -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s);
    lin = clamp(lin, 0.0, 1.0);
    return mix(lin * 12.92, 1.055 * pow(lin, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, lin));
}

// uv — точка экрана, p — координаты ткани (silkCoord), fl — поля (silkFields).
vec4 silkShade(vec2 uv, vec2 p, vec4 fl) {
    float qy = fl.x;
    vec2 r = fl.yz;
    g_melt = clamp(u_spread, 0.0, 1.0);

    // Выравнивание: значения fbm распределены почти нормально (среднее ~0.505,
    // σ ~0.13). Логистическая аппроксимация функции распределения делает f
    // равномерным, и полоса градиента шириной w занимает ~w экрана.
    float f = 1.0 / (1.0 + exp(-1.702 * (fl.w - 0.505) / 0.13));
    // Онсеты: цвета перетекают по градиенту. «Пила туда-обратно» вместо
    // повтора по кругу — без шва между самым тёмным и самым светлым цветом,
    // а доли цветов на экране сохраняются.
    f = 1.0 - abs(1.0 - mod(f + u_shift, 2.0));
    // Старая палитра нужна только во время перехода (2–3 с при смене трека):
    // u_mix одинаков для всех пикселей, поэтому ветвление не расщепляет варпы.
    vec3 lab = gradPal(f);
    if (u_mix < 1.0) {
        float pm = u_mix * u_mix * (3.0 - 2.0 * u_mix);
        lab = mix(gradPrev(f), lab, pm);
    }
    lab.yz = mat2(u_hue.x, u_hue.y, -u_hue.y, u_hue.x) * lab.yz;

    // 3. Рельеф складок
    float ph = dot(p, u_dir) * 19.0 + (r.x - 0.5) * 22.0 + (qy - 0.5) * 9.0;
    // Хэт: гребни складок мелко вздрагивают, по-разному в разных местах ткани.
    ph += u_hat.x * sin(p.x * 7.0 + p.y * 5.0 + u_hat.y);

    const float E = 0.035;
    float sh = sin(ph * 0.5), rt = sqrt(sh * sh + E);
    float crest = 1.0 + sqrt(E) - rt;          // скруглённый гребень
    float dCrest = -0.25 * sin(ph) / rt;
    float base = 0.5 + 0.5 * sin(ph), dBase = 0.5 * cos(ph);
    float m = mix(base, crest, 0.55), dm = mix(dBase, dCrest, 0.55);
    float amp = 0.55 + 0.45 * sin(ph * 0.23 + r.y * 5.0);
    float dAmp = 0.45 * 0.23 * cos(ph * 0.23 + r.y * 5.0);
    float h = m * amp;

    // Наклон: dh/dph в каждом пикселе × градиент гладкого ph
    vec2 dph = vec2(dFdx(ph), dFdy(ph));
    vec2 g = (dm * amp + m * dAmp) * dph * u_res.y * (0.22 * u_fold);
    vec3 n = normalize(vec3(-g, 1.0));
    const vec3 L = vec3(-0.5, 0.6, 0.62) / 0.997196;                  // normalize(-0.5, 0.6, 0.62)
    const vec3 Hv = vec3(-0.501406, 0.601687, 1.621743) / 1.800968;   // normalize(L + (0, 0, 1))
    float dif = clamp(dot(n, L), 0.0, 1.0);
    float spec = pow(max(dot(n, Hv), 0.0), 22.0);

    // 4. Свет, яркость, насыщенность — в OKLab. Умножение sRGB гасило вместе
    // с яркостью и насыщенность: светло-розовый в тени становился серым,
    // бежевый — коричневым. Здесь меняется светлота L, а насыщенность
    // убывает медленнее (√ от изменения L), и цвет остаётся узнаваемым.
    // Средний множитель рельефа ~1 (0.79 — среднее 0.64 + 0.52·h): складки
    // не затемняют ткань в целом, только перераспределяют свет.
    float shade = mix(1.0, (0.64 + 0.52 * h) / 0.79, u_fold) // впадины в тени, гребни на свету
                * mix(1.0, 0.8 + 0.3 * dif, u_fold)          // боковой свет подчёркивает рельеф
                * u_lum;
    vec2 v = uv - 0.5;
    shade *= 1.0 - 0.4 * dot(v, v);                          // виньетка
    // Множитель яркости sRGB k ≈ множитель светлоты OKLab k^0.73.
    float lr = pow(shade, 0.73);
    float lit = min(lab.x * lr, 1.0);
    lab = vec3(lit, lab.yz * sqrt(lit / max(lab.x, 1e-4)) * u_sat);
    vec3 col = oklabToSrgb(lab);
    col += spec * u_gloss * u_fold * (col * 0.9 + 0.12);    // шёлковый блик
    // Фильтр из настроек (saturate/contrast/brightness), как сделал бы CSS,
    // но без отдельного прохода композитора по всему экрану.
    col = clamp(u_post * clamp(col, 0.0, 1.0) + u_postOffset, 0.0, 1.0);

    // 5. Дизеринг
    vec2 fc = gl_FragCoord.xy + u_dither;
    float ign = fract(52.9829189 * fract(dot(fc, vec2(0.06711056, 0.00583715))));
    col += (ign - 0.5) / 160.0;

    return vec4(clamp(col, 0.0, 1.0), 1.0);
}
`

// Однопроходный вариант: поля шума считаются в каждом пикселе.
// Запасной путь для видеокарт без рендера во float-текстуру.
export const SILK_FRAG_SRC = /* glsl */ `${SILK_COMMON}${SILK_SHADE}
void main() {
    vec2 uv = gl_FragCoord.xy / u_res;
    vec2 p = silkCoord(uv, u_res.x / u_res.y);
    outColor = silkShade(uv, p, silkFields(p));
}
`

// Проход 1: поля шума в уменьшенную текстуру. Нормированные координаты uv
// центров её текселей совпадают с теми, по которым проход 2 читает текстуру.
export const SILK_FIELD_FRAG_SRC = /* glsl */ `${SILK_COMMON}
void main() {
    vec2 uv = gl_FragCoord.xy / u_fieldRes;
    outColor = silkFields(silkCoord(uv, u_res.x / u_res.y));
}
`

// Проход 2: полное разрешение, поля — из текстуры с билинейной интерполяцией.
export const SILK_SHADE_FRAG_SRC = /* glsl */ `${SILK_COMMON}${SILK_SHADE}
void main() {
    vec2 uv = gl_FragCoord.xy / u_res;
    vec2 p = silkCoord(uv, u_res.x / u_res.y);
    outColor = silkShade(uv, p, texture(u_fields, uv));
}
`

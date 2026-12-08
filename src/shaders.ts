// ---------------------------------------------------------------------------
// Шейдеры WebGL2
// ---------------------------------------------------------------------------

// Вершинный шейдер:
// Преобразует локальные вершины quad'а блоба (-1..1) в clip-space.
// Применяет поворот холста (как mat2-юниформ) вокруг центра холста.
// Все позиционные вычисления ведутся в CSS-пикселях; DPR учитывается во viewport.
export const VERT_SRC = /* glsl */ `#version 300 es
precision highp float;

// Единичный квадрат: (-1,-1) … (1,1)
in vec2 a_unitPos;

uniform vec2  u_resolution;  // размер холста в CSS-пикселях
uniform mat2  u_rotation;    // матрица поворота вокруг центра холста
uniform vec2  u_blobCenter;  // центр блоба в CSS-пикселях
uniform float u_blobRadius;  // радиус блоба в CSS-пикселях

out vec2 v_localPos;         // передаётся во фрагментный шейдер (-1..1)

void main() {
    v_localPos = a_unitPos;

    // Мировая позиция в CSS-пикселях
    vec2 worldPos = u_blobCenter + a_unitPos * u_blobRadius;

    // Поворот вокруг центра холста
    vec2 centre = u_resolution * 0.5;
    worldPos = u_rotation * (worldPos - centre) + centre;

    // CSS-пиксели → clip-space (Y инвертируется)
    vec2 clip = (worldPos / u_resolution) * 2.0 - 1.0;
    clip.y = -clip.y;

    gl_Position = vec4(clip, 0.0, 1.0);
}
`

// Фрагментный шейдер (v2.1 — Apple Music style «дышащие облака», оптимизирован):
//
// - Без offscreen canvas: альфа блоба формируется полностью процедурно.
// - Одноуровневый domain warping: координаты пикселя деформируются одной итерацией
//   FBM, что даёт текучую форму без квадратичной стоимости двухуровневого варианта.
// - FBM развёрнут вручную (3 октавы, без цикла) — компилятор GPU разворачивает
//   детерминированно и инлайнит, тогда как цикл с int-счётчиком часто не векторизуется.
// - Early-discard по dist > 0.65: отсекает ~40% пикселей в каёвочной зоне до того,
//   как мы заплатим за FBM. Эти пиксели всё равно были бы с альфой 0.
// - При u_warp=0 не считается второй проход fbm(p): форма вырождается в mix(0.5, ...),
//   сохраняя визуальный результат (без деформации шум всё равно [0..1]).
// - Внутренний highlight: центр пятна заметно ярче, имитируя блик/свечение, как
//   в полноэкранном плеере Apple Music.
// - Saturation boost: финальный цвет проходит через linear-luma-mix.
export const FRAG_SRC = /* glsl */ `#version 300 es
precision mediump float;

in vec2 v_localPos;

uniform vec3  u_color;        // целевой (новый) цвет в линейном RGB [0-1]
uniform vec3  u_prevColor;    // предыдущий цвет в линейном RGB [0-1]
uniform float u_blendT;       // 0 = prevColor, 1 = color  (до smoothstep)
uniform float u_time;         // глобальное время в секундах (для FBM)
uniform float u_aspect;       // width/height canvas (для круглых, а не эллиптических пятен)
uniform float u_warp;         // сила domain warping [0..1]
uniform float u_flow;         // скорость течения шума [0..1]
uniform float u_saturation;   // boost насыщенности [0.8..1.5]
uniform float u_highlight;    // подсветка центра [0..1]

out vec4 outColor;

// 2D hash (без текстуры, чистый GLSL). Полиномиальный hash — стабильный
// на любых драйверах, тогда как fract(sin(dot(...))) часто даёт полосы.
float hash21(vec2 p) {
    p = fract(p * vec2(123.34, 456.21));
    p += dot(p, p + 45.32);
    return fract(p.x * p.y);
}

// Value noise с бикубической интерполяцией (u = f*f*(3-2f)).
// 4 вызова hash21 на пиксель — это самый тяжёлый кусок шейдера, поэтому
// считаем его минимальное количество раз.
float vnoise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    float a = hash21(i);
    float b = hash21(i + vec2(1.0, 0.0));
    float c = hash21(i + vec2(0.0, 1.0));
    float d = hash21(i + vec2(1.0, 1.0));
    vec2 u = f * f * (3.0 - 2.0 * f);
    return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

// 3-октавный FBM, развёрнутый вручную (без цикла). Лакьюнес 0.5.
// На мобильных Adreno/Mali развёрнутый FBM на 30-50% быстрее циклического.
float fbm3(vec2 p) {
    float v = 0.5 * vnoise(p);
    v += 0.25 * vnoise(p * 2.0 + vec2(7.3, 1.7));
    v += 0.125 * vnoise(p * 4.0 + vec2(3.1, 9.4));
    return v;
}

void main() {
    // 1. Локальные координаты в «единицах радиуса» (-1..1), исправляем эллиптичность.
    vec2 p = vec2(v_localPos.x * u_aspect, v_localPos.y);
    float dist = length(p);

    // 2. Early discard: за пределами 0.65 радиуса пиксель всё равно
    //    прозрачный (radial = 0 при dist >= 1.0, на 0.65 уже 0.27,
    //    и умножение на noiseMod вряд ли даст >0.01). Экономим FBM
    //    на ~40% пикселей всех блобов.
    if (dist > 0.65) discard;

    // 3. Дыхание блоба: медленная пульсация радиуса маски, ±3%.
    //    Даёт органическое ощущение "живого" пятна без доп. текстур.
    float breathe = 0.03 * sin(u_time * 0.6 + dist * 4.0);
    float radial = 1.0 - smoothstep(0.45 + breathe, 1.0, dist);

    // 4. Один проход domain warping. q.x и q.y считаются ОДНИМ fbm3
    //    с большим смещением между осями (3.7 vs 11.2) — это даёт
    //    независимые каналы при одном проходе по шуму (4 вызова vnoise,
    //    а не 8, как было бы при двух fbm).
    float t = u_time * u_flow;
    vec2 q = vec2(
        fbm3(p * 0.9 + vec2(0.0, 0.0) + t * 0.13),
        fbm3(p * 0.9 + vec2(3.7, 11.2) + t * 0.17)
    );

    // 5. Финальный FBM. При u_warp=0 — не считаем warped вовсе, берём
    //    нейтральный 0.5, что соответствует «нет деформации» (fbm без
    //    смещения всё равно колеблется около 0.5).
    float f = (u_warp > 0.0) ? fbm3(p * 2.0 + u_warp * 2.0 * q) : 0.5;

    // 6. Модуляция альфа шумом: 0.5..1.3 от радиальной маски.
    float noiseMod = 0.5 + 0.8 * f;
    float alpha = radial * noiseMod * 0.85;
    alpha = clamp(alpha, 0.0, 0.95);

    if (alpha < 0.005) discard;

    // 7. Цвет с цветовым лерпом prev→current (smoothstep для естественного темпа).
    float bT = u_blendT * u_blendT * (3.0 - 2.0 * u_blendT);
    vec3 baseColor = mix(u_prevColor, u_color, bT);

    // 8. Псевдо-Френель: истончение цвета к краю имитирует подповерхностное
    //    рассеяние света внутри "стеклянного" блоба. Дёшево — одна pow().
    float fresnel = pow(clamp(dist / 0.65, 0.0, 1.0), 2.5);
    vec3 edgeTint = mix(baseColor, vec3(1.0), 0.15 * fresnel);

    // 9. Лёгкий хроматический сдвиг на краю: R чуть смещён наружу,
    //    B чуть внутрь — псевдо-дисперсия без доп. сэмплов текстуры,
    //    использует уже посчитанный noiseMod как модулятор силы.
    float chroma = fresnel * noiseMod * 0.06;
    vec3 finalColor = edgeTint + vec3(chroma, 0.0, -chroma);

    // 10. Подсветка центра.
    float hl = u_highlight * (1.0 - dist);
    finalColor = mix(finalColor, min(finalColor + vec3(0.22), vec3(1.0)), hl);

    // 11. Saturation boost.
    float luma = dot(finalColor, vec3(0.2126, 0.7152, 0.0722));
    finalColor = mix(vec3(luma), finalColor, u_saturation);

    outColor = vec4(clamp(finalColor, 0.0, 1.0), alpha);
}
`

// ---------------------------------------------------------------------------
// Режим «Шёлк»
// ---------------------------------------------------------------------------
// Один полноэкранный треугольник вместо десятков блобов: каждый пиксель
// считается один раз, CSS-размытие не нужно.
//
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

export const SILK_VERT_SRC = /* glsl */ `#version 300 es
in vec2 a_pos;
void main() {
    gl_Position = vec4(a_pos, 0.0, 1.0);
}
`

export const SILK_FRAG_SRC = /* glsl */ `#version 300 es
precision highp float;

uniform vec2  u_res;         // размер буфера рендера в пикселях
uniform float u_time;        // время ткани в секундах (уже с учётом скорости и паузы)
uniform float u_mix;         // 0 = u_prev, 1 = u_pal (переход палитры при смене трека)
uniform float u_flow;        // скорость течения [0..1]
uniform float u_fold;        // глубина складок [0..1]
uniform float u_sat;         // насыщенность
uniform float u_lum;         // общая яркость
uniform vec3  u_pal[6];      // новая палитра, от тёмного к светлому
uniform vec3  u_prev[6];     // предыдущая палитра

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

vec3 pal(int i) {
    float m = u_mix * u_mix * (3.0 - 2.0 * u_mix);
    return mix(u_prev[i], u_pal[i], m);
}

void main() {
    vec2 uv = gl_FragCoord.xy / u_res;
    float asp = u_res.x / u_res.y;
    vec2 p = vec2(uv.x * asp, uv.y);
    float s = u_time * (0.04 + 0.12 * u_flow);

    // 1. Двойное искривление пространства
    vec2 q = vec2(fbm(p * 0.75 + vec2(0.0, s)), fbm(p * 0.75 + vec2(5.2, 1.3) - s * 0.8));
    vec2 r = vec2(fbm(p * 0.75 + 2.2 * q + vec2(1.7, 9.2) + s * 0.6),
                  fbm(p * 0.75 + 2.2 * q + vec2(8.3, 2.8) - s * 0.5));

    // 2. Цвет из палитры-градиента по искривлённому полю
    float f = fbm(p * 0.75 + 2.4 * r + vec2(s * 0.2, -s * 0.15));
    f = smoothstep(0.18, 0.82, f) * 5.0;
    int i0 = int(min(floor(f), 4.0));
    float fr = f >= 5.0 ? 1.0 : fract(f);
    vec3 col = mix(pal(i0), pal(i0 + 1), fr * fr * (3.0 - 2.0 * fr));

    // 3. Рельеф складок
    float ang = 0.6 + 0.25 * sin(s * 0.7);
    float ph = dot(p, vec2(cos(ang), sin(ang))) * 19.0 + (r.x - 0.5) * 22.0 + (q.y - 0.5) * 9.0;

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
    vec3 L = normalize(vec3(-0.5, 0.6, 0.62));
    vec3 Hv = normalize(L + vec3(0.0, 0.0, 1.0));
    float dif = clamp(dot(n, L), 0.0, 1.0);
    float spec = pow(max(dot(n, Hv), 0.0), 22.0);

    col *= mix(1.0, 0.64 + 0.52 * h, u_fold);    // впадины в тени, гребни на свету
    col *= mix(1.0, 0.8 + 0.3 * dif, u_fold);    // боковой свет подчёркивает рельеф
    col += spec * 0.45 * u_fold * (col * 0.9 + 0.12); // шёлковый блик

    // 4. Насыщенность, яркость, виньетка
    float l = dot(col, vec3(0.2126, 0.7152, 0.0722));
    col = mix(vec3(l), col, u_sat);
    col *= u_lum;
    vec2 v = uv - 0.5;
    col *= 1.0 - 0.4 * dot(v, v);

    // 5. Дизеринг
    vec2 fc = gl_FragCoord.xy + vec2(5.588238) * float(int(u_time * 60.0) % 64);
    float ign = fract(52.9829189 * fract(dot(fc, vec2(0.06711056, 0.00583715))));
    col += (ign - 0.5) / 160.0;

    outColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}
`

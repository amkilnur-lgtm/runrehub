import type { ZonePercentages } from "./zone-shares.js";
import fs from "node:fs";
import { createRequire } from "node:module";

import { Resvg } from "@resvg/resvg-js";
import satori from "satori";

// Карточки-картинки для Telegram: итоги недели/месяца и пробежка.
// satori верстает флексбокс-разметку в SVG, resvg растеризует в PNG —
// без браузера, работает и в alpine-контейнере.
// Пропорции держим не выше ~4:5: более вытянутое фото Telegram показывает
// узкой полосой с размытыми полями по бокам.

const require = createRequire(import.meta.url);

type FontWeight = 500 | 600 | 700 | 800;
type Font = { name: string; data: Buffer; weight: FontWeight; style: "normal" };

function loadFonts(): Font[] {
  const fonts: Font[] = [];
  const add = (name: string, pkg: string, file: string, weight: FontWeight) => {
    // кириллица и латиница (с цифрами) в fontsource — отдельные файлы. Под одним
    // именем satori берёт первый и не ищет глиф дальше, поэтому имена разные,
    // а в стилях — список «Имя, Имя Cyr»
    for (const [subset, fontName] of [["latin", name], ["cyrillic", `${name} Cyr`]] as const) {
      const path = require.resolve(`@fontsource/${pkg}/files/${file}-${subset}-${weight}-normal.woff`);
      fonts.push({ name: fontName, data: fs.readFileSync(path), weight, style: "normal" });
    }
  };
  add("Unbounded", "unbounded", "unbounded", 800);
  add("Manrope", "manrope", "manrope", 500);
  add("Manrope", "manrope", "manrope", 700);
  return fonts;
}

let cachedFonts: Font[] | null = null;
function fonts() {
  cachedFonts ??= loadFonts();
  return cachedFonts;
}

const DISPLAY_FONT = "Unbounded, Unbounded Cyr";
const TEXT_FONT = "Manrope, Manrope Cyr";

const WIDTH = 1080;
const PAD = 56;
const GAP = 24;
const CONTENT_WIDTH = WIDTH - PAD * 2;

const COLOR = {
  bg: "#000000",
  tile: "#1c1c1e",
  text: "#ffffff",
  muted: "#8e8e93",
  // мелкие подписи светлее основного серого: в ленте Telegram карточка ужата в ~4.5 раза
  label: "#aeaeb2",
  icon: "#8a8f98",
  accent: "#e5463a",
  zones: ["#5b8def", "#34c77b", "#f5b440", "#f08037", "#e5463a"]
};

type Node = { type: string; props: Record<string, unknown> };
type Child = Node | string | null | false;

function h(type: string, props: Record<string, unknown> | null, ...children: Child[]): Node {
  const list = children.filter((child): child is Node | string => Boolean(child));
  // satori требует явный display у div с несколькими детьми — ставим flex по умолчанию
  const style = props?.style as Record<string, unknown> | undefined;
  // Размеры карточек включают внутренние отступы. С Satori 0.65 это задаём явно.
  const nextProps =
    type === "div" && !style?.display ? { ...props, style: { display: "flex", boxSizing: "border-box", ...style } } : props;
  return {
    type,
    props: { ...nextProps, children: list.length === 1 ? list[0] : list }
  };
}

// Иконки lucide (24×24, обводка) — как на карточках в приложении
const ICONS: Record<string, Child[]> = {
  distance: [
    h("path", { d: "M18 8l4 4-4 4" }),
    h("path", { d: "M2 12h20" }),
    h("path", { d: "M6 8l-4 4 4 4" })
  ],
  time: [
    h("line", { x1: 10, x2: 14, y1: 2, y2: 2 }),
    h("line", { x1: 12, x2: 15, y1: 14, y2: 11 }),
    h("circle", { cx: 12, cy: 14, r: 8 })
  ],
  pace: [
    h("path", {
      d: "M4 14a1 1 0 0 1-.78-1.63l9.9-10.2a.5.5 0 0 1 .86.46l-1.92 6.02A1 1 0 0 0 13 10h7a1 1 0 0 1 .78 1.63l-9.9 10.2a.5.5 0 0 1-.86-.46l1.92-6.02A1 1 0 0 0 11 14z"
    })
  ],
  heart: [
    h("path", {
      d: "M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z"
    })
  ],
  calories: [
    h("path", {
      d: "M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.38-.5-2-1-3-1.072-2.143-.224-4.054 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 1 1-14 0c0-1.153.433-2.294 1-3a2.5 2.5 0 0 0 2.5 2.5z"
    })
  ],
  workouts: [
    h("path", {
      d: "M22 12h-2.48a2 2 0 0 0-1.93 1.46l-2.35 8.36a.25.25 0 0 1-.48 0L9.24 2.18a.25.25 0 0 0-.48 0l-2.35 8.36A2 2 0 0 1 4.49 12H2"
    })
  ],
  elevation: [h("path", { d: "m8 3 4 8 5-5 5 15H2L8 3z" })]
};

function icon(name: keyof typeof ICONS, size: number) {
  return h(
    "svg",
    {
      width: size,
      height: size,
      viewBox: "0 0 24 24",
      fill: "none",
      stroke: COLOR.icon,
      strokeWidth: 1.6,
      strokeLinecap: "round",
      strokeLinejoin: "round"
    },
    ...ICONS[name]!
  );
}

export type StatTile = { value: string; unit: string | null; label: string; icon: keyof typeof ICONS };

// Замер Unbounded 800: цифра ~0.84em, двоеточие/точка ~0.4em, прочее ~0.9em
function displayTextEm(text: string) {
  let em = 0;
  for (const char of text) {
    em += /[0-9]/.test(char) ? 0.84 : /[:.]/.test(char) ? 0.4 : 0.9;
  }
  return Math.max(em, 1);
}

// Manrope 500: в среднем ~0.56em на символ
function textWidth(text: string, fontSize: number) {
  return text.length * fontSize * 0.56;
}

function fitFont(text: string, maxWidth: number, maxSize: number) {
  return Math.min(maxSize, Math.floor(maxWidth / displayTextEm(text)));
}

// Крупная плитка (итоги, 2 колонки): число, под ним «единица · подпись», иконка справа
const WIDE_VALUE_MAX = 84;

function wideValueFont(stat: StatTile, width: number) {
  return fitFont(stat.value, width - 40 - 36 - 44 - 16, WIDE_VALUE_MAX);
}

function wideTile(stat: StatTile, width: number, fontSize: number) {
  return h(
    "div",
    {
      style: {
        flexDirection: "column",
        justifyContent: "space-between",
        width,
        height: 200,
        padding: "36px 36px 34px 40px",
        borderRadius: 44,
        backgroundColor: COLOR.tile,
        position: "relative"
      }
    },
    h("div", { style: { position: "absolute", top: 38, right: 36 } }, icon(stat.icon, 44)),
    h(
      "div",
      { style: { height: 84, alignItems: "center" } },
      h(
        "div",
        { style: { fontFamily: DISPLAY_FONT, fontSize, lineHeight: 1, letterSpacing: -2, color: COLOR.text } },
        stat.value
      )
    ),
    h(
      "div",
      { style: { fontFamily: TEXT_FONT, fontWeight: 500, fontSize: 32, color: COLOR.label } },
      stat.unit ? `${stat.unit} · ${stat.label}` : stat.label
    )
  );
}

// Компактная плитка (пробежка, 3 колонки): сверху иконка и подпись, ниже число с единицей
const COMPACT_VALUE_MAX = 66;
const COMPACT_UNIT_SIZE = 28;

function compactValueFont(stat: StatTile, width: number) {
  const inner = width - 32 - 28;
  // +4px запаса: без него «/км» переносилось на вторую строку
  const unitWidth = stat.unit ? textWidth(stat.unit, COMPACT_UNIT_SIZE) + 14 : 0;
  return fitFont(stat.value, inner - unitWidth, COMPACT_VALUE_MAX);
}

function compactTile(stat: StatTile, width: number, fontSize: number) {
  return h(
    "div",
    {
      style: {
        flexDirection: "column",
        justifyContent: "space-between",
        width,
        height: 186,
        padding: "28px 28px 30px 32px",
        borderRadius: 40,
        backgroundColor: COLOR.tile
      }
    },
    h(
      "div",
      { style: { alignItems: "center" } },
      icon(stat.icon, 34),
      h(
        "div",
        { style: { fontFamily: TEXT_FONT, fontWeight: 500, fontSize: 32, color: COLOR.label, marginLeft: 10 } },
        stat.label
      )
    ),
    h(
      "div",
      { style: { alignItems: "flex-end", height: 66 } },
      h(
        "div",
        { style: { fontFamily: DISPLAY_FONT, fontSize, lineHeight: 1, letterSpacing: -1.5, color: COLOR.text } },
        stat.value
      ),
      stat.unit
        ? h(
            "div",
            {
              style: {
                fontFamily: TEXT_FONT,
                fontWeight: 700,
                fontSize: COMPACT_UNIT_SIZE,
                color: COLOR.label,
                whiteSpace: "nowrap",
                flexShrink: 0,
                marginLeft: 10,
                marginBottom: 2
              }
            },
            stat.unit
          )
        : null
    )
  );
}

function tileGrid(stats: StatTile[], columns: 2 | 3) {
  const width = Math.floor((CONTENT_WIDTH - GAP * (columns - 1)) / columns);
  // один размер цифр на всю сетку — по самому длинному значению, иначе
  // «1:00:04» выходит мельче соседей и сетка смотрится неровной
  const fontSize = Math.min(
    ...stats.map((stat) => (columns === 2 ? wideValueFont(stat, width) : compactValueFont(stat, width)))
  );
  return h(
    "div",
    { style: { flexWrap: "wrap", gap: GAP, width: CONTENT_WIDTH } },
    ...stats.map((stat) => (columns === 2 ? wideTile(stat, width, fontSize) : compactTile(stat, width, fontSize)))
  );
}

// Имя спортсмена — крупно (его ищут глазами в общем чате), ниже «Итоги · Сентябрь»
function header(kicker: string, title: string, athleteName: string) {
  const titleText = `${kicker} · ${title}`;
  const titleSize = fitFont(titleText, CONTENT_WIDTH, 50);
  const nameSize = Math.min(56, Math.floor(CONTENT_WIDTH / Math.max(athleteName.length * 0.62, 1)));
  return h(
    "div",
    { style: { flexDirection: "column", marginBottom: 28 } },
    h(
      "div",
      { style: { fontFamily: TEXT_FONT, fontWeight: 700, fontSize: nameSize, lineHeight: 1.1, color: COLOR.text } },
      athleteName
    ),
    h(
      "div",
      {
        style: {
          alignItems: "center",
          fontFamily: DISPLAY_FONT,
          fontSize: titleSize,
          lineHeight: 1.1,
          color: COLOR.muted,
          marginTop: 14
        }
      },
      kicker,
      h("div", {
        style: { width: 10, height: 10, borderRadius: 5, backgroundColor: COLOR.accent, margin: "6px 18px 0" }
      }),
      h("div", { style: { color: COLOR.text } }, title)
    )
  );
}

function zonesBlock(zones: ZonePercentages) {
  const items = zones.map(({ label, percent }) => ({ label, value: percent }));
  // ширины полосы нормируем к 100%: при сумме больше 100 сегменты вылезают за
  // полосу, и resvg падает с паникой, которая роняет весь процесс Node
  const zoneTotal = Math.max(
    1,
    items.reduce((sum, item) => sum + Math.max(0, item.value), 0)
  );
  // в легенде только зоны, где было время: три «0%» места занимают, а не сообщают
  const legend = items.map((item, index) => ({ item, index })).filter(({ item }) => item.value > 0);
  const stacked = legend.length >= 4;
  return h(
    "div",
    {
      style: {
        flexDirection: "column",
        marginTop: GAP,
        padding: "24px 40px 26px",
        borderRadius: 40,
        backgroundColor: COLOR.tile
      }
    },
    h(
      "div",
      { style: { justifyContent: "space-between", alignItems: "center", marginBottom: 16 } },
      h("div", { style: { fontFamily: TEXT_FONT, fontWeight: 500, fontSize: 30, color: COLOR.label } }, "зоны пульса")
    ),
    h(
      "div",
      { style: { height: 18, borderRadius: 9, overflow: "hidden", backgroundColor: "#2c2c2e" } },
      ...items.map((item, index) =>
        item.value > 0
          ? h("div", {
              style: { width: `${(item.value / zoneTotal) * 100}%`, height: 18, backgroundColor: COLOR.zones[index] }
            })
          : null
      )
    ),
    h(
      "div",
      { style: { justifyContent: stacked ? "space-between" : "flex-start", gap: stacked ? 0 : 56, marginTop: 16 } },
      ...legend.map(({ item, index }) =>
        h(
          "div",
          { style: { flexDirection: stacked ? "column" : "row", alignItems: "center", gap: stacked ? 4 : 10 } },
          h(
            "div",
            { style: { alignItems: "center", gap: 8, fontFamily: TEXT_FONT, fontWeight: 500, fontSize: stacked ? 26 : 30, color: COLOR.label } },
            h("div", { style: { width: 12, height: 12, borderRadius: 6, backgroundColor: COLOR.zones[index] } }),
            item.label
          ),
          h("div", { style: { fontFamily: DISPLAY_FONT, fontSize: stacked ? 32 : 38, color: COLOR.text } }, `${item.value}%`)
        )
      )
    )
  );
}

// Подпись бренда: RUNNING белым, REHAB фирменным красным, адрес справа
function footer() {
  return h(
    "div",
    {
      style: {
        alignItems: "center",
        justifyContent: "space-between",
        marginTop: 24,
        paddingTop: 22,
        borderTop: "2px solid #1c1c1e"
      }
    },
    h(
      "div",
      { style: { alignItems: "center", fontFamily: DISPLAY_FONT, fontSize: 28, letterSpacing: 5 } },
      h("div", { style: { width: 13, height: 13, borderRadius: 7, backgroundColor: COLOR.accent, marginRight: 16 } }),
      h("div", { style: { color: COLOR.text } }, "RUNNING"),
      h("div", { style: { color: COLOR.accent, marginLeft: 14 } }, "REHAB")
    ),
    h(
      "div",
      { style: { fontFamily: TEXT_FONT, fontWeight: 700, fontSize: 26, color: COLOR.muted, letterSpacing: 1 } },
      "runrehab.ru"
    )
  );
}

// --- Карта под треком ---
// Тот же подход, что у RouteStaticMap на сайте: мозаика растровых тайлов в
// проекции Web Mercator, трек в тех же координатах поверх. Тайл 512 px на
// масштабе карточки — крупные подписи, читаются на телефоне.

const MAP_TILE = 512;
const ROUTE_CASING = "#181b26";
// отступ трека от краёв блока карты: меньше — маршрут крупнее
const ROUTE_INSET = 30;
const MAP_MAX_ZOOM = 18;
const MAP_FETCH_TIMEOUT_MS = 6000;

function mercator(lat: number, lng: number) {
  const rad = (Math.max(-85, Math.min(85, lat)) * Math.PI) / 180;
  return {
    x: (lng + 180) / 360,
    y: (1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2
  };
}

// Только MapTiler (ключ тот же, что у карты на сайте). Стиль basic-v2-dark:
// спокойный серый фон, красный трек на нём читается лучше, чем на синем
// streets-v2-dark с сайта. Без ключа карты нет: CARTO без ключа отдаёт заглушку
function mapTileUrl(z: number, x: number, y: number) {
  const apiKey = process.env.VITE_MAP_API_KEY?.trim();
  return apiKey ? `https://api.maptiler.com/maps/basic-v2-dark/256/${z}/${x}/${y}@2x.png?key=${apiKey}` : null;
}

async function fetchTile(url: string) {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(MAP_FETCH_TIMEOUT_MS),
    headers: { "User-Agent": "RunRehab report cards (runrehab.ru)" }
  });
  if (!response.ok) {
    throw new Error(`MAP_TILE_FAILED ${response.status}`);
  }
  return `data:image/png;base64,${Buffer.from(await response.arrayBuffer()).toString("base64")}`;
}

type RouteLayout = {
  d: string;
  start: [number, number];
  finish: [number, number];
  tiles: Array<{ src: string; left: number; top: number; size: number }>;
};

async function layoutRoute(
  points: Array<[number, number]>,
  width: number,
  height: number,
  inset: number | { x: number; y: number; centerY?: number },
  withMap: boolean
): Promise<RouteLayout> {
  const insetX = typeof inset === "number" ? inset : inset.x;
  const insetY = typeof inset === "number" ? inset : inset.y;
  // где по вертикали должен стоять центр трека (по умолчанию — центр блока)
  const centerYPx = typeof inset === "number" ? height / 2 : inset.centerY ?? height / 2;
  const step = Math.max(1, Math.floor(points.length / 700));
  const sampled = points.filter((_, index) => index % step === 0 || index === points.length - 1);
  const projected = sampled.map(([lat, lng]) => mercator(lat, lng));
  const minX = Math.min(...projected.map((p) => p.x));
  const maxX = Math.max(...projected.map((p) => p.x));
  const minY = Math.min(...projected.map((p) => p.y));
  const maxY = Math.max(...projected.map((p) => p.y));

  // масштаб, при котором трек целиком влезает с отступом; зум дробный:
  // тайлы ближайшего меньшего зума растягиваем (до 2×), трек занимает весь блок
  const spanX = Math.max(maxX - minX, 1e-9);
  const spanY = Math.max(maxY - minY, 1e-9);
  const fitScale = Math.min((width - insetX * 2) / spanX, (height - insetY * 2) / spanY);
  const worldSize = Math.min(fitScale, MAP_TILE * 2 ** MAP_MAX_ZOOM);
  const zoom = Math.max(1, Math.min(MAP_MAX_ZOOM, Math.floor(Math.log2(worldSize / MAP_TILE))));
  const tileSize = worldSize / 2 ** zoom;

  const centerX = ((minX + maxX) / 2) * worldSize;
  const centerY = ((minY + maxY) / 2) * worldSize;
  const originX = centerX - width / 2;
  const originY = centerY - centerYPx;

  const coords = projected.map(
    (p) =>
      [Number((p.x * worldSize - originX).toFixed(1)), Number((p.y * worldSize - originY).toFixed(1))] as [
        number,
        number
      ]
  );
  const d = coords.map(([x, y], index) => `${index === 0 ? "M" : "L"}${x} ${y}`).join(" ");

  const tiles: RouteLayout["tiles"] = [];
  if (withMap && mapTileUrl(0, 0, 0)) {
    const maxIndex = 2 ** zoom - 1;
    const firstX = Math.floor(originX / tileSize);
    const lastX = Math.floor((originX + width) / tileSize);
    const firstY = Math.floor(originY / tileSize);
    const lastY = Math.floor((originY + height) / tileSize);
    const jobs: Array<Promise<void>> = [];
    for (let tx = firstX; tx <= lastX; tx += 1) {
      for (let ty = firstY; ty <= lastY; ty += 1) {
        if (ty < 0 || ty > maxIndex) {
          continue;
        }
        const wrappedX = ((tx % (maxIndex + 1)) + maxIndex + 1) % (maxIndex + 1);
        // +1px перекрытия, чтобы между растянутыми тайлами не просвечивали швы
        const left = Math.floor(tx * tileSize - originX);
        const top = Math.floor(ty * tileSize - originY);
        const size = Math.ceil(tileSize) + 1;
        jobs.push(
          fetchTile(mapTileUrl(zoom, wrappedX, ty)!).then((src) => {
            tiles.push({ src, left, top, size });
          })
        );
      }
    }
    await Promise.all(jobs);
  }

  return { d, start: coords[0]!, finish: coords[coords.length - 1]!, tiles };
}

async function routeBlock(points: Array<[number, number]>) {
  const width = CONTENT_WIDTH;
  const height = 290;
  let layout: RouteLayout;
  try {
    layout = await layoutRoute(points, width, height, ROUTE_INSET, true);
  } catch {
    // тайлы не скачались — рисуем трек на однотонном фоне, карточка важнее карты
    layout = await layoutRoute(points, width, height, ROUTE_INSET, false);
  }
  const hasMap = layout.tiles.length > 0;
  return h(
    "div",
    {
      style: {
        width,
        height,
        marginBottom: GAP,
        borderRadius: 40,
        backgroundColor: COLOR.tile,
        overflow: "hidden",
        position: "relative"
      }
    },
    ...layout.tiles.map((tile) =>
      h("img", {
        src: tile.src,
        width: tile.size,
        height: tile.size,
        style: { position: "absolute", left: tile.left, top: tile.top, width: tile.size, height: tile.size }
      })
    ),
    h(
      "svg",
      { width, height, viewBox: `0 0 ${width} ${height}`, style: { position: "absolute", left: 0, top: 0 } },
      // сплошная тёмная обводка, как у карты на сайте в тёмной теме (WorkoutRouteMap);
      // без карты — мягкое свечение, чтобы линия не терялась на однотонном фоне
      hasMap
        ? h("path", { d: layout.d, fill: "none", stroke: ROUTE_CASING, strokeWidth: 12, strokeLinecap: "round", strokeLinejoin: "round" })
        : h("path", { d: layout.d, fill: "none", stroke: COLOR.accent, strokeOpacity: 0.22, strokeWidth: 20, strokeLinecap: "round", strokeLinejoin: "round" }),
      h("path", { d: layout.d, fill: "none", stroke: COLOR.accent, strokeWidth: 6, strokeLinecap: "round", strokeLinejoin: "round" }),
      h("circle", { cx: layout.start[0], cy: layout.start[1], r: 14, fill: "#ffffff" }),
      h("circle", { cx: layout.start[0], cy: layout.start[1], r: 8, fill: "#34c77b" }),
      h("circle", { cx: layout.finish[0], cy: layout.finish[1], r: 14, fill: "#ffffff" }),
      h("circle", { cx: layout.finish[0], cy: layout.finish[1], r: 8, fill: COLOR.accent })
    ),
    hasMap
      ? h(
          "div",
          {
            style: {
              position: "absolute",
              right: 18,
              bottom: 12,
              fontFamily: TEXT_FONT,
              fontWeight: 500,
              fontSize: 16,
              color: "rgba(255,255,255,0.45)"
            }
          },
          "© MapTiler © OpenStreetMap"
        )
      : null
  );
}

async function render(children: Child[]) {
  const tree = h(
    "div",
    {
      style: {
        flexDirection: "column",
        width: WIDTH,
        padding: `${PAD}px ${PAD}px ${PAD - 16}px`,
        backgroundColor: COLOR.bg
      }
    },
    ...children
  );
  // высоту satori считает по содержимому: карточка растёт вместе с блоками
  const svg = await satori(tree as never, { width: WIDTH, fonts: fonts() });
  // 2× для чёткости: Telegram всё равно пережмёт, но текст останется резким
  return new Resvg(svg, { fitTo: { mode: "width", value: WIDTH * 2 } }).render().asPng();
}

// --- форматирование ---

function formatKm(meters: number) {
  return (Math.max(0, meters) / 1000).toFixed(2);
}

export function formatClock(seconds: number) {
  const total = Math.max(0, Math.round(seconds));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, "0")}:${String(secs).padStart(2, "0")}`
    : `${minutes}:${String(secs).padStart(2, "0")}`;
}

function formatPaceValue(speed: number | null) {
  if (!speed || !Number.isFinite(speed) || speed <= 0) {
    return "—";
  }
  const secondsPerKm = Math.round(1000 / speed);
  return `${Math.floor(secondsPerKm / 60)}:${String(secondsPerKm % 60).padStart(2, "0")}`;
}

function formatHeartRate(value: number | null) {
  return value && Number.isFinite(value) && value > 0 ? String(Math.round(value)) : "—";
}

function hasZones(zones: ZonePercentages | null): zones is ZonePercentages {
  return zones?.some(zone => zone.percent > 0) ?? false;
}

// Калорий у старых тренировок нет (Strava-архив) — тогда показываем набор высоты
function energyOrElevationTile(calories: number | null, elevationGain: number): StatTile {
  if (calories && calories > 0) {
    return { value: String(Math.round(calories)), unit: "ккал", label: "калории", icon: "calories" };
  }
  return { value: String(Math.round(elevationGain)), unit: "м", label: "набор", icon: "elevation" };
}

export type PeriodCardInput = {
  athleteName: string;
  title: string;
  totalDistanceMeters: number;
  totalMovingTimeSeconds: number;
  averageSpeed: number | null;
  averageHeartrate: number | null;
  totalCalories: number | null;
  totalElevationGain: number;
  workoutCount: number;
  zonePercentages: ZonePercentages | null;
};

export async function renderPeriodCard(input: PeriodCardInput) {
  const stats: StatTile[] = [
    { value: formatKm(input.totalDistanceMeters), unit: "км", label: "расстояние", icon: "distance" },
    { value: formatClock(input.totalMovingTimeSeconds), unit: null, label: "время", icon: "time" },
    { value: formatPaceValue(input.averageSpeed), unit: "мин/км", label: "темп", icon: "pace" },
    { value: formatHeartRate(input.averageHeartrate), unit: "уд/мин", label: "пульс", icon: "heart" },
    energyOrElevationTile(input.totalCalories, input.totalElevationGain),
    { value: String(input.workoutCount), unit: null, label: pluralWorkouts(input.workoutCount), icon: "workouts" }
  ];
  const zones = hasZones(input.zonePercentages) ? input.zonePercentages : null;
  return render([
    header("Итоги", input.title, input.athleteName),
    tileGrid(stats, 2),
    zones ? zonesBlock(zones) : null,
    footer()
  ]);
}

function pluralWorkouts(count: number) {
  const mod10 = count % 10;
  const mod100 = count % 100;
  if (mod10 === 1 && mod100 !== 11) return "тренировка";
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 10 || mod100 >= 20)) return "тренировки";
  return "тренировок";
}

export type WorkoutCardInput = {
  athleteName: string;
  dateLabel: string;
  distanceMeters: number;
  movingTimeSeconds: number;
  averageSpeed: number | null;
  averageHeartrate: number | null;
  elevationGain: number;
  calories: number | null;
  averageCadence: number | null;
  maxHeartrate: number | null;
  route: Array<[number, number]> | null;
  zonePercentages: ZonePercentages | null;
};

export async function renderWorkoutCard(input: WorkoutCardInput) {
  const route = input.route && input.route.length >= 2 ? input.route : null;
  // шестая плитка — что есть: набор (если калории заняли пятую), каденс, макс. пульс
  const lastTile: StatTile =
    input.calories && input.calories > 0
      ? { value: String(Math.round(input.elevationGain)), unit: "м", label: "набор", icon: "elevation" }
      : input.averageCadence && input.averageCadence > 0
        ? { value: String(Math.round(input.averageCadence)), unit: "шаг/мин", label: "каденс", icon: "workouts" }
        : { value: formatHeartRate(input.maxHeartrate), unit: "уд/мин", label: "макс. пульс", icon: "heart" };
  const stats: StatTile[] = [
    { value: formatKm(input.distanceMeters), unit: "км", label: "дистанция", icon: "distance" },
    { value: formatClock(input.movingTimeSeconds), unit: null, label: "время", icon: "time" },
    { value: formatPaceValue(input.averageSpeed), unit: "/км", label: "темп", icon: "pace" },
    { value: formatHeartRate(input.averageHeartrate), unit: "уд/мин", label: "пульс", icon: "heart" },
    energyOrElevationTile(input.calories, input.elevationGain),
    lastTile
  ];
  const zones = hasZones(input.zonePercentages) ? input.zonePercentages : null;
  return render([
    header("Пробежка", input.dateLabel, input.athleteName),
    route ? await routeBlock(route) : null,
    tileGrid(stats, 3),
    zones ? zonesBlock(zones) : null,
    footer()
  ]);
}

// --- Картинка для сторис (1080×1920) ---
// Кнопка «Поделиться» у пробежки. Сверху во всю ширину — тёмная карта с треком,
// снизу на чёрном — крупная дистанция и три цифры. Верх и низ (по ~220 px)
// в сторис закрывает интерфейс Instagram/Telegram — там только фон.
// Без трека (дорожка, манеж) — тот же ритм, но вместо карты сетка зон пульса.

const STORY_W = 1080;
const STORY_H = 1920;
const STORY_PAD = 78;
const STORY_MAP_H = 1180;
const STORY_HEADER_TOP = 235;
const STORY_STATS_TOP = 1045;
const STORY_LOGO_WIDTH = 356;
const STORY_LOGO_HEIGHT = 139;
const STORY_TEXT_SHADOW = "0 4px 18px rgba(0,0,0,0.92), 0 2px 6px rgba(0,0,0,0.95)";

let storyLogo: string | undefined;

function getStoryLogo() {
  // Логотип подготовлен в размере шапки со сглаженными краями и прозрачным фоном.
  const asset = new URL("../../assets/story-club-logo.png", import.meta.url);
  storyLogo ??= `data:image/png;base64,${fs.readFileSync(asset, "base64")}`;
  return storyLogo;
}

type StoryDecoration = "pine" | "fireworks";
const decorations = new Map<StoryDecoration, string>();

function storyFrame(name: StoryDecoration) {
  let src = decorations.get(name);
  if (!src) {
    const asset = new URL(`../../assets/story-${name}.png`, import.meta.url);
    src = `data:image/png;base64,${fs.readFileSync(asset, "base64")}`;
    decorations.set(name, src);
  }
  return h("img", { src, width: STORY_W, height: STORY_H, style: { position: "absolute", left: 0, top: 0 } });
}

export type StoryCardInput = {
  newYear?: boolean;
  title: string;
  athleteName: string;
  dateLabel: string;
  distanceMeters: number;
  movingTimeSeconds: number;
  averageSpeed: number | null;
  averageHeartrate: number | null;
  elevationGain: number;
  route: Array<[number, number]> | null;
  zonePercentages: ZonePercentages | null;
};

function storyDistance(meters: number) {
  const km = Math.max(0, meters) / 1000;
  return (km >= 100 ? km.toFixed(0) : km.toFixed(km >= 10 ? 1 : 2)).replace(".", ",");
}

async function storyMap(points: Array<[number, number]>) {
  // Оставляем место под свечение линии (22 px) и маркеры старта и финиша.
  const top = STORY_HEADER_TOP + STORY_LOGO_HEIGHT + 62;
  const bottom = STORY_STATS_TOP - 76;
  const box = { x: 130, y: (STORY_MAP_H - (bottom - top)) / 2, centerY: (top + bottom) / 2 };
  let layout: RouteLayout;
  try {
    layout = await layoutRoute(points, STORY_W, STORY_MAP_H, box, true);
  } catch {
    layout = await layoutRoute(points, STORY_W, STORY_MAP_H, box, false);
  }
  return h(
    "div",
    { style: { position: "absolute", left: 0, top: 0, width: STORY_W, height: STORY_MAP_H, backgroundColor: "#16181f", overflow: "hidden" } },
    ...layout.tiles.map((tile) =>
      h("img", {
        src: tile.src,
        width: tile.size,
        height: tile.size,
        style: { position: "absolute", left: tile.left, top: tile.top, width: tile.size, height: tile.size }
      })
    ),
    // затемнение сверху (под шапку) и плавный уход в чёрный снизу
    h("div", {
      style: {
        position: "absolute", left: 0, top: 0, width: STORY_W, height: STORY_MAP_H,
        backgroundImage: "linear-gradient(180deg, rgba(0,0,0,0.92) 0%, rgba(0,0,0,0.68) 29%, rgba(0,0,0,0) 46%, rgba(0,0,0,0) 72%, rgba(0,0,0,1) 98%)"
      }
    }),
    h(
      "svg",
      { width: STORY_W, height: STORY_MAP_H, viewBox: `0 0 ${STORY_W} ${STORY_MAP_H}`, style: { position: "absolute", left: 0, top: 0 } },
      // свечение в три слоя: на тёмной карте трек выглядит как неон
      h("path", { d: layout.d, fill: "none", stroke: COLOR.accent, strokeOpacity: 0.14, strokeWidth: 44, strokeLinecap: "round", strokeLinejoin: "round" }),
      h("path", { d: layout.d, fill: "none", stroke: COLOR.accent, strokeOpacity: 0.3, strokeWidth: 22, strokeLinecap: "round", strokeLinejoin: "round" }),
      h("path", { d: layout.d, fill: "none", stroke: "#ff6b57", strokeWidth: 10, strokeLinecap: "round", strokeLinejoin: "round" }),
      h("circle", { cx: layout.start[0], cy: layout.start[1], r: 20, fill: "#ffffff" }),
      h("circle", { cx: layout.start[0], cy: layout.start[1], r: 11, fill: "#34c77b" }),
      h("circle", { cx: layout.finish[0], cy: layout.finish[1], r: 20, fill: "#ffffff" }),
      h("circle", { cx: layout.finish[0], cy: layout.finish[1], r: 11, fill: COLOR.accent })
    ),
    layout.tiles.length
      ? h(
          "div",
          { style: { position: "absolute", right: STORY_PAD, top: STORY_HEADER_TOP + 111, fontFamily: TEXT_FONT, fontWeight: 500, fontSize: 18, color: "rgba(255,255,255,0.35)" } },
          "© MapTiler © OpenStreetMap"
        )
      : null
  );
}

// Без трека: крупная «полоса пульса» по зонам вместо карты
function storyZonesArt(zones: ZonePercentages | null) {
  const values = zones?.map(zone => zone.percent) ?? [];
  const total = Math.max(1, values.reduce((sum, value) => sum + Math.max(0, value), 0));
  const columns = 24;
  // раскладываем 24 вертикальные полосы пропорционально времени в зонах
  const bars: string[] = [];
  values.forEach((value, index) => {
    const count = Math.round((Math.max(0, value) / total) * columns);
    for (let i = 0; i < count; i += 1) bars.push(COLOR.zones[index]!);
  });
  while (bars.length < columns) bars.push("#2a2c33");
  bars.length = columns;
  return h(
    "div",
    { style: { position: "absolute", left: 0, top: 0, width: STORY_W, height: STORY_MAP_H, alignItems: "flex-end", padding: `0 ${STORY_PAD}px 290px`, gap: 10 } },
    ...bars.map((color, index) =>
      h("div", {
        style: {
          flex: 1,
          height: 220 + Math.round(260 * Math.abs(Math.sin(index * 0.55 + 0.6))),
          borderRadius: 12,
          backgroundColor: color,
          opacity: 0.9
        }
      })
    ),
    h("div", {
      style: {
        position: "absolute", left: 0, top: 0, width: STORY_W, height: STORY_MAP_H,
        backgroundImage: "linear-gradient(180deg, rgba(0,0,0,1) 0%, rgba(0,0,0,0) 34%, rgba(0,0,0,0) 62%, rgba(0,0,0,1) 100%)"
      }
    }),
    zones
      ? h(
          "div",
          { style: { position: "absolute", left: STORY_PAD, top: 904, flexDirection: "column", gap: 14, fontFamily: TEXT_FONT, fontWeight: 700 } },
          h("span", { style: { fontSize: 34, color: COLOR.text, textShadow: STORY_TEXT_SHADOW } }, "Время в пульсовых зонах"),
          h(
            "div",
            { style: { gap: 28, fontSize: 30, color: "#d0d7e3", textShadow: STORY_TEXT_SHADOW } },
            ...zones.map(({ label }, index) =>
              h(
                "div",
                { style: { alignItems: "center", gap: 10 } },
                h("div", { style: { width: 16, height: 16, borderRadius: 8, backgroundColor: COLOR.zones[index]! } }),
                label
              )
            )
          )
        )
      : null
  );
}

function storyStat(value: string, unit: string | null, label: string) {
  return h(
    "div",
    { style: { flexDirection: "column" } },
    h(
      "div",
      { style: { alignItems: "baseline", gap: 8 } },
      h("span", { style: { fontFamily: DISPLAY_FONT, fontWeight: 800, fontSize: 58, color: COLOR.text, letterSpacing: -1, textShadow: STORY_TEXT_SHADOW } }, value),
      unit ? h("span", { style: { fontFamily: TEXT_FONT, fontWeight: 700, fontSize: 28, color: "#c8d0de", textShadow: STORY_TEXT_SHADOW } }, unit) : null
    ),
    h("span", { style: { fontFamily: TEXT_FONT, fontWeight: 700, fontSize: 29, color: "#b6c1d4", marginTop: 8, textTransform: "uppercase", letterSpacing: 1.5, textShadow: STORY_TEXT_SHADOW } }, label)
  );
}

function storyHoursMinutesStat(hours: number, minutes: number, label: string) {
  const numStyle = { fontFamily: DISPLAY_FONT, fontWeight: 800, fontSize: 54, color: COLOR.text, letterSpacing: -1, textShadow: STORY_TEXT_SHADOW };
  const unitStyle = { fontFamily: TEXT_FONT, fontWeight: 700, fontSize: 28, color: "#c8d0de", textShadow: STORY_TEXT_SHADOW };
  return h(
    "div",
    { style: { flexDirection: "column" } },
    h(
      "div",
      { style: { alignItems: "baseline", gap: 6 } },
      h("span", { style: numStyle }, String(hours)),
      h("span", { style: { ...unitStyle, marginRight: minutes > 0 ? 8 : 0 } }, "ч"),
      minutes > 0 ? h("span", { style: numStyle }, String(minutes)) : null,
      minutes > 0 ? h("span", { style: unitStyle }, "м") : null
    ),
    h("span", { style: { fontFamily: TEXT_FONT, fontWeight: 700, fontSize: 29, color: "#b6c1d4", marginTop: 8, textTransform: "uppercase", letterSpacing: 1.5, textShadow: STORY_TEXT_SHADOW } }, label)
  );
}

export async function renderStoryCard(input: StoryCardInput) {
  const route = input.route && input.route.length >= 2 ? input.route : null;
  return renderStoryLayout(
    input,
    storyDistance(input.distanceMeters),
    route ? await storyMap(route) : storyZonesArt(input.zonePercentages),
    [
      storyStat(formatPaceValue(input.averageSpeed), "/км", "темп"),
      storyStat(formatClock(input.movingTimeSeconds), null, "время"),
      input.averageHeartrate
        ? storyStat(formatHeartRate(input.averageHeartrate), "уд/мин", "пульс")
        : storyStat(String(Math.round(input.elevationGain)), "м", "набор")
    ],
    input.newYear ? "pine" : undefined
  );
}

type MonthStoryInput = {
  month: string;
  title: string;
  athleteName: string;
  dateLabel: string;
  firstDate: string;
  lastDate: string;
  movingTimeSeconds: number;
  workoutCount: number;
  cumulativeMeters: number[];
};

function monthStoryArt(input: MonthStoryInput) {
  const width = STORY_W - 2 * STORY_PAD;
  const plotHeight = 460;
  const inset = 24;
  const floor = plotHeight - inset;
  const last = input.cumulativeMeters.length - 1;
  const scale = Math.max(input.cumulativeMeters[last] ?? 0, 1);
  const points = input.cumulativeMeters.map((meters, day) => ({
    x: inset + day / Math.max(last, 1) * (width - 2 * inset),
    y: floor - meters / scale * (plotHeight - 2 * inset)
  }));
  const path = points.map(({ x, y }, index) => `${index === 0 ? "M" : "L"}${x.toFixed(2)} ${y.toFixed(2)}`).join(" ");
  const end = points.at(-1);
  const isDec = input.month.endsWith("-12");
  return h("div", {
    style: {
      position: "absolute", left: 0, top: 0, width: STORY_W, height: STORY_H,
      backgroundImage: "linear-gradient(180deg, #050609 0%, #141c29 34%, #182132 52%, #0c0f16 76%, #000000 100%)"
    }
  },
  isDec ? storyFrame("pine") : null,
  h("div", { style: { position: "absolute", left: STORY_PAD, top: 438, width, flexDirection: "column" } },
    h("svg", { width, height: plotHeight, viewBox: `0 0 ${width} ${plotHeight}` },
      h("defs", null, h("linearGradient", { id: "month-fill", x1: "0%", y1: "0%", x2: "0%", y2: "100%" },
        h("stop", { offset: "0%", stopColor: "#f35c4e", stopOpacity: 0.28 }),
        h("stop", { offset: "100%", stopColor: "#f35c4e", stopOpacity: 0 })
      )),
      ...[0, 1, 2, 3].map(index => {
        const y = inset + index * (plotHeight - 2 * inset) / 3;
        return h("line", { x1: inset, x2: width - inset, y1: y, y2: y, stroke: "#fff", strokeOpacity: 0.095 });
      }),
      end ? h("path", { d: `${path} V${floor} H${inset} Z`, fill: "url(#month-fill)" }) : null,
      ...[[36, 0.12], [18, 0.28], [7, 1]].map(([strokeWidth, strokeOpacity]) =>
        h("path", { d: path, fill: "none", stroke: "#ff6b57", strokeWidth, strokeOpacity, strokeLinecap: "round", strokeLinejoin: "round" })
      ),
      end ? h("circle", { cx: end.x, cy: end.y, r: 12, fill: "#ff6b57", stroke: "#fff", strokeWidth: 4 }) : null
    ),
    h("div", { style: { width, padding: "12px 16px 0", alignItems: "center",
      fontFamily: TEXT_FONT, fontWeight: 700, fontSize: 30, color: "#d2d9e6", textShadow: STORY_TEXT_SHADOW } },
      h("div", { style: { width: 210, flexShrink: 0 } }, h("span", null, input.firstDate)),
      h("div", { style: { flex: 1, justifyContent: "center" } }, h("span", { style: { color: "#b6c1d4" } }, "За месяц")),
      h("div", { style: { width: 210, flexShrink: 0, justifyContent: "flex-end" } }, h("span", null, input.lastDate))
    )
  ));
}

export function renderMonthStoryCard(input: MonthStoryInput) {
  // Декор хвои уже уложен под графиком внутри monthStoryArt, чтобы не перекрывать линию.
  return renderPeriodStory(input, input.cumulativeMeters.at(-1) ?? 0, monthStoryArt(input));
}

type YearStoryInput = Pick<MonthStoryInput, "title" | "athleteName" | "dateLabel" | "movingTimeSeconds" | "workoutCount"> & {
  monthlyMeters: number[];
};

const MONTH_NAMES = ["Январь", "Февраль", "Март", "Апрель", "Май", "Июнь",
  "Июль", "Август", "Сентябрь", "Октябрь", "Ноябрь", "Декабрь"];
const MONTH_LABELS = ["янв", "фев", "мар", "апр", "май", "июн", "июл", "авг", "сен", "окт", "ноя", "дек"];

export function renderYearStoryCard(input: YearStoryInput) {
  const meters = input.monthlyMeters;
  const peak = Math.max(...meters);
  const peakIndex = meters.indexOf(peak);
  const peakKm = (peak / 1000).toLocaleString("ru-RU", { maximumFractionDigits: 1 });
  const art = h("div", { style: {
    position: "absolute", left: 0, top: 0, width: STORY_W, height: STORY_H,
    backgroundImage: "linear-gradient(180deg, #040711 0%, #0d1629 44%, #070b14 76%, #020408 100%)"
  } },
    // Салют строго за графиком и подписями, чтобы не перекрывать данные
    storyFrame("fireworks"),
    // Мягкая тень-подложка без рамки за зоной графика и верхнего заголовка для идеальной читаемости
    h("div", { style: {
      position: "absolute", left: 0, top: 380, width: STORY_W, height: 640,
      backgroundImage: "radial-gradient(ellipse at 50% 52%, rgba(4,7,16,0.72) 0%, rgba(4,7,16,0.42) 60%, rgba(4,7,16,0) 100%)"
    } }),
    h("div", { style: {
      position: "absolute", left: STORY_PAD, right: STORY_PAD, top: 420, flexDirection: "column", gap: 6,
      fontFamily: TEXT_FONT, fontWeight: 700, textShadow: STORY_TEXT_SHADOW
    } },
      h("span", { style: { fontSize: 36, color: "#f2f5fb" } }, "Километры по месяцам"),
      peak > 0 ? h("span", { style: { fontSize: 30, color: "#ff8c78" } }, `Лучший месяц: ${MONTH_NAMES[peakIndex]} · ${peakKm} км`) : null
    ),
    h("div", { style: {
      position: "absolute", left: STORY_PAD, right: STORY_PAD, top: 530, height: 445,
      alignItems: "flex-end", justifyContent: "space-between"
    } }, ...meters.map((value, index) => {
      const isPeak = value > 0 && index === peakIndex;
      const barKm = Math.round(value / 1000);
      return h("div", { style: {
        flexDirection: "column", alignItems: "center", width: 68, gap: 14,
        fontFamily: TEXT_FONT, fontWeight: 700, fontSize: 28, color: isPeak ? "#ffffff" : "#c0cbe0"
      } },
        isPeak ? h("span", { style: { fontSize: 30, color: "#ff907c", textShadow: STORY_TEXT_SHADOW } }, String(barKm)) : null,
        value > 0 ? h("div", { style: {
          height: Math.max(8, Math.round(300 * value / peak)), width: 48, borderRadius: 12,
          backgroundImage: isPeak
            ? "linear-gradient(180deg, #ff8670 0%, #e5463a 100%)"
            : "linear-gradient(180deg, rgba(255,226,184,0.72) 0%, rgba(168,186,220,0.28) 100%)"
        } }) : h("div", { style: { width: 48, height: 6, borderRadius: 3, backgroundColor: "rgba(255,255,255,0.18)" } }),
        h("span", { style: { textShadow: STORY_TEXT_SHADOW } }, MONTH_LABELS[index])
      );
    }))
  );
  return renderPeriodStory(input, meters.reduce((sum, value) => sum + value, 0), art);
}

function formatStoryPeriodDistance(meters: number) {
  const km = Math.max(0, meters) / 1000;
  if (km >= 1000) {
    return String(Math.round(km)).replace(/\B(?=(\d{3})+(?!\d))/g, " ");
  }
  const [whole, frac] = km.toFixed(1).split(".");
  return `${whole!.replace(/\B(?=(\d{3})+(?!\d))/g, " ")},${frac}`;
}

function renderPeriodStory(
  input: MonthStoryInput | YearStoryInput, distanceMeters: number, art: Node, decoration?: StoryDecoration
) {
  const distance = formatStoryPeriodDistance(distanceMeters);
  const speed = input.movingTimeSeconds > 0 ? distanceMeters / input.movingTimeSeconds : null;
  const hours = Math.floor(input.movingTimeSeconds / 3600);
  const minutes = Math.floor(input.movingTimeSeconds / 60) % 60;
  const durationStat = hours > 0
    ? storyHoursMinutesStat(hours, minutes, "время")
    : storyStat(formatClock(input.movingTimeSeconds), null, "время");
  const plural = new Intl.PluralRules("ru-RU").select(input.workoutCount);
  const countLabel = plural === "one" ? "пробежка" : plural === "few" ? "пробежки" : "пробежек";
  return renderStoryLayout(input, distance, art, [
    storyStat(formatPaceValue(speed), "/км", "темп"),
    durationStat,
    storyStat(String(input.workoutCount), null, countLabel)
  ], decoration);
}

async function renderStoryLayout(
  input: Pick<StoryCardInput, "title" | "athleteName" | "dateLabel">,
  distance: string,
  art: Node,
  stats: Child[],
  decoration?: StoryDecoration
) {
  const compactLen = distance.replace(/\s+/g, "").length;
  const distanceSize = compactLen >= 6 ? Math.floor(920 / compactLen) : compactLen >= 5 ? 196 : compactLen === 4 ? 216 : 252;
  const titleSize = input.title.length > 30 ? 32 : 36;
  const isYearHeading = /^Итоги\s+\d{4}$/i.test(input.dateLabel);

  const distanceParts = distance.split(" ");

  const tree = h(
    "div",
    { style: { position: "relative", width: STORY_W, height: STORY_H, backgroundColor: COLOR.bg, flexDirection: "column" } },
    art,
    decoration ? storyFrame(decoration) : null,
    // Мягкий тёмный ореол без рамки за правой надписью шапки — чтобы «Итоги 2026» / дата читались поверх салюта и огней
    h("div", {
      style: {
        position: "absolute", right: 0, top: STORY_HEADER_TOP - 46, width: 560, height: 230,
        backgroundImage: "radial-gradient(ellipse at 62% 50%, rgba(4,6,14,0.88) 0%, rgba(4,6,14,0.62) 48%, rgba(4,6,14,0) 78%)"
      }
    }),
    // шапка ниже зоны интерфейса сторис: бренд крупно, справа дата / «Итоги 2026» без рамки с мягкой тенью
    h(
      "div",
      { style: { position: "absolute", left: STORY_PAD, right: STORY_PAD, top: STORY_HEADER_TOP, justifyContent: "space-between", alignItems: "center" } },
      h("img", { src: getStoryLogo(), width: STORY_LOGO_WIDTH, height: STORY_LOGO_HEIGHT }),
      h(
        "span",
        {
          style: {
            fontFamily: isYearHeading ? DISPLAY_FONT : TEXT_FONT,
            fontWeight: isYearHeading ? 800 : 700,
            fontSize: isYearHeading ? 48 : 42,
            letterSpacing: isYearHeading ? -1 : 0,
            color: isYearHeading ? "#fff7eb" : "#ffffff",
            textShadow: "0 4px 24px rgba(0,0,0,0.98), 0 2px 10px rgba(0,0,0,1)"
          }
        },
        input.dateLabel
      )
    ),
    // нижний блок с цифрами
    h(
      "div",
      { style: { position: "absolute", left: STORY_PAD, right: STORY_PAD, top: STORY_STATS_TOP, flexDirection: "column" } },
      h("span", { style: { fontFamily: TEXT_FONT, fontWeight: 700, fontSize: input.athleteName.length > 32 ? 36 : 45, color: COLOR.text, maxWidth: STORY_W - STORY_PAD * 2, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", textShadow: STORY_TEXT_SHADOW } }, input.athleteName),
      h(
        "span",
        { style: { fontFamily: TEXT_FONT, fontWeight: 500, fontSize: titleSize, color: "#c4ccd9", marginTop: 4, maxWidth: STORY_W - STORY_PAD * 2, overflow: "hidden", whiteSpace: "nowrap", textOverflow: "ellipsis", textShadow: STORY_TEXT_SHADOW } },
        input.title
      ),
      h(
        "div",
        { style: { alignItems: "baseline", gap: 22, marginTop: 14 } },
        h(
          "div",
          { style: { alignItems: "baseline", gap: 18 } },
          ...distanceParts.map((part) =>
            h("span", { style: { fontFamily: DISPLAY_FONT, fontWeight: 800, fontSize: distanceSize, lineHeight: 1, color: COLOR.text, letterSpacing: -6, textShadow: STORY_TEXT_SHADOW } }, part)
          )
        ),
        h("span", { style: { fontFamily: DISPLAY_FONT, fontWeight: 800, fontSize: 68, color: COLOR.accent, textShadow: STORY_TEXT_SHADOW } }, "км")
      ),
      h("div", { style: { width: "100%", height: 2, backgroundColor: "rgba(255,255,255,0.16)", marginTop: 30, marginBottom: 30 } }),
      h("div", { style: { justifyContent: "space-between", gap: 20 } }, ...stats)
    )
  );

  const svg = await satori(tree as never, { width: STORY_W, height: STORY_H, fonts: fonts() });
  return new Resvg(svg, { fitTo: { mode: "width", value: STORY_W } }).render().asPng();
}

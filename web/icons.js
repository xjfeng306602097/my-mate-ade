// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
const paths = {
  lock: "M5 10h14v11H5zM8 10V7a4 4 0 0 1 8 0v3m-4 4v3",
  command: "M9 9H6a3 3 0 1 1 3-3v12a3 3 0 1 1-3-3h12a3 3 0 1 1-3 3V6a3 3 0 1 1 3 3H9",
  info: "M22 12A10 10 0 1 1 2 12a10 10 0 1 1 20 0M12 11v5m0-9v.3",
  bell: "M18 9a6 6 0 1 0-12 0c0 6-3 6-3 8h18c0-2-3-2-3-8m-8 11a2.5 2.5 0 0 0 4 0",
  terminal: "M4 5l7 7-7 7m8 0h9",
  model: "M12 3a4 4 0 1 1 0 8 4 4 0 1 1 0-8ZM4 21a8 7 0 0 1 16 0Z",
  settings: "m9.5 2-.6 2.5L7 5.6 4.6 5l-2.4 4.2L4 11v2l-1.8 1.8L4.6 19l2.4-.6 1.9 1.1.6 2.5h5l.6-2.5 1.9-1.1 2.4.6 2.4-4.2L20 13v-2l1.8-1.8L19.4 5l-2.4.6-1.9-1.1-.6-2.5zm6 10a3.5 3.5 0 1 1-7 0 3.5 3.5 0 1 1 7 0",
  thinking: "M12 5a3 3 0 0 0-6 0v1a4 4 0 0 0-2 7 4 4 0 0 0 2 6 3 3 0 0 0 6 0V5a3 3 0 0 1 6 0v1a4 4 0 0 1 2 7 4 4 0 0 1-2 6 3 3 0 0 1-6 0M6 6l2 2m10-2-2 2M4 13l3-1m13 1-3-1m-8 3 3-2 3 2",
  mic: "M9 5a3 3 0 0 1 6 0v6a3 3 0 0 1-6 0zM5 10v1a7 7 0 0 0 14 0v-1M12 18v4m-4 0h8",
  volume: "M11 4 5 9H2v6h3l6 5zM15 8a6 6 0 0 1 0 8M18 5a10 10 0 0 1 0 14",
  layers: "m12 3 10 5-10 5L2 8l10-5zM2 12l10 5 10-5M2 16l10 5 10-5",
  plus: "M12 5v14M5 12h14",
  close: "M6 6l12 12M18 6 6 18",
  back: "M19 12H5m6 6-6-6 6-6",
  search: "M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 1 1 15 0m-2 5.5 5 5",
  dag: "M4 5h5v5H4zM4 15h5v5H4zM16 9.5h5v5h-5zM9 7.5h1.5c3 0 1.5 4.5 5.5 4.5M9 17.5h1.5c3.5 0 1-5.5 5.5-5.5",
  inbox: "M3 12l3-8h12l3 8v7H3zM3 12h5l1.5 3h5l1.5-3h5",
  chats: "M6 4h12a3 3 0 0 1 3 3v8a3 3 0 0 1-3 3H9l-5 3v-4a3 3 0 0 1-1-2V7a3 3 0 0 1 3-3zm1 5h10m-10 4h7",
  phone: "M8 2.5h8A2 2 0 0 1 18 4.5v15a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2v-15a2 2 0 0 1 2-2zM11 18.5h2",
  folder: "M3 7V5a1 1 0 0 1 1-1h5l2 2h9a1 1 0 0 1 1 1v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7zm0 2h18",
  archive: "M3 4h18v4H3zM5 8v12h14V8M10 12h4",
  trash: "M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7M14 10v7",
  restore: "M3 10a9 9 0 1 1 2 8M3 4v6h6M12 7v5l4 2",
  send: "M12 20V4m-7 7 7-7 7 7",
  check: "m4.5 12 5 5 10-10",
  drop: "m6 9 6 6 6-6",
  side: "M5 4h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V6q0-2 2-2zM9 4v16",
  monitor: "M3 4h18v13H3zM12 17v3m-4 0h8",
  robot: "M5 7h14q2 0 2 2v9q0 2-2 2H5q-2 0-2-2V9q0-2 2-2zM12 3v4m-2-4h4M8.5 12v3m7-3v3",
  shield: "M12 2 4 5v6c0 5 3 8 8 11 5-3 8-6 8-11V5zM9 12l2 2 4-5",
  stop: "M6 6h12v12H6z",
  retry: "M4 11a8 8 0 1 1 1 6M4 5v6h6",
  review: "M4 4h12v5M4 4v16h6M8 9h3M8 13h2M19 15a3.5 3.5 0 1 1-7 0 3.5 3.5 0 1 1 7 0m-1 2.5 3.5 3.5",
  upRight: "M5 19 19 5M7 5h12v12",
  file: "M13 3H5v18h14V9l-6-6zm0 0v6h6M9 13h6m-6 4h4",
  image: "M4 5h16a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1zm0 11 4.5-4.5a1 1 0 0 1 1.4 0L14 15.5m-1.5-1.5 2-2a1 1 0 0 1 1.4 0L20 16M8.5 9.5h.01",
  clip: "M19 11l-8 8a5 5 0 0 1-7-7l9-9a3.5 3.5 0 0 1 5 5l-9 9a1.8 1.8 0 0 1-2.5-2.5L15 6",
  dots: "M6 12h.1m5.9 0h.1m5.9 0h.1",
  right: "m9 6 6 6-6 6",
  copy: "M9 9h11v12H9zM5 16H4V3h11v2",
  lightning: "M13 2 4 14h7l-1 8 10-12h-8z",
  filter: "M4 6h16M7 12h10M10 18h4",
  server: "M4 5h16v5H4zM4 14h16v5H4zM8 7.5h.01M8 16.5h.01",
  globe: "M12 2a10 10 0 1 0 0 20 10 10 0 1 0 0-20ZM2 12h20M12 2a15 15 0 0 1 0 20M12 2a15 15 0 0 0 0 20",
  gauge: "M12 14l4-4M4.9 19a10 10 0 1 1 14.2 0",
  calendarClock: "M8 2v4M16 2v4M3 10h18M5 4h14a2 2 0 0 1 2 2v6M5 4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h6M17 14v3l2 1M17 12a5 5 0 1 0 0 10 5 5 0 1 0 0-10",
  folderPlus: "M3 7V5a1 1 0 0 1 1-1h5l2 2h9a1 1 0 0 1 1 1v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7zm9 4v6m-3-3h6",
  help: "M12 22a10 10 0 1 1 0-20 10 10 0 1 1 0 20ZM9.5 9a2.5 2.5 0 1 1 4.2 1.8c-.9.7-1.7 1.2-1.7 2.4m0 3.3h.01",
  palette: "M12 3a9 9 0 1 0 0 18h1.5a2.5 2.5 0 0 0 0-5H12a2 2 0 0 1 0-4h4a5 5 0 0 0 5-5c0-2.2-4-4-9-4Z",
  spark: "M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z",
  plugin: "M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z",
  arrowUp: "M12 19V5m-6 6 6-6 6 6",
  arrowDown: "M12 5v14m6-6-6 6-6-6",
  download: "M12 3v12m-5-5 5 5 5-5M4 19h16",
};
export const icon = (name, size = 18) =>
  '<svg aria-hidden="true" width="' +
  size +
  '" height="' +
  size +
  '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="' +
  (name === "dots" ? 3.5 : 1.7) +
  '" stroke-linejoin="round" stroke-linecap="round"><path d="' +
  paths[name] +
  '"/></svg>';
export const agents = {
  codex: "Codex",
  claude: "Claude Code",
  gemini: "Gemini CLI",
  antigravity: "Antigravity",
};
const builtinKeys = new Set(Object.keys(agents));
const readonlyAgents = new Set();
const safeName = (raw, fallback) =>
  String(raw || fallback).replace(/[<>&"']/g, "").trim().slice(0, 64) || fallback;

export function syncExtensionAgents(roster) {
  for (const key of Object.keys(agents)) {
    if (!builtinKeys.has(key)) delete agents[key];
  }
  readonlyAgents.clear();
  for (const item of Array.isArray(roster) ? roster : []) {
    if (!item || typeof item.id !== "string" || !item.id.startsWith("ext:")) continue;
    agents[item.id] = safeName(item.name, item.id.slice(4));
    if (item.readonly) readonlyAgents.add(item.id);
  }
}

export function isReadonlyAgent(id) {
  return readonlyAgents.has(id);
}
const marks = {
  codex:
    '<rect x="1" y="1" width="22" height="22" rx="7" fill="#202330"/><path d="m6.5 8 4.5 4-4.5 4m6-.5h5" stroke="white" stroke-width="1.9" fill="none" stroke-linecap="round" stroke-linejoin="round"/>',
  claude:
    '<g stroke="#d57146" stroke-width="2.35" stroke-linecap="round">' +
    Array.from(
      { length: 12 },
      (_, i) => '<path transform="rotate(' + i * 30 + ' 12 12)" d="M12 12V' + (i % 3 === 1 ? 4 : 2) + '"/>'
    ).join("") +
    "</g>",
  gemini:
    '<path d="M12 .4C13 7.6 16.5 11 23.6 12 16.5 13 13 16.5 12 23.6 11 16.5 7.6 13 .4 12 7.6 11 11 7.6 12 .4Z" fill="#4888ed"/><path d="M12 .4Q11 10 23.6 12C16.5 11 13 7.6 12 .4M12 23.6Q13 14 .4 12C7.6 13 11 16.5 12 23.6" fill="#a478ea"/>',
  antigravity:
    '<path d="M2 18C8 17 8 5 12 5s4 12 10 13" fill="none" stroke="#4976db" stroke-linecap="round" stroke-width="4"/><path d="M12 5c4 0 4 12 10 13" fill="none" stroke="#e26652" stroke-linecap="round" stroke-width="4"/><circle cx="2.8" cy="17.7" r="2.2" fill="#2db276"/><circle cx="21.2" cy="17.7" r="2.2" fill="#efad31"/>',
};
export const mark = (key, size = 22) =>
  marks[key]
    ? '<svg class="mark" aria-hidden="true" viewBox="0 0 24 24" width="' +
      size +
      '" height="' +
      size +
      '">' +
      marks[key] +
      "</svg>"
    : icon("dag", size);

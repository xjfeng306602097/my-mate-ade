// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
// Keep whole turns together. Event and artifact IDs are always the original
// sequence numbers from the host, even when only the tail has been fetched.
export const pageTurns = 8;
export const eventIndex = (session, sequence) => sequence - 1 - (session.event_offset || 0);

export function sessionQuery(id, current, offline = false) {
  const query = { id, tail_turns:pageTurns };
  if (!offline && current?.session_id === id) {
    // Busy turns can change without a revision. Request a host cursor, never
    // trust an idle revision for streaming text, tools or steering capability.
    // Pre-cursor hosts ignore this field and keep returning the complete tail.
    if (["running","reviewing"].includes(current.status))
      query.if_stream = typeof current.stream_cursor === "string" ? current.stream_cursor : "";
    else query.if_revision = current.revision;
  }
  return query;
}

// Older hosts ignore pagination and send the entire record. Limit what is
// rendered in that case too, including when walking back through old turns.
export function sessionWindow(session, before) {
  const events = session.events;
  const offset = session.event_offset || 0;
  const end = before === undefined ? events.length : eventIndex(session, before);
  if (end < 0 || end > events.length) throw Error("历史记录已变化，请重新加载。");
  let start = end, turns = 0;
  while (start > 0) {
    if (events[--start].kind === "user" && ++turns === pageTurns) break;
  }
  if (!start && end === events.length) return session;
  return { ...session, event_offset:offset + start, events:events.slice(start,end) };
}

// A fresh tail replaces the mutable turn. Retain already visible earlier
// turns only across an overlap, never join unrelated or disjoint histories.
export function reconcileSession(previous, incoming) {
  const next = sessionWindow(incoming);
  if (previous?.session_id !== next.session_id || !next.event_offset) return next;
  const keep = next.event_offset - (previous.event_offset || 0);
  if (keep <= 0 || keep >= previous.events.length ||
      previous.events[keep].sequence !== next.events[0]?.sequence ||
      previous.events[keep].kind !== "user") return next;
  return { ...next, event_offset:previous.event_offset || 0,
    events:previous.events.slice(0,keep).concat(next.events) };
}

export function earlierEvents(current, incoming) {
  if (!current.event_offset || incoming.session_id !== current.session_id || incoming.revision !== current.revision)
    throw Error("会话已更新，请重试。");
  const page = sessionWindow(incoming, current.event_offset + 1);
  if (!page.events.length || page.events.at(-1).sequence !== current.event_offset ||
      page.events[0].sequence !== (page.event_offset || 0) + 1)
    throw Error("历史记录不连续，请重新加载。");
  return page;
}

export function reusableSession(cached, summary, local) {
  if (!cached || cached.team?.winnerTest || !summary || summary.session_id !== cached.session_id || summary.revision !== cached.revision ||
      summary.status !== cached.status || !!summary.archived !== !!cached.archived ||
      ["running","reviewing"].includes(cached.status)) return false;
  // Project file visibility may change without a new conversation revision.
  return local || !cached.events.some(e => e.tool?.targets || e.tool?.builtinSkill);
}

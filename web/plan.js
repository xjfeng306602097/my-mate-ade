// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
// Graph editing is local until the complete revision is saved.
export const maxSteps = 24;

export function editable(nodes) {
  return nodes.map(({ id, name, instruction, depends_on, agent, model }) => ({
    id,
    name,
    instruction,
    depends_on: [...depends_on],
    agent,
    ...(model ? { model } : {}),
  }));
}

export function descendants(nodes, id) {
  const blocked = new Set([id]);
  for (const parent of blocked) {
    for (const n of nodes) if (n.depends_on.includes(parent)) blocked.add(n.id);
  }
  return blocked;
}

export function addNode(nodes, previous, provider, model) {
  let i = nodes.length + 1;
  while (nodes.some((n) => n.id === "step_" + i)) i++;
  return {
    id: "step_" + i,
    name: "新节点",
    instruction: "",
    depends_on: previous ? [previous] : [],
    agent: provider,
    ...(model ? { model } : {}),
  };
}

export function removeNode(nodes, id) {
  return nodes
    .filter((node) => node.id !== id)
    .map((node) => ({
      ...node,
      depends_on: node.depends_on.filter((dep) => dep !== id),
    }));
}

export function levels(nodes) {
  const done = new Set();
  const columns = [];
  while (done.size < nodes.length) {
    const ready = nodes.filter((n) => !done.has(n.id) && n.depends_on.every((id) => done.has(id)));
    if (!ready.length) throw Error("工作流中存在循环或缺失的依赖。");
    columns.push(ready);
    for (const node of ready) done.add(node.id);
  }
  return columns;
}

// Cards in the same column can run concurrently. Route long edges above the other columns.
export function layout(nodes) {
  const columns = levels(nodes);
  const cardWidth = 204,
    cardHeight = 92,
    gap = 48,
    row = 112;
  const rows = Math.max(1, ...columns.map((col) => col.length));
  const points = new Map();
  columns.forEach((col, depth) =>
    col.forEach((node, index) => {
      points.set(node.id, {
        x: 16 + depth * (cardWidth + gap),
        y: 26 + (index + (rows - col.length) / 2) * row,
        depth,
      });
    })
  );
  const edges = nodes.flatMap((node) =>
    node.depends_on.map((id) => {
      const from = points.get(id),
        to = points.get(node.id);
      const x = from.x + cardWidth,
        y = from.y + cardHeight / 2;
      const tx = to.x,
        ty = to.y + cardHeight / 2;
      const d =
        to.depth === from.depth + 1
          ? `M${x} ${y}C${x + gap / 2} ${y} ${tx - gap / 2} ${ty} ${tx} ${ty}`
          : `M${x} ${y}h17V12H${tx - 17}V${ty}H${tx}`;
      return { from: id, to: node.id, d };
    })
  );
  return {
    points,
    edges,
    width: 32 + columns.length * (cardWidth + gap) - gap,
    height: 26 + row * rows,
    cardWidth,
    cardHeight,
  };
}

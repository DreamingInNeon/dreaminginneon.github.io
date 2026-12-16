(() => {
  'use strict';

  const STORAGE_KEY = 'branch.mindmap.v1';
  const THEME_KEY = 'branch.theme.v1';
  const HISTORY_LIMIT = 100;
  const INK = '#1F2633';
  const PALETTE = ['#C8553D', '#4C5FD7', '#177E76', '#B23A72', '#5B7F2A', '#A26A0B', '#7448C2', '#1C6FA8'];
  const MIN_ZOOM = 0.3;
  const MAX_ZOOM = 2.2;
  const MAX_TEXT = 64;

  const $ = (id) => document.getElementById(id);
  const stage = $('stage');
  const world = $('world');
  const nodesLayer = $('nodes');
  const edgesLayer = $('edges');
  const toolbar = $('nodeToolbar');
  const toolSibling = $('toolSibling');
  const toolSep = $('toolSep');
  const toolDelete = $('toolDelete');
  const zoomValue = $('zoomReset');
  const saveState = $('saveState');
  const saveText = $('saveText');
  const newMapBtn = $('newMapBtn');
  const newMapDialog = $('newMapDialog');
  const liveRegion = $('liveRegion');
  const undoBtn = $('undoBtn');
  const redoBtn = $('redoBtn');
  const themeToggle = $('themeToggle');
  const themeMeta = document.querySelector('meta[name="theme-color"]');

  let state = { nodes: [], seq: 0 };
  const nodeEls = new Map();
  const sizeCache = new Map();
  let view = { x: 0, y: 0, zoom: 1 };
  let selectedId = null;
  let editingId = null;
  let drag = null;
  let pan = null;
  let measureCtx = null;
  let resizeRaf = 0;
  const undoStack = [];
  const redoStack = [];
  let coalesceRenameId = null;

  // ---------- Data ----------

  function seedState() {
    const node = (id, parentId, text, x, y, color) => ({ id, parentId, text, x, y, color });
    return {
      seq: 11,
      nodes: [
        node('n1', null, 'My Mind Map', 0, 0, INK),
        node('n2', 'n1', 'Ideas', -200, -135, PALETTE[0]),
        node('n3', 'n1', 'Plans', 200, -135, PALETTE[1]),
        node('n4', 'n1', 'Notes', -200, 135, PALETTE[2]),
        node('n5', 'n1', 'Questions', 200, 135, PALETTE[3]),
        node('n6', 'n2', 'Weekend project', -392, -188, PALETTE[0]),
        node('n7', 'n2', 'Book club', -392, -82, PALETTE[0]),
        node('n8', 'n3', 'Learn a new skill', 392, -188, PALETTE[1]),
        node('n9', 'n3', 'Summer trip', 392, -82, PALETTE[1]),
        node('n10', 'n4', 'Recipes to try', -392, 135, PALETTE[2]),
        node('n11', 'n5', 'What to explore next?', 392, 135, PALETTE[3])
      ]
    };
  }

  function loadState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return null;
      const data = JSON.parse(raw);
      if (!data || !Array.isArray(data.nodes)) return null;

      const clean = [];
      for (const item of data.nodes) {
        if (!item || typeof item.id !== 'string' || !item.id) continue;
        const x = Number(item.x);
        const y = Number(item.y);
        if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
        const parentId = item.parentId == null ? null : String(item.parentId);
        const color = typeof item.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(item.color) ? item.color : null;
        const text = typeof item.text === 'string' && item.text.trim() ? item.text.trim().slice(0, MAX_TEXT) : 'Untitled';
        clean.push({ id: item.id, parentId, text, x, y, color });
      }

      const root = clean.find((n) => n.parentId === null);
      if (!root) return null;
      root.color = INK;

      const nodes = [root];
      const seen = new Set([root.id]);
      let added = true;
      while (added) {
        added = false;
        for (const item of clean) {
          if (!item.parentId || seen.has(item.id)) continue;
          const parent = nodes.find((n) => n.id === item.parentId);
          if (!parent) continue;
          seen.add(item.id);
          if (parent.parentId === null) {
            if (!item.color) item.color = PALETTE[(nodes.length - 1) % PALETTE.length];
          } else {
            item.color = parent.color;
          }
          nodes.push(item);
          added = true;
        }
      }

      let seq = Number.isFinite(Number(data.seq)) ? Math.floor(Number(data.seq)) : 0;
      for (const n of nodes) {
        const match = /^n(\d+)$/.exec(n.id);
        if (match) seq = Math.max(seq, Number(match[1]));
      }
      return { nodes, seq: Math.max(seq, nodes.length) };
    } catch (err) {
      return null;
    }
  }

  function save() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ version: 1, nodes: state.nodes, seq: state.seq }));
      setSaveState(true);
    } catch (err) {
      setSaveState(false);
    }
  }

  function setSaveState(ok) {
    saveState.classList.toggle('is-error', !ok);
    saveText.textContent = ok ? 'Saved' : 'Not saved';
    saveState.title = ok
      ? 'Your map is saved in this browser.'
      : 'This browser did not let the app save. Your map will be lost when you close this tab.';
  }

  function announce(message) {
    liveRegion.textContent = '';
    window.setTimeout(() => { liveRegion.textContent = message; }, 30);
  }

  const getNode = (id) => state.nodes.find((n) => n.id === id);
  const childrenOf = (id) => state.nodes.filter((n) => n.parentId === id);
  const rootNode = () => state.nodes.find((n) => n.parentId === null);

  function getNextId() {
    let id;
    do {
      state.seq += 1;
      id = `n${state.seq}`;
    } while (getNode(id));
    return id;
  }

  function getSubtreeIds(id) {
    const ids = new Set([id]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const n of state.nodes) {
        if (n.parentId && ids.has(n.parentId) && !ids.has(n.id)) {
          ids.add(n.id);
          grew = true;
        }
      }
    }
    return ids;
  }

  // ---------- Node elements ----------

  function nodeKind(n) {
    if (n.parentId === null) return 'Central topic';
    const parent = getNode(n.parentId);
    return parent && parent.parentId === null ? 'Main branch' : 'Topic';
  }

  function updateAria(el, n) {
    el.setAttribute('aria-label', `${nodeKind(n)}: ${n.text}`);
  }

  function createNodeEl(n) {
    const el = document.createElement('div');
    if (n.parentId === null) {
      el.className = 'node node--root';
    } else {
      const parent = getNode(n.parentId);
      el.className = parent && parent.parentId === null ? 'node is-branch' : 'node is-topic';
    }
    el.dataset.id = n.id;
    el.setAttribute('role', 'button');
    el.tabIndex = 0;
    el.style.setProperty('--c', n.color);
    el.style.left = `${n.x}px`;
    el.style.top = `${n.y}px`;
    const label = document.createElement('span');
    label.className = 'node-label';
    label.textContent = n.text;
    el.append(label);
    updateAria(el, n);
    nodesLayer.append(el);
    nodeEls.set(n.id, el);
  }

  function refreshSize(id) {
    const el = nodeEls.get(id);
    if (!el) {
      sizeCache.delete(id);
      return null;
    }
    const size = { w: el.offsetWidth, h: el.offsetHeight };
    sizeCache.set(id, size);
    return size;
  }

  function getSize(id) {
    return sizeCache.get(id) || { w: 150, h: 46 };
  }

  function renderAll() {
    editingId = null;
    drag = null;
    nodesLayer.innerHTML = '';
    nodeEls.clear();
    sizeCache.clear();
    for (const n of state.nodes) createNodeEl(n);
    for (const n of state.nodes) refreshSize(n.id);
    if (selectedId && !getNode(selectedId)) selectedId = null;
    applySelected();
    drawEdges();
    applyView();
  }

  function applySelected() {
    for (const [id, el] of nodeEls) {
      el.classList.toggle('is-selected', id === selectedId);
    }
    updateToolbar();
  }

  const round = (value) => Math.round(value * 10) / 10;

  function drawEdges() {
    const byId = new Map(state.nodes.map((n) => [n.id, n]));
    const parts = [];

    for (const n of state.nodes) {
      if (!n.parentId) continue;
      const parent = byId.get(n.parentId);
      if (!parent) continue;

      const ps = getSize(parent.id);
      const cs = getSize(n.id);
      const dx = n.x - parent.x;
      const dy = n.y - parent.y;
      let sx;
      let sy;
      let ex;
      let ey;
      let c1x;
      let c1y;
      let c2x;
      let c2y;

      if (Math.abs(dx) >= Math.abs(dy)) {
        const dir = dx >= 0 ? 1 : -1;
        sx = parent.x + dir * ps.w / 2;
        sy = parent.y;
        ex = n.x - dir * cs.w / 2;
        ey = n.y;
        const bend = Math.max(34, Math.abs(ex - sx) * 0.55);
        c1x = sx + dir * bend;
        c1y = sy;
        c2x = ex - dir * bend;
        c2y = ey;
      } else {
        const dir = dy >= 0 ? 1 : -1;
        sx = parent.x;
        sy = parent.y + dir * ps.h / 2;
        ex = n.x;
        ey = n.y - dir * cs.h / 2;
        const bend = Math.max(30, Math.abs(ey - sy) * 0.55);
        c1x = sx;
        c1y = sy + dir * bend;
        c2x = ex;
        c2y = ey - dir * bend;
      }

      const d = `M ${round(sx)} ${round(sy)} C ${round(c1x)} ${round(c1y)} ${round(c2x)} ${round(c2y)} ${round(ex)} ${round(ey)}`;
      parts.push(`<path d="${d}" stroke="${n.color}"/>`);
    }

    edgesLayer.innerHTML = parts.join('');
  }

  // ---------- Undo and redo ----------

  function captureSnapshot() {
    return {
      nodes: state.nodes.map((n) => ({ ...n })),
      seq: state.seq,
      selectedId
    };
  }

  function updateHistoryButtons() {
    undoBtn.disabled = undoStack.length === 0;
    redoBtn.disabled = redoStack.length === 0;
  }

  function commitHistory(snapshot) {
    undoStack.push(snapshot);
    if (undoStack.length > HISTORY_LIMIT) undoStack.shift();
    redoStack.length = 0;
    coalesceRenameId = null;
    updateHistoryButtons();
  }

  function pushHistory() {
    commitHistory(captureSnapshot());
  }

  function applySnapshot(snapshot) {
    state = {
      nodes: snapshot.nodes.map((n) => ({ ...n })),
      seq: snapshot.seq
    };
    selectedId = snapshot.selectedId && getNode(snapshot.selectedId) ? snapshot.selectedId : (rootNode() ? rootNode().id : null);
    editingId = null;
    drag = null;
    renderAll();
    if (selectedId) ensureVisible(selectedId);
    save();
    const el = nodeEls.get(selectedId);
    if (el) el.focus({ preventScroll: true });
  }

  function undo() {
    if (!undoStack.length) return;
    if (editingId) finishEditing(true);
    if (!undoStack.length) return;
    const previous = undoStack.pop();
    redoStack.push(captureSnapshot());
    coalesceRenameId = null;
    applySnapshot(previous);
    updateHistoryButtons();
    announce('Undid the last change.');
  }

  function redo() {
    if (!redoStack.length) return;
    if (editingId) finishEditing(true);
    if (!redoStack.length) return;
    const next = redoStack.pop();
    undoStack.push(captureSnapshot());
    if (undoStack.length > HISTORY_LIMIT) undoStack.shift();
    coalesceRenameId = null;
    applySnapshot(next);
    updateHistoryButtons();
    announce('Redid the change.');
  }

  undoBtn.addEventListener('click', undo);
  redoBtn.addEventListener('click', redo);

  // ---------- Theme ----------

  function applyTheme(theme, persist) {
    const dark = theme === 'dark';
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    if (themeMeta) themeMeta.setAttribute('content', dark ? '#13161d' : '#f6f2ea');
    themeToggle.setAttribute('aria-pressed', String(dark));
    themeToggle.title = dark ? 'Switch to light mode' : 'Switch to dark mode';
    if (persist) {
      try {
        localStorage.setItem(THEME_KEY, dark ? 'dark' : 'light');
      } catch (err) {
        /* The theme still changes for this visit when storage is unavailable. */
      }
    }
  }

  themeToggle.addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    applyTheme(next, true);
    announce(next === 'dark' ? 'Dark mode on.' : 'Light mode on.');
  });

  // ---------- View: pan, zoom, fit ----------

  const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

  function applyView() {
    world.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.zoom})`;
    zoomValue.textContent = `${Math.round(view.zoom * 100)}%`;
    if (!toolbar.hidden) positionToolbar();
  }

  function zoomAt(screenX, screenY, nextZoom) {
    const zoom = clamp(nextZoom, MIN_ZOOM, MAX_ZOOM);
    if (Math.abs(zoom - view.zoom) < 0.0001) return;
    const worldX = (screenX - view.x) / view.zoom;
    const worldY = (screenY - view.y) / view.zoom;
    view.zoom = zoom;
    view.x = screenX - worldX * zoom;
    view.y = screenY - worldY * zoom;
    applyView();
  }

  function fitView(minZoom = MIN_ZOOM) {
    if (!state.nodes.length) return;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const n of state.nodes) {
      const s = getSize(n.id);
      minX = Math.min(minX, n.x - s.w / 2);
      maxX = Math.max(maxX, n.x + s.w / 2);
      minY = Math.min(minY, n.y - s.h / 2);
      maxY = Math.max(maxY, n.y + s.h / 2);
    }

    const width = stage.clientWidth;
    const height = stage.clientHeight;
    const padX = Math.min(64, width * 0.08);
    const padTop = 48;
    const padBottom = width <= 700 ? 56 : 86;
    const availW = Math.max(120, width - padX * 2);
    const availH = Math.max(120, height - padTop - padBottom);

    const rawZoom = Math.min(availW / Math.max(1, maxX - minX), availH / Math.max(1, maxY - minY), 1);
    const floor = Math.max(MIN_ZOOM, minZoom);
    view.zoom = clamp(rawZoom, floor, 1);

    // When the map cannot fit at a readable size, keep the central topic in view.
    const root = rootNode();
    const centerOnRoot = Boolean(root) && rawZoom < floor;
    const centerX = centerOnRoot ? root.x : (minX + maxX) / 2;
    const centerY = centerOnRoot ? root.y : (minY + maxY) / 2;
    view.x = width / 2 - centerX * view.zoom;
    view.y = padTop + availH / 2 - centerY * view.zoom;
    applyView();
  }

  function startFit() {
    fitView(stage.clientWidth < 820 ? 0.72 : MIN_ZOOM);
  }

  function ensureVisible(id) {
    const n = getNode(id);
    if (!n) return;
    const s = getSize(id);
    const z = view.zoom;
    const width = stage.clientWidth;
    const height = stage.clientHeight;
    const padX = Math.min(56, width * 0.08);
    const padTop = 60;
    const padBottom = width <= 700 ? 62 : 94;
    const screenX = view.x + n.x * z;
    const screenY = view.y + n.y * z;
    const halfW = s.w * z / 2;
    const halfH = s.h * z / 2;
    let dx = 0;
    let dy = 0;

    if (screenX - halfW < padX) dx = padX - (screenX - halfW);
    else if (screenX + halfW > width - padX) dx = (width - padX) - (screenX + halfW);

    if (screenY - halfH < padTop) dy = padTop - (screenY - halfH);
    else if (screenY + halfH > height - padBottom) dy = (height - padBottom) - (screenY + halfH);

    if (dx || dy) {
      view.x += dx;
      view.y += dy;
      applyView();
    }
  }

  stage.addEventListener('wheel', (event) => {
    event.preventDefault();
    if (event.ctrlKey || event.metaKey) {
      const rect = stage.getBoundingClientRect();
      const unit = event.deltaMode === 1 ? 0.05 : 0.002;
      const factor = Math.exp(-event.deltaY * unit);
      zoomAt(event.clientX - rect.left, event.clientY - rect.top, view.zoom * factor);
    } else {
      const unit = event.deltaMode === 1 ? 16 : 1;
      view.x -= event.deltaX * unit;
      view.y -= event.deltaY * unit;
      applyView();
    }
  }, { passive: false });

  $('zoomIn').addEventListener('click', () => zoomAt(stage.clientWidth / 2, stage.clientHeight / 2, view.zoom * 1.18));
  $('zoomOut').addEventListener('click', () => zoomAt(stage.clientWidth / 2, stage.clientHeight / 2, view.zoom / 1.18));
  zoomValue.addEventListener('click', () => zoomAt(stage.clientWidth / 2, stage.clientHeight / 2, 1));
  $('fitView').addEventListener('click', () => fitView());

  // Pan the canvas from empty space.
  stage.addEventListener('pointerdown', (event) => {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    if (event.target.closest('.node, .node-toolbar, .zoom-controls')) return;
    if (editingId) finishEditing(true);
    select(null, { focus: false });
    pan = { pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, viewX: view.x, viewY: view.y };
    try { stage.setPointerCapture(event.pointerId); } catch (err) { /* ignore */ }
    stage.classList.add('is-panning');
  });

  stage.addEventListener('pointermove', (event) => {
    if (!pan || event.pointerId !== pan.pointerId) return;
    view.x = pan.viewX + (event.clientX - pan.startX);
    view.y = pan.viewY + (event.clientY - pan.startY);
    applyView();
  });

  function endPan(event) {
    if (!pan || event.pointerId !== pan.pointerId) return;
    pan = null;
    stage.classList.remove('is-panning');
    try { stage.releasePointerCapture(event.pointerId); } catch (err) { /* ignore */ }
  }

  stage.addEventListener('pointerup', endPan);
  stage.addEventListener('pointercancel', endPan);

  // ---------- Selection and toolbar ----------

  function select(id, { focus = true } = {}) {
    if (id && !getNode(id)) id = null;
    if (selectedId === id) {
      if (id && focus && !editingId) {
        const el = nodeEls.get(id);
        if (el) el.focus({ preventScroll: true });
      }
      return;
    }
    if (editingId) finishEditing(true);
    selectedId = id;
    applySelected();
    if (id && focus) {
      const el = nodeEls.get(id);
      if (el) el.focus({ preventScroll: true });
    }
  }

  function updateToolbar() {
    if (!selectedId || editingId || !getNode(selectedId)) {
      toolbar.hidden = true;
      return;
    }
    const n = getNode(selectedId);
    const isRoot = n.parentId === null;
    toolbar.hidden = false;
    toolSibling.hidden = isRoot;
    toolSep.hidden = isRoot;
    toolDelete.hidden = isRoot;
    positionToolbar();
  }

  function positionToolbar() {
    if (toolbar.hidden || !selectedId) return;
    const n = getNode(selectedId);
    if (!n) return;

    const h = getSize(selectedId).h;
    const z = view.zoom;
    const margin = 12;
    const nodeTop = view.y + (n.y - h / 2) * z;
    const tbH = toolbar.offsetHeight || 44;
    const above = nodeTop - tbH * z - margin * z >= 8;

    toolbar.classList.toggle('is-below', !above);
    toolbar.style.top = `${above ? n.y - h / 2 - margin : n.y + h / 2 + margin}px`;

    const stageW = stage.clientWidth;
    const halfW = (toolbar.offsetWidth || 260) * z / 2;
    let center = view.x + n.x * z;
    if (stageW < halfW * 2 + 20) {
      center = stageW / 2;
    } else {
      center = clamp(center, halfW + 10, stageW - halfW - 10);
    }
    toolbar.style.left = `${(center - view.x) / z}px`;
  }

  toolbar.addEventListener('pointerdown', (event) => event.stopPropagation());

  toolbar.addEventListener('click', (event) => {
    const button = event.target.closest('button[data-action]');
    if (!button || !selectedId) return;
    const action = button.dataset.action;
    if (action === 'add-child') addChild(selectedId);
    else if (action === 'add-sibling') addSibling(selectedId);
    else if (action === 'rename') startEditing(selectedId);
    else if (action === 'delete') deleteNode(selectedId);
  });

  // ---------- Dragging nodes ----------

  nodesLayer.addEventListener('pointerdown', (event) => {
    const el = event.target.closest('.node');
    if (!el) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    if (event.target.classList.contains('node-input')) return;
    event.stopPropagation();
    if (editingId) finishEditing(true);

    const id = el.dataset.id;
    const n = getNode(id);
    if (!n) return;
    select(id, { focus: true });
    const beforeDrag = captureSnapshot();

    const ids = getSubtreeIds(id);
    drag = {
      pointerId: event.pointerId,
      el,
      startX: event.clientX,
      startY: event.clientY,
      moved: false,
      before: beforeDrag,
      items: Array.from(ids).map((sid) => {
        const sn = getNode(sid);
        return { id: sid, x: sn.x, y: sn.y };
      })
    };
    try { el.setPointerCapture(event.pointerId); } catch (err) { /* ignore */ }
  });

  nodesLayer.addEventListener('pointermove', (event) => {
    if (!drag || event.pointerId !== drag.pointerId) return;
    const dxPx = event.clientX - drag.startX;
    const dyPx = event.clientY - drag.startY;
    if (!drag.moved) {
      if (Math.hypot(dxPx, dyPx) < 4) return;
      drag.moved = true;
      drag.el.classList.add('is-dragging');
    }
    const dx = dxPx / view.zoom;
    const dy = dyPx / view.zoom;
    for (const item of drag.items) {
      const n = getNode(item.id);
      if (!n) continue;
      n.x = item.x + dx;
      n.y = item.y + dy;
      const el = nodeEls.get(item.id);
      if (el) {
        el.style.left = `${n.x}px`;
        el.style.top = `${n.y}px`;
      }
    }
    drawEdges();
    if (!toolbar.hidden) positionToolbar();
  });

  function endNodeDrag(event) {
    if (!drag || event.pointerId !== drag.pointerId) return;
    const moved = drag.moved;
    const el = drag.el;
    const before = drag.before;
    drag = null;
    el.classList.remove('is-dragging');
    try { el.releasePointerCapture(event.pointerId); } catch (err) { /* ignore */ }
    if (moved) {
      commitHistory(before);
      save();
      if (!toolbar.hidden) positionToolbar();
    }
  }

  nodesLayer.addEventListener('pointerup', endNodeDrag);
  nodesLayer.addEventListener('pointercancel', endNodeDrag);

  nodesLayer.addEventListener('dblclick', (event) => {
    const el = event.target.closest('.node');
    if (!el || event.target.classList.contains('node-input')) return;
    event.stopPropagation();
    startEditing(el.dataset.id);
  });

  // ---------- Editing text ----------

  function sizeInput(input) {
    if (!measureCtx) measureCtx = document.createElement('canvas').getContext('2d');
    if (!measureCtx) return;
    const cs = getComputedStyle(input);
    measureCtx.font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
    const isRoot = input.closest('.node').classList.contains('node--root');
    const maxW = isRoot ? 250 : 210;
    const minW = isRoot ? 140 : 56;
    const textWidth = Math.ceil(measureCtx.measureText(input.value || 'M').width) + 2;
    input.style.width = `${Math.min(maxW, Math.max(minW, textWidth))}px`;
  }

  function startEditing(id) {
    const n = getNode(id);
    const el = nodeEls.get(id);
    if (!n || !el || editingId === id) return;
    if (editingId) finishEditing(true);

    const label = el.querySelector('.node-label');
    if (!label) return;

    selectedId = id;
    editingId = id;
    applySelected();

    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'node-input';
    input.value = n.text;
    input.maxLength = MAX_TEXT;
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.setAttribute('aria-label', n.parentId === null ? 'Rename central topic' : 'Rename topic');

    input.addEventListener('input', () => sizeInput(input));
    input.addEventListener('keydown', (event) => {
      event.stopPropagation();
      if (event.key === 'Enter') {
        event.preventDefault();
        finishEditing(true);
        el.focus({ preventScroll: true });
      } else if (event.key === 'Escape') {
        event.preventDefault();
        finishEditing(false);
        el.focus({ preventScroll: true });
      }
    });
    input.addEventListener('blur', () => {
      if (editingId === id) finishEditing(true);
    });
    input.addEventListener('pointerdown', (event) => event.stopPropagation());
    input.addEventListener('dblclick', (event) => event.stopPropagation());

    label.replaceWith(input);
    sizeInput(input);
    input.focus({ preventScroll: true });
    input.select();
  }

  function finishEditing(commit) {
    const id = editingId;
    if (!id) return;
    editingId = null;

    const el = nodeEls.get(id);
    const input = el ? el.querySelector('.node-input') : null;
    const n = getNode(id);

    if (el && input && n) {
      let changed = false;
      const mergeWithAdd = id === coalesceRenameId;
      if (commit) {
        const next = input.value.replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT);
        if (next && next !== n.text) {
          if (!mergeWithAdd) pushHistory();
          n.text = next;
          changed = true;
          updateAria(el, n);
        }
      }
      if (mergeWithAdd) coalesceRenameId = null;
      const label = document.createElement('span');
      label.className = 'node-label';
      label.textContent = n.text;
      input.replaceWith(label);
      refreshSize(id);
      drawEdges();
      if (!toolbar.hidden) positionToolbar();
      if (changed) save();
    }
    applySelected();
  }

  // ---------- Adding and deleting ----------

  function collides(x, y, w, h) {
    const marginX = 18;
    const marginY = 14;
    for (const n of state.nodes) {
      const s = getSize(n.id);
      if (Math.abs(x - n.x) < (w + s.w) / 2 + marginX && Math.abs(y - n.y) < (h + s.h) / 2 + marginY) {
        return true;
      }
    }
    return false;
  }

  function pickBranchColor(parentId, kids) {
    if (parentId !== rootNode().id) return getNode(parentId).color;
    const used = new Map(PALETTE.map((c) => [c, 0]));
    for (const kid of kids) {
      if (used.has(kid.color)) used.set(kid.color, used.get(kid.color) + 1);
    }
    return PALETTE.reduce((best, c) => (used.get(c) < used.get(best) ? c : best), PALETTE[0]);
  }

  function addChild(parentId) {
    const parent = getNode(parentId);
    const root = rootNode();
    if (!parent || !root) return;
    if (editingId) finishEditing(true);

    const kids = childrenOf(parentId);
    let side;
    if (parentId === root.id) {
      const rightCount = kids.filter((k) => k.x >= parent.x).length;
      const leftCount = kids.length - rightCount;
      side = rightCount <= leftCount ? 1 : -1;
    } else if (Math.abs(parent.x - root.x) < 1) {
      side = kids.length % 2 === 0 ? 1 : -1;
    } else {
      side = parent.x > root.x ? 1 : -1;
    }

    const isMainBranch = parentId === root.id;
    const dx = isMainBranch ? 200 : 205;
    const offsets = [0, -95, 95, -190, 190, -285, 285, -380, 380, -475, 475, -570, 570];
    let pos = null;

    for (let ring = 1; ring <= 3 && !pos; ring += 1) {
      for (const offset of offsets) {
        const x = parent.x + side * dx * ring;
        const y = parent.y + offset;
        if (!collides(x, y, 150, 46)) {
          pos = { x, y };
          break;
        }
      }
    }

    if (!pos) {
      const lowest = kids.reduce((max, k) => Math.max(max, k.y), parent.y);
      pos = { x: parent.x + side * dx * 3, y: lowest + 95 };
    }

    pushHistory();
    const node = {
      id: getNextId(),
      parentId,
      text: 'New idea',
      x: pos.x,
      y: pos.y,
      color: pickBranchColor(parentId, kids)
    };
    state.nodes.push(node);
    coalesceRenameId = node.id;
    selectedId = node.id;
    renderAll();
    applySelected();
    ensureVisible(node.id);
    startEditing(node.id);
    save();
    announce('New idea added. Type a name.');
  }

  function addSibling(id) {
    const n = getNode(id);
    if (!n) return;
    addChild(n.parentId === null ? n.id : n.parentId);
  }

  function deleteNode(id) {
    const n = getNode(id);
    if (!n || n.parentId === null) return;
    if (editingId) finishEditing(true);

    const parentId = n.parentId;
    const ids = getSubtreeIds(id);
    pushHistory();
    state.nodes = state.nodes.filter((item) => !ids.has(item.id));
    selectedId = ids.has(selectedId) ? parentId : selectedId;
    if (selectedId && !getNode(selectedId)) selectedId = parentId;
    renderAll();
    const el = nodeEls.get(selectedId);
    if (el) el.focus({ preventScroll: true });
    save();
    announce(`${n.text} deleted.`);
  }

  // ---------- New map ----------

  function startNewMap() {
    undoStack.length = 0;
    redoStack.length = 0;
    coalesceRenameId = null;
    updateHistoryButtons();
    state = {
      seq: 1,
      nodes: [{ id: 'n1', parentId: null, text: 'Central idea', x: 0, y: 0, color: INK }]
    };
    selectedId = 'n1';
    editingId = null;
    drag = null;
    view = { x: stage.clientWidth / 2, y: stage.clientHeight / 2, zoom: 1 };
    renderAll();
    save();
    startEditing('n1');
    announce('New map created. Type a name for the central topic.');
  }

  newMapBtn.addEventListener('click', () => {
    newMapDialog.returnValue = 'cancel';
    if (typeof newMapDialog.showModal === 'function') newMapDialog.showModal();
    else if (window.confirm('Start a fresh map? This clears the current map from this browser.')) startNewMap();
  });

  newMapDialog.addEventListener('click', (event) => {
    if (event.target === newMapDialog) newMapDialog.close('cancel');
  });

  newMapDialog.addEventListener('close', () => {
    if (newMapDialog.returnValue === 'create') startNewMap();
  });

  // ---------- Keyboard shortcuts ----------

  document.addEventListener('keydown', (event) => {
    const target = event.target;
    if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable)) return;
    if (newMapDialog.open) return;

    const key = (event.key || '').toLowerCase();
    const mod = event.ctrlKey || event.metaKey;
    if (mod && !event.altKey) {
      const isUndo = key === 'z' && !event.shiftKey;
      const isRedo = (key === 'y' && !event.shiftKey) || (key === 'z' && event.shiftKey);
      if (isUndo || isRedo) {
        event.preventDefault();
        if (isUndo) undo();
        else redo();
        return;
      }
    }

    if (!selectedId || !getNode(selectedId)) return;

    if (target && target.closest && target.closest('button')) {
      if (event.key === 'Escape') select(null, { focus: false });
      return;
    }
    if (event.ctrlKey || event.metaKey || event.altKey) return;

    if (event.key === 'Tab') {
      event.preventDefault();
      addChild(selectedId);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      addSibling(selectedId);
    } else if (event.key === 'F2') {
      event.preventDefault();
      startEditing(selectedId);
    } else if (event.key === 'Delete' || event.key === 'Backspace') {
      if (getNode(selectedId).parentId === null) return;
      event.preventDefault();
      deleteNode(selectedId);
    } else if (event.key === 'Escape') {
      select(null, { focus: false });
    }
  });

  window.addEventListener('resize', () => {
    window.cancelAnimationFrame(resizeRaf);
    resizeRaf = window.requestAnimationFrame(() => {
      if (!editingId) startFit();
    });
  });

  // ---------- Start ----------

  const initialTheme = document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
  applyTheme(initialTheme, false);

  const loaded = loadState();
  state = loaded || seedState();
  renderAll();
  startFit();
  save();
  updateHistoryButtons();
})();

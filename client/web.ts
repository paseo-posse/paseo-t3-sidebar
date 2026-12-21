/// <reference lib="dom" />
import { Platform } from "react-native";

export function installPopoverStyles() {
  if (Platform.OS !== "web" || typeof document === "undefined") return;
  const style = document.createElement("style");
  // Shift+click on a row button would select text between rows on web and drop the press.
  style.textContent =
    '[data-testid="thread-inbox-project-popover"] input:focus, [data-testid="thread-inbox-workspace-dialog"] input:focus { outline: none; box-shadow: none; }\n' +
    '[data-testid="thread-inbox-layout"] [role="button"] { -webkit-user-select: none; user-select: none; }';
  document.head.append(style);
  return () => style.remove();
}

export function getPopoverPosition(node: unknown, width: number, maxHeight: number) {
  if (Platform.OS !== "web" || !node || typeof (node as Element).getBoundingClientRect !== "function") {
    return null;
  }
  const rect = (node as Element).getBoundingClientRect();
  return {
    left: Math.max(8, Math.min(rect.right - width, window.innerWidth - width - 8)),
    top: Math.max(8, Math.min(rect.bottom + 4, window.innerHeight - maxHeight - 8)),
  };
}

export function attachContextMenu(
  node: unknown,
  onOpen: (position: { left: number; top: number }) => void,
) {
  if (Platform.OS !== "web" || !node || typeof (node as EventTarget).addEventListener !== "function") {
    return;
  }
  const target = node as EventTarget;
  const openMenu = (event: Event) => {
    const mouseEvent = event as MouseEvent;
    mouseEvent.preventDefault();
    mouseEvent.stopPropagation();
    onOpen({
      left: Math.max(8, Math.min(mouseEvent.clientX, window.innerWidth - 240)),
      top: Math.max(8, Math.min(mouseEvent.clientY, window.innerHeight - 300)),
    });
  };
  target.addEventListener("contextmenu", openMenu);
  return () => target.removeEventListener("contextmenu", openMenu);
}

// The active Escape handlers, oldest first. Only the newest one runs, so Escape closes a menu before it clears the
// selection beneath the menu.
const escapeHandlers: (() => void)[] = [];

export function attachEscapeKey(active: boolean, onEscape: () => void) {
  if (!active || Platform.OS !== "web" || typeof window === "undefined") return;
  // Paseo reads Escape before this handler, and it interrupts the open chat's running agent. It leaves Escape alone
  // while an element of the Popover API is open, so an empty one stays open here.
  const marker = document.createElement("div");
  marker.setAttribute("popover", "manual");
  marker.style.cssText = "width:0;height:0;padding:0;border:0;pointer-events:none;background:transparent";
  document.body.append(marker);
  marker.showPopover?.();
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || escapeHandlers.at(-1) !== onEscape) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    onEscape();
  };
  escapeHandlers.push(onEscape);
  window.addEventListener("keydown", onKeyDown, true);
  return () => {
    window.removeEventListener("keydown", onKeyDown, true);
    escapeHandlers.splice(escapeHandlers.indexOf(onEscape), 1);
    marker.remove();
  };
}

// True for a press with Shift held, and without Cmd or Ctrl, which Paseo uses for other presses. Native presses have
// no Shift.
export function isShiftPress(event: { nativeEvent: unknown }): boolean {
  if (Platform.OS !== "web") return false;
  const { shiftKey, metaKey, ctrlKey } = event.nativeEvent as MouseEvent;
  return shiftKey && !metaKey && !ctrlKey;
}

export function isDesktopApp(): boolean {
  return Platform.OS === "web" && typeof navigator !== "undefined" && navigator.userAgent.includes("Electron/");
}

const usesCmdKey = () => navigator.userAgent.includes("Mac");

// True for a press with Cmd (Ctrl on Windows and Linux) held, and without Shift or the other modifier. Native presses
// have no modifier keys.
export function isCommandPress(event: { nativeEvent: unknown }): boolean {
  if (Platform.OS !== "web") return false;
  const { shiftKey, metaKey, ctrlKey } = event.nativeEvent as MouseEvent;
  const command = usesCmdKey() ? metaKey && !ctrlKey : ctrlKey && !metaKey;
  return command && !shiftKey;
}

// True when Ctrl with a number belongs to the focused terminal. On a Mac, Cmd with a number is free in a terminal.
export function terminalTakesCtrlKeys(): boolean {
  return !usesCmdKey() && !!document.activeElement?.closest("[data-testid='terminal-surface'], .xterm");
}

// Reports when Cmd (Ctrl on Windows and Linux) is held by itself. Like Paseo's own sidebar, it waits a moment, so a
// quick shortcut does not flash the row numbers, and it ends when Shift joins or the window loses focus.
export function attachModifierHold(onChange: (held: boolean) => void) {
  const modifier = usesCmdKey() ? "Meta" : "Control";
  let timer: ReturnType<typeof setTimeout> | undefined;
  const release = () => {
    clearTimeout(timer);
    onChange(false);
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Shift") release();
    if (event.key !== modifier || event.shiftKey || event.repeat) return;
    clearTimeout(timer);
    timer = setTimeout(() => onChange(true), 150);
  };
  const onKeyUp = (event: KeyboardEvent) => {
    if (event.key === modifier) release();
  };
  window.addEventListener("keydown", onKeyDown, true);
  window.addEventListener("keyup", onKeyUp, true);
  window.addEventListener("blur", release);
  return () => {
    clearTimeout(timer);
    window.removeEventListener("keydown", onKeyDown, true);
    window.removeEventListener("keyup", onKeyUp, true);
    window.removeEventListener("blur", release);
  };
}

// Makes a node focusable on web and passes its key presses to onKey. onKey returns true when it used the key.
// The snooze time columns use it for the arrow keys and typed digits.
export function attachKeyInput(
  node: unknown,
  label: string,
  onKey: (key: string) => boolean,
  onFocusChange: (focused: boolean) => void,
) {
  if (Platform.OS !== "web" || !node || typeof (node as HTMLElement).addEventListener !== "function") return;
  const element = node as HTMLElement;
  element.tabIndex = 0;
  // The column shows focus with its accent border.
  element.style.outline = "none";
  element.setAttribute("role", "group");
  element.setAttribute("aria-label", label);
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.altKey || event.ctrlKey || event.metaKey || !onKey(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
  };
  const onFocus = () => onFocusChange(true);
  const onBlur = () => onFocusChange(false);
  element.addEventListener("keydown", onKeyDown);
  element.addEventListener("focus", onFocus);
  element.addEventListener("blur", onBlur);
  return () => {
    element.removeEventListener("keydown", onKeyDown);
    element.removeEventListener("focus", onFocus);
    element.removeEventListener("blur", onBlur);
  };
}

// Lets the browser snap a snooze time column to the middle of a row, so a wheel scroll moves smoothly and stops on
// a row. onScrollEnd runs when the scroll and its snap end. supported is false when the browser has no scrollend
// event, and the caller then waits for a pause in the scroll events.
export function attachScrollSnap(node: unknown, onScrollEnd: (offset: number) => void): { supported: boolean; detach: () => void } {
  const none = { supported: false, detach: () => {} };
  if (Platform.OS !== "web" || typeof document === "undefined" || !node || typeof (node as HTMLElement).addEventListener !== "function") {
    return none;
  }
  const element = node as HTMLElement;
  // The rows are the children of the content container, the only child of the scroll node.
  const style = document.createElement("style");
  style.textContent = "[data-thread-inbox-snap] > * > * { scroll-snap-align: center; }";
  document.head.append(style);
  element.setAttribute("data-thread-inbox-snap", "");
  element.style.scrollSnapType = "y mandatory";
  const supported = "onscrollend" in window;
  const onEnd = () => onScrollEnd(element.scrollTop);
  if (supported) element.addEventListener("scrollend", onEnd);
  return {
    supported,
    detach: () => {
      element.removeEventListener("scrollend", onEnd);
      element.removeAttribute("data-thread-inbox-snap");
      element.style.scrollSnapType = "";
      style.remove();
    },
  };
}

const SECTION_HEIGHTS_KEY = "thread-inbox.section-heights.v1";

export interface StoredSectionHeights {
  working: number | null;
  settled: number | null;
}

function parseStoredHeight(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : null;
}

export function loadSectionHeights(): StoredSectionHeights {
  if (Platform.OS !== "web" || typeof localStorage === "undefined") {
    return { working: null, settled: null };
  }
  try {
    const raw = localStorage.getItem(SECTION_HEIGHTS_KEY);
    if (!raw) return { working: null, settled: null };
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return { working: null, settled: null };
    const record = parsed as Record<string, unknown>;
    return {
      working: parseStoredHeight(record.working),
      settled: parseStoredHeight(record.settled),
    };
  } catch {
    return { working: null, settled: null };
  }
}

export function saveSectionHeights(heights: StoredSectionHeights): void {
  if (Platform.OS !== "web" || typeof localStorage === "undefined") return;
  try {
    if (heights.working === null && heights.settled === null) {
      localStorage.removeItem(SECTION_HEIGHTS_KEY);
    } else {
      localStorage.setItem(SECTION_HEIGHTS_KEY, JSON.stringify(heights));
    }
  } catch {
    // Ignore storage errors (e.g. private browsing or quota limits).
  }
}

export type ResizeHandleVisualState = "idle" | "hover" | "dragging";

export interface VerticalResizeCallbacks {
  label: string;
  onStart: () => void;
  onMove: (deltaY: number) => void;
  onEnd: () => void;
  onReset: () => void;
  onStep: (deltaY: number) => void;
  onStateChange: (state: ResizeHandleVisualState) => void;
}

export function attachVerticalResizeHandle(
  node: unknown,
  callbacks: VerticalResizeCallbacks,
): () => void {
  if (Platform.OS !== "web" || typeof document === "undefined" || !node || typeof node !== "object") {
    return () => {};
  }
  const element = node as HTMLElement;
  if (typeof element.addEventListener !== "function" || !element.style) {
    return () => {};
  }

  element.style.cursor = "row-resize";
  element.style.touchAction = "none";
  element.style.outline = "none";
  element.setAttribute("role", "separator");
  element.setAttribute("aria-orientation", "horizontal");
  element.setAttribute("aria-label", callbacks.label);
  element.tabIndex = 0;

  let hovered = false;
  let focused = false;
  let activePointerId: number | null = null;
  let startY = 0;
  let moved = false;
  let previousBodyCursor = "";
  let previousBodyUserSelect = "";

  const emitState = () => {
    const next: ResizeHandleVisualState = activePointerId !== null ? "dragging" : hovered || focused ? "hover" : "idle";
    callbacks.onStateChange(next);
  };

  const stopDrag = (notify: boolean, emit = true) => {
    if (activePointerId === null) return;
    const pointerId = activePointerId;
    activePointerId = null;
    moved = false;
    window.removeEventListener("pointermove", onPointerMove);
    window.removeEventListener("pointerup", onPointerUp);
    window.removeEventListener("pointercancel", onPointerUp);
    try {
      if (element.hasPointerCapture?.(pointerId)) element.releasePointerCapture(pointerId);
    } catch {
      // Ignore if pointer capture was already released.
    }
    document.body.style.cursor = previousBodyCursor;
    document.body.style.userSelect = previousBodyUserSelect;
    if (emit) emitState();
    if (notify) callbacks.onEnd();
  };

  const onPointerMove = (event: PointerEvent) => {
    if (event.pointerId !== activePointerId) return;
    const deltaY = event.clientY - startY;
    if (!moved && Math.abs(deltaY) < 2) return;
    moved = true;
    callbacks.onMove(deltaY);
  };

  const onPointerUp = (event: PointerEvent) => {
    if (event.pointerId !== activePointerId) return;
    stopDrag(true);
  };

  const onPointerDown = (event: PointerEvent) => {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    stopDrag(false);
    activePointerId = event.pointerId;
    startY = event.clientY;
    moved = false;
    previousBodyCursor = document.body.style.cursor;
    previousBodyUserSelect = document.body.style.userSelect;
    document.body.style.cursor = "row-resize";
    document.body.style.userSelect = "none";
    try {
      element.setPointerCapture?.(event.pointerId);
    } catch {
      // Window listeners still track the drag if pointer capture is unsupported.
    }
    callbacks.onStart();
    emitState();
    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onPointerUp);
  };

  const onPointerEnter = () => { hovered = true; emitState(); };
  const onPointerLeave = () => { hovered = false; emitState(); };
  const onFocus = () => { focused = true; emitState(); };
  const onBlur = () => { focused = false; emitState(); };
  const onDoubleClick = (event: MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    callbacks.onReset();
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      event.preventDefault();
      callbacks.onStep(event.key === "ArrowUp" ? -24 : 24);
    }
  };

  element.addEventListener("pointerdown", onPointerDown);
  element.addEventListener("pointerenter", onPointerEnter);
  element.addEventListener("pointerleave", onPointerLeave);
  element.addEventListener("focus", onFocus);
  element.addEventListener("blur", onBlur);
  element.addEventListener("dblclick", onDoubleClick);
  element.addEventListener("keydown", onKeyDown);

  return () => {
    stopDrag(true, false);
    element.removeEventListener("pointerdown", onPointerDown);
    element.removeEventListener("pointerenter", onPointerEnter);
    element.removeEventListener("pointerleave", onPointerLeave);
    element.removeEventListener("focus", onFocus);
    element.removeEventListener("blur", onBlur);
    element.removeEventListener("dblclick", onDoubleClick);
    element.removeEventListener("keydown", onKeyDown);
  };
}

const SIDEBAR_MODE_KEY = "thread-inbox.mode.v1";

export type SidebarMode = "chats" | "workspaces";

export function loadSidebarMode(): SidebarMode {
  if (Platform.OS !== "web" || typeof localStorage === "undefined") return "chats";
  try {
    return localStorage.getItem(SIDEBAR_MODE_KEY) === "workspaces" ? "workspaces" : "chats";
  } catch {
    return "chats";
  }
}

export function saveSidebarMode(mode: SidebarMode): void {
  if (Platform.OS !== "web" || typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(SIDEBAR_MODE_KEY, mode);
  } catch {
    // Keep the choice for this session when storage is unavailable.
  }
}

// Landing: uipi opens on a draft, not on a session.
//
// The rule this file pins: a session exists only once someone interacts with
// it. So `/` with nothing attached renders a loader and a composer, and that
// composer's first prompt is what creates the session (`ui.startDraft`) — no
// session is recorded for a page that was merely visited, and no "new session"
// form stands between the reader and their first message.
//
// Two failure modes are pinned too, both of which lose the reader's words:
// a create that is refused must put the prompt back, and a double click must
// not create two sessions.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mount, unmount, flushSync } from "svelte";
import App from "../src/App.svelte";
import { ui } from "../src/lib/state.svelte.js";

let host: HTMLElement;
let component: ReturnType<typeof mount> | null = null;

/** happy-dom defaults to 1024px, i.e. exactly the `lg` breakpoint. */
function setViewport(width: number): void {
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
  window.dispatchEvent(new Event("resize"));
  flushSync();
}

/** Mount the app on `/` with no session attached and no socket. */
function render(connected = true): void {
  history.replaceState(null, "", "/");
  vi.spyOn(ui.client, "attach").mockImplementation(() => {});
  (ui.client as unknown as { attachedSessions: Map<string, unknown> }).attachedSessions.clear();
  (ui.client as unknown as { activeId: string | null }).activeId = null;
  // the mirror follows the client on every sync, so the socket's own flag is
  // what the landing actually reads
  (ui.client as unknown as { connected: boolean }).connected = connected;
  ui.init();
  ui.connected = connected;
  host = document.createElement("div");
  document.body.appendChild(host);
  component = mount(App, { target: host });
  flushSync();
}

function textarea(): HTMLTextAreaElement {
  const el = host.querySelector<HTMLTextAreaElement>("textarea");
  expect(el, "no composer on the landing").not.toBeNull();
  return el!;
}

function type(value: string): void {
  const el = textarea();
  el.value = value;
  el.dispatchEvent(new Event("input", { bubbles: true }));
  flushSync();
}

function sendButton(): HTMLButtonElement {
  const el = host.querySelector<HTMLButtonElement>('button[aria-label="Send"]');
  expect(el, "no send control").not.toBeNull();
  return el!;
}

function button(label: string): HTMLButtonElement | null {
  return (
    [...host.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => (b.textContent ?? "").trim() === label,
    ) ?? null
  );
}

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) {
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
    flushSync();
  }
}

beforeEach(() => {
  ui.error = null;
  ui.sessions = [];
  ui.recentDirs = [];
  ui.defaults = { cwd: "/defaults/project", agentDir: "/defaults/agent" };
  ui.attached.clear();
  ui.runState.clear();
  history.replaceState(null, "", "/");
  ui.page = "sessions";
});

afterEach(() => {
  if (component) unmount(component);
  component = null;
  host?.remove();
  document.body.innerHTML = "";
  setViewport(1024);
  ui.connected = false;
  vi.restoreAllMocks();
});

describe("the landing is a draft, not a session", () => {
  it("renders a composer and says a session starts with the first message", () => {
    render();

    expect(textarea()).not.toBeNull();
    expect(host.textContent).toContain("Nothing is recorded until you send one");
    // no session form in the way: the landing starts work, it does not ask
    expect(button("New session")).toBeNull();
    expect(host.textContent).not.toContain("no session attached");
  });

  it("waits with a loader until the socket is up, instead of a dead field", () => {
    render(false);

    expect(host.querySelector('[role="status"]')).not.toBeNull();
    expect(host.textContent).toContain("connecting");
    expect(textarea().disabled).toBe(true);
    // nothing to send to yet, so even a typed prompt cannot be sent
    type("hello");
    expect(sendButton().disabled).toBe(true);
  });

  it("sends the first prompt into a session created from the server's defaults", async () => {
    const start = vi.spyOn(ui, "startDraft").mockResolvedValue(undefined);
    render();

    type("  explain this repo  ");
    sendButton().click();
    await settle();

    expect(start).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledWith("explain this repo");
    // the words left the field with the click
    expect(textarea().value).toBe("");
  });

  it("returns the prompt to the field when the create is refused", async () => {
    vi.spyOn(ui, "startDraft").mockRejectedValue(new Error("server said no"));
    render();

    type("explain this repo");
    sendButton().click();
    await settle();

    // a rejected session must not eat what was typed
    expect(textarea().value).toBe("explain this repo");
  });

  it("a second click while the create is in flight does not create a second session", async () => {
    let release: (() => void) | undefined;
    const start = vi.spyOn(ui, "startDraft").mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    render();

    type("one");
    sendButton().click();
    flushSync();
    // the field is already empty, so a second click has nothing to send —
    // and an in-flight create must not be started again either way
    type("two");
    sendButton().click();
    flushSync();

    expect(start).toHaveBeenCalledTimes(1);
    release?.();
    await settle();
  });
});

describe("the landing names the directory it will use", () => {
  it("shows the server's default cwd, though it is not a field", () => {
    render();

    expect(host.textContent).toContain("/defaults/project");
    // said, not asked: there is no input for it
    expect(host.querySelector("#cwd")).toBeNull();
  });

  it("starts in a session's own cwd when the reader came from /new there", async () => {
    // the mirror follows the client on sync (which a detach triggers), so the
    // defaults have to live where the client reads them too
    (ui.client as unknown as { defaults: { cwd: string; agentDir: string } }).defaults = {
      cwd: "/defaults/project",
      agentDir: "/defaults/agent",
    };
    render();
    // what `/new` does inside a session: land on the draft, pointed at its cwd
    ui.goToDraft("/proj/that/session");
    flushSync();
    expect(host.textContent).toContain("/proj/that/session");

    const created = vi.spyOn(ui.client, "newSession").mockImplementation(async () => {
      (ui.client as unknown as { activeId: string | null }).activeId = "new-1";
    });
    vi.spyOn(ui.client, "sendPrompt").mockImplementation(() => {});
    await ui.startDraft("hi");

    expect(created).toHaveBeenCalledWith("/proj/that/session", "/defaults/agent");
    // and the next landing is back on the default: one landing, one target
    expect(ui.draftCwd).toBeNull();
  });
});

describe("the sidebar's New is the same landing", () => {
  it("leaves the session view and records nothing", () => {
    const created = vi.spyOn(ui.client, "newSession").mockImplementation(async () => {});
    render();

    const newButton = [...host.querySelectorAll<HTMLButtonElement>("aside button")].find((b) =>
      (b.textContent ?? "").trim().endsWith("New"),
    );
    expect(newButton, "no New button in the sidebar").toBeDefined();
    newButton!.click();
    flushSync();

    // the click opens no form and creates nothing: the landing appears, and the
    // session only exists once a prompt is sent into it
    expect(created).not.toHaveBeenCalled();
    expect(host.querySelector("textarea")).not.toBeNull();
    expect(location.pathname).toBe("/");
    expect(host.textContent).toContain("Nothing is recorded until you send one");
  });
});

describe("startDraft", () => {
  it("creates the session in the server's defaults, then prompts it", async () => {
    const created = vi.spyOn(ui.client, "newSession").mockImplementation(async () => {
      (ui.client as unknown as { activeId: string | null }).activeId = "new-1";
    });
    const prompt = vi.spyOn(ui.client, "sendPrompt").mockImplementation(() => {});
    vi.spyOn(ui, "goToSessionsPage").mockImplementation(() => {});

    await ui.startDraft("hi");

    expect(created).toHaveBeenCalledWith("/defaults/project", "/defaults/agent");
    // the prompt is what makes it a session, so it follows the create
    expect(prompt).toHaveBeenCalledWith("new-1", "hi");
  });

  it("leaves a page route from a page, so the chat is what the reader lands on", async () => {
    vi.spyOn(ui.client, "newSession").mockImplementation(async () => {
      (ui.client as unknown as { activeId: string | null }).activeId = "new-1";
    });
    vi.spyOn(ui.client, "sendPrompt").mockImplementation(() => {});
    const go = vi.spyOn(ui, "goToSessionsPage").mockImplementation(() => {});
    history.replaceState(null, "", "/skills");

    await ui.startDraft("hi");

    expect(go).toHaveBeenCalled();
  });

  it("does not push a history entry when the create already moved the URL", async () => {
    // the landing rewrites `/` → `/s/<hash>` itself, so navigating again would
    // leave a dead entry the back gesture has to walk through
    vi.spyOn(ui.client, "newSession").mockImplementation(async () => {
      (ui.client as unknown as { activeId: string | null }).activeId = "new-1";
    });
    vi.spyOn(ui.client, "sendPrompt").mockImplementation(() => {});
    const go = vi.spyOn(ui, "goToSessionsPage").mockImplementation(() => {});
    history.replaceState(null, "", "/");

    await ui.startDraft("hi");

    expect(go).not.toHaveBeenCalled();
  });

  it("rejects instead of sending into nothing when the create reports no session", async () => {
    vi.spyOn(ui.client, "newSession").mockResolvedValue(undefined);
    const prompt = vi.spyOn(ui.client, "sendPrompt").mockImplementation(() => {});
    (ui.client as unknown as { activeId: string | null }).activeId = null;

    await expect(ui.startDraft("hi")).rejects.toThrow(/no session/);
    expect(prompt).not.toHaveBeenCalled();
  });
});

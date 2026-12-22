import type {
  WorldLogDomButton,
  WorldLogDomDocument,
  WorldLogDomElement,
  WorldLogHost,
  WorldLogKeyEvent,
} from "../../src/world/worldLog.ts";

/** Minimal fake DOM element for testing lightweight collapsible panels without jsdom. */
export class FakePanelElement implements WorldLogDomElement<FakePanelElement> {
  readonly tagName: string;
  id = "";
  className = "";
  hidden: boolean | string = false;
  textContent: string | null = "";
  parentNode: FakePanelElement | null = null;
  readonly children: FakePanelElement[] = [];
  readonly attributes = new Map<string, string>();
  readonly keydownListeners = new Set<(event: WorldLogKeyEvent) => void>();

  constructor(tagName: string) {
    this.tagName = tagName.toLowerCase();
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  appendChild(node: FakePanelElement): FakePanelElement {
    if (node.parentNode !== null) {
      node.parentNode.removeChild(node);
    }
    node.parentNode = this;
    this.children.push(node);
    return node;
  }

  removeChild(node: FakePanelElement): FakePanelElement {
    const idx = this.children.indexOf(node);
    if (idx >= 0) {
      this.children.splice(idx, 1);
      node.parentNode = null;
    }
    return node;
  }

  addEventListener(type: "keydown", listener: (event: WorldLogKeyEvent) => void): void {
    if (type === "keydown") {
      this.keydownListeners.add(listener);
    }
  }

  removeEventListener(type: "keydown", listener: (event: WorldLogKeyEvent) => void): void {
    if (type === "keydown") {
      this.keydownListeners.delete(listener);
    }
  }

  dispatchKeyDown(key: string): { readonly defaultPrevented: boolean } {
    let defaultPrevented = false;
    const event: WorldLogKeyEvent = {
      key,
      preventDefault: () => {
        defaultPrevented = true;
      },
    };
    for (const listener of [...this.keydownListeners]) {
      listener(event);
    }
    return { defaultPrevented };
  }

  findAll(predicate: (el: FakePanelElement) => boolean): FakePanelElement[] {
    const matches: FakePanelElement[] = [];
    const visit = (node: FakePanelElement): void => {
      if (predicate(node)) {
        matches.push(node);
      }
      for (const child of node.children) {
        visit(child);
      }
    };
    visit(this);
    return matches;
  }
}

/** Minimal fake DOM button supporting click, keydown, and focus tracking. */
export class FakePanelButton
  extends FakePanelElement
  implements WorldLogDomButton<FakePanelElement>
{
  type = "button";
  readonly clickListeners = new Set<() => void>();
  private readonly doc: FakePanelDocument;

  constructor(doc: FakePanelDocument) {
    super("button");
    this.doc = doc;
  }

  focus(): void {
    this.doc.focusedElement = this;
  }

  private mutateListener(
    op: "add" | "remove",
    args:
      | readonly [type: "click", listener: () => void]
      | readonly [type: "keydown", listener: (event: WorldLogKeyEvent) => void],
  ): void {
    if (args[0] === "click") {
      if (op === "add") {
        this.clickListeners.add(args[1]);
      } else {
        this.clickListeners.delete(args[1]);
      }
      return;
    }
    if (op === "add") {
      super.addEventListener("keydown", args[1]);
    } else {
      super.removeEventListener("keydown", args[1]);
    }
  }

  override addEventListener(type: "click", listener: () => void): void;
  override addEventListener(type: "keydown", listener: (event: WorldLogKeyEvent) => void): void;
  override addEventListener(
    ...args:
      | readonly [type: "click", listener: () => void]
      | readonly [type: "keydown", listener: (event: WorldLogKeyEvent) => void]
  ): void {
    this.mutateListener("add", args);
  }

  override removeEventListener(type: "click", listener: () => void): void;
  override removeEventListener(type: "keydown", listener: (event: WorldLogKeyEvent) => void): void;
  override removeEventListener(
    ...args:
      | readonly [type: "click", listener: () => void]
      | readonly [type: "keydown", listener: (event: WorldLogKeyEvent) => void]
  ): void {
    this.mutateListener("remove", args);
  }

  click(): void {
    for (const listener of [...this.clickListeners]) {
      listener();
    }
  }
}

/** Minimal fake host container (`document.body`) for mounting panels in unit tests. */
class FakePanelHost
  extends FakePanelElement
  implements WorldLogHost<FakePanelElement, FakePanelButton>
{
  readonly ownerDocument: FakePanelDocument;

  constructor(doc: FakePanelDocument) {
    super("body");
    this.ownerDocument = doc;
  }
}

/** Minimal fake DOM document with `<head>`, `<body>`, element creation, and focus state. */
export class FakePanelDocument implements WorldLogDomDocument<FakePanelElement, FakePanelButton> {
  readonly head = new FakePanelElement("head");
  readonly body: FakePanelHost;
  focusedElement: FakePanelElement | null = null;

  constructor() {
    this.body = new FakePanelHost(this);
  }

  createElement(tagName: "button"): FakePanelButton;
  createElement(tagName: string): FakePanelElement;
  createElement(tagName: string): FakePanelElement {
    if (tagName.toLowerCase() === "button") {
      return new FakePanelButton(this);
    }
    return new FakePanelElement(tagName);
  }

  getElementById(id: string): FakePanelElement | null {
    return (
      this.head.findAll((el) => el.id === id)[0] ??
      this.body.findAll((el) => el.id === id)[0] ??
      null
    );
  }
}

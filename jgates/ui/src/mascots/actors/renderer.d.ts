import type { MascotDomain, MascotStatus } from "../../../../src/core/mascots/index";
export interface Actor {
  status: MascotStatus;
  setStatus(status: MascotStatus, options: { hasFindings: boolean; progress: null; settled: boolean }): void;
}
export class MascotGallery {
  constructor(options: { canvas: HTMLCanvasElement; reducedMotion: boolean; onError: (error: Error) => void });
  visible: boolean;
  add(domain: MascotDomain, viewport: HTMLElement, options?: { status?: MascotStatus }): Actor;
  bind(domain: MascotDomain, element: HTMLElement): Actor | undefined;
  get(domain: MascotDomain): Actor | undefined;
  readonly canvas: HTMLCanvasElement;
  readonly disposed: boolean;
  readonly contextLost?: boolean;
  /** Dims a mascot that waits for its turn in a run (eased; `immediate` shows it at once). */
  setDimmed(domain: MascotDomain, dimmed: boolean, options?: { immediate?: boolean }): void;
  invalidate(): void;
  /** Draws one frame now (`dt` seconds of animation; 0 redraws the current picture). */
  render(dt?: number): void;
  /** Where the echoes of the mascots are looked for (`canvas[data-mascot-echo]`); null: no echo is painted. */
  echoRoot?: ParentNode | null;
  setReducedMotion(value: boolean): void;
  dispose(): void;
}

type Listener<T> = (payload: T) => void;

/**
 * Minimal typed emitter with listener isolation. A throwing listener never
 * interrupts ingestion or the remaining listeners.
 */
export class SafeEmitter<Events extends { [K in keyof Events]: unknown }> {
  private readonly listeners = new Map<keyof Events, Set<Listener<Events[keyof Events]>>>();
  private readonly tickListeners = new Set<() => void>();

  constructor(private readonly onListenerError: (event: keyof Events, error: unknown) => void) {}

  on<K extends keyof Events>(event: K, fn: Listener<Events[K]>): this {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(fn as Listener<Events[keyof Events]>);
    return this;
  }

  once<K extends keyof Events>(event: K, fn: Listener<Events[K]>): this {
    const wrapped: Listener<Events[K]> = (payload) => {
      this.off(event, wrapped);
      fn(payload);
    };
    return this.on(event, wrapped);
  }

  off<K extends keyof Events>(event: K, fn: Listener<Events[K]>): this {
    this.listeners.get(event)?.delete(fn as Listener<Events[keyof Events]>);
    return this;
  }

  emit<K extends keyof Events>(event: K, payload: Events[K]): void {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const fn of [...set]) {
      try {
        (fn as Listener<Events[K]>)(payload);
      } catch (error) {
        this.onListenerError(event, error);
      }
    }
  }

  /** Registers an internal end-of-record observer used by waitFor. */
  onTick(fn: () => void): () => void {
    this.tickListeners.add(fn);
    return () => this.tickListeners.delete(fn);
  }

  tick(): void {
    for (const fn of [...this.tickListeners]) {
      try {
        fn();
      } catch {
        // waitFor predicates are user code; errors are handled by their caller.
      }
    }
  }

  removeAll(): void {
    this.listeners.clear();
    this.tickListeners.clear();
  }
}

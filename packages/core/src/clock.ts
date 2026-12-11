export interface Clock {
  now(): number;
}

export class RealClock implements Clock {
  now(): number {
    return Date.now();
  }
}

/** A clock advanced explicitly by the replay driver. */
export class VirtualClock implements Clock {
  private current: number;

  constructor(start = 0) {
    this.current = start;
  }

  now(): number {
    return this.current;
  }

  advanceTo(time: number): void {
    if (time > this.current) this.current = time;
  }

  advanceBy(ms: number): void {
    this.current += ms;
  }
}

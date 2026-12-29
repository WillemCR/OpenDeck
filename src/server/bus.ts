import { EventEmitter } from 'node:events';
import type { BusEvent } from '../shared/types.ts';

/** In-process event bus. Everything the UI shows live flows through here. */
export class Bus {
  private emitter = new EventEmitter();
  constructor() {
    this.emitter.setMaxListeners(0);
  }
  emit(event: BusEvent) {
    this.emitter.emit('event', event);
  }
  subscribe(listener: (event: BusEvent) => void) {
    this.emitter.on('event', listener);
    return () => this.emitter.off('event', listener);
  }
}

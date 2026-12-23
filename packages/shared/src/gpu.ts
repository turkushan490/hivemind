// R154: the health of the graphics cards of the HiveMind server, for the chat notice ("Graphics card not working").

export type GpuCardState = 'ok' | 'hot' | 'gone';

export interface GpuCard {
  /** The card's UUID from nvidia-smi ("GPU-…"), or 'fault' for a card error that names no known card. */
  id: string;
  /** "Tesla T4", "RTX 3080" — "A graphics card" when nvidia-smi does not say which. */
  name: string;
  state: GpuCardState;
  /** °C, when the sensor could be read. */
  temp?: number;
  /** When the card went into this state (ms since 1970); for 'ok' when it was last seen. */
  since?: number;
  /** For 'gone': what showed it (the nvidia-smi error, or "not in nvidia-smi's list any more"). */
  why?: string;
}

export interface GpuHealth {
  /** Every card known on this server (empty: no NVIDIA cards here, nothing is shown). */
  cards: GpuCard[];
  /** Hot from this temperature on (°C), back to ok only below coolAt. */
  hotAt: number;
  coolAt: number;
  /** The signed-in user may forget a card ("This card was removed") and restart the server (admins). */
  admin: boolean;
}

/** R154: where a model runs right now (the running status of a turn). */
export interface ModelPlace {
  /** 'cpu' only for a model that belongs on a GPU (a desk / CPU-only model on purpose is never 'cpu' here). */
  where: 'gpu' | 'cpu' | 'unknown';
  /** The GPU it is on, when known ("RTX 3080"). */
  gpu?: string;
}

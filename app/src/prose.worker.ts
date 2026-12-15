// Prose stats' worker: the engine (proseengine.ts) off the page, so working out a novel's stats
// never holds up the typing. The page (prosemod.ts) sends it what to work out; it asks the page
// for what it doesn't know (the page asks Rust), and sends the stats back, their positions moved
// rather than copied.
//
// The messages, in (`ToEngine`) and out (`FromEngine`), are proseengine.ts's `serve`, which the
// page also uses for its own engine when this one can't start.

import { serve, type FromEngine, type ToEngine } from "./proseengine";

const worker = self as unknown as {
  onmessage: ((e: MessageEvent<ToEngine>) => void) | null;
  postMessage(message: FromEngine, transfer?: Transferable[]): void;
};

const listen = serve((m, transfer) => worker.postMessage(m, transfer));
worker.onmessage = (e) => listen(e.data);
